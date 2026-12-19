import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Catalog } from "./catalog.js";
import type { Database } from "./database.js";
import { LibraryDatabase, type LibraryQuery, type MediaKind } from "./library-database.js";
import { SUBTITLE_LANGUAGES, subtitleFilePath, subtitleLanguageCodes, subtitleLanguageLabel, writeManualSubtitle } from "./subtitles.js";

function positive(value: unknown, fallback: number, maximum = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(maximum, Math.max(1, Math.floor(number))) : fallback;
}

function libraryQuery(value: Record<string, string | undefined>): LibraryQuery {
  return {
    q: value.q?.slice(0, 200),
    kind: (["video", "image"].includes(value.kind ?? "") ? value.kind : "") as MediaKind | "",
    performer: value.performer?.slice(0, 200), source: value.source?.slice(0, 200),
    favorite: value.favorite === "true", history: value.history === "true",
    watched: (["unseen", "progress", "unfinished", "completed"].includes(value.watched ?? "") ? value.watched : "") as LibraryQuery["watched"],
    sort: (["recent", "oldest", "title", "largest", "most-viewed", "history"].includes(value.sort ?? "") ? value.sort : "recent") as LibraryQuery["sort"],
    page: positive(value.page, 1), pageSize: positive(value.pageSize, 48, 100),
  };
}

/**
 * How a stream URL is built. Production passes the media-link signer, so every stream URL the
 * library hands out is directly fetchable without a session (that is what makes an exported link
 * work in a download manager); tests and callers that do not care get the plain path.
 */
/** The file name a download manager should see, when the payload carries a path at all. */
function mediaName(media: unknown): string | undefined {
  const relativePath = (media as { relativePath?: unknown }).relativePath;
  return typeof relativePath === "string" && relativePath.trim() ? path.basename(relativePath) : undefined;
}

type MediaLink = (id: string, name?: string) => string;

function plainMediaLink(id: string, name?: string): string {
  return `/api/media/${id}/stream${name ? "/" + encodeURIComponent(name) : ""}`;
}

export function parseMediaRange(value: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(size) || size <= 0) return undefined;
  if (!match[1]) {
    const length = Number(match[2]);
    if (!Number.isSafeInteger(length) || length <= 0) return undefined;
    return { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start < 0 || start >= size || requestedEnd < start) return undefined;
  return { start, end: Math.min(requestedEnd, size - 1) };
}

/**
 * A Content-Disposition that saves the file under the name the library knows it by, not the name
 * of whatever the player happens to be reading from (a remuxed copy in the playback cache). The
 * name comes off the filesystem, so anything that could break the header -- quotes, newlines --
 * is removed, and the original is carried along in the RFC 5987 form for names that are not
 * plain ASCII.
 */
function attachmentDisposition(relativePath: string): string {
  const name = path.basename(relativePath).replace(/[\r\n"\\]/g, "_").trim() || "media";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function registerLibraryRoutes(app: FastifyInstance<any, any, any, any>, libraryDb: LibraryDatabase, catalog: Catalog, downloadDb: Database, dataDir: string, mergingIds: () => string[] = () => [], mediaLink: MediaLink = plainMediaLink) {
  const payload = <T extends { id: string }>(media: T) => {
    const version = "modifiedAt" in media && "size" in media
      ? `${Date.parse(String(media.modifiedAt)).toString(36)}-${Number(media.size).toString(36)}` : "1";
    return {
      ...media,
      thumbnailUrl: `/api/media/${media.id}/thumbnail?v=${version}`,
      previewUrl: "kind" in media && media.kind === "video" ? `/api/media/${media.id}/preview.gif?v=${version}` : "",
      // The name is cosmetic (see media-links.ts): it makes the exported URL look like a file to
      // download managers that refuse extension-less targets. Not every media-shaped payload
      // carries a path (the dashboard's do not), so it is added only when one is there.
      streamUrl: mediaLink(media.id, mediaName(media)),
    };
  };
  const requiredMedia = (id: string) => {
    const media = libraryDb.getMedia(id);
    if (!media) throw Object.assign(new Error("Media not found"), { statusCode: 404 });
    return media;
  };

  app.get("/api/library-dashboard", async () => {
    const continueWatching = libraryDb.listMedia({ kind: "video", watched: "progress", sort: "history", pageSize: 20 }).items.map(payload);
    const oldestUnfinished = libraryDb.listMedia({ kind: "video", watched: "unfinished", sort: "oldest", pageSize: 20 }).items.map(payload);
    const recentContent = libraryDb.listMedia({ sort: "recent", pageSize: 20 }).items.map(payload);
    const recentVideos = libraryDb.listMedia({ kind: "video", sort: "recent", pageSize: 20 }).items.map(payload);
    const recentImages = libraryDb.listMedia({ kind: "image", sort: "recent", pageSize: 20 }).items.map(payload);
    return {
      stats: libraryDb.stats(), scan: catalog.status,
      featured: continueWatching[0] ?? recentVideos[0] ?? oldestUnfinished[0] ?? recentImages[0],
      featuredReason: continueWatching.length ? "continue" : "recent",
      continueWatching, oldestUnfinished, recentContent, recentVideos, recentImages,
      favorites: libraryDb.listMedia({ favorite: true, sort: "recent", pageSize: 20 }).items.map(payload),
    };
  });
  app.post("/api/scan", async () => catalog.scan());
  app.get("/api/scan/status", async () => catalog.status);
  // A group is a set of performer folders: filtering by one narrows the query to its members.
  const groupedQuery = (value: Record<string, string | undefined>) => {
    const query = libraryQuery(value);
    if (value.group) query.performers = downloadDb.groupPerformerNames(value.group.slice(0, 100));
    return query;
  };
  app.get<{ Querystring: Record<string, string | undefined> }>("/api/library", async (request) => {
    const result = libraryDb.listMedia(groupedQuery(request.query));
    return { ...result, items: result.items.map(payload) };
  });
  app.get<{ Querystring: Record<string, string | undefined> }>("/api/library/playlist", async (request) => ({ ids: libraryDb.playlist(groupedQuery(request.query)) }));
  app.get("/api/library-groups", async () => {
    const stored = new Map(libraryDb.performers().map((performer) => [performer.name.toLowerCase(), performer]));
    return downloadDb.listGroups().map((group) => {
      const names = downloadDb.groupPerformerNames(group.id);
      const members = names.map((name) => stored.get(name.toLowerCase())).filter((performer): performer is NonNullable<typeof performer> => !!performer);
      const cover = members.length ? libraryDb.getMedia(members[0].coverId) : undefined;
      return { id: group.id, name: group.name, performers: names, count: members.reduce((sum, performer) => sum + performer.count, 0),
        videos: members.reduce((sum, performer) => sum + performer.videos, 0), images: members.reduce((sum, performer) => sum + performer.images, 0),
        coverUrl: cover ? payload(cover).thumbnailUrl : "" };
    });
  });
  // Entries the library hides are filtered out of every listing below, and they are hidden exactly
  // when a read failed, so there used to be no way back except editing the database over SSH.
  app.get<{ Querystring: Record<string, string | undefined> }>("/api/library/hidden", async (request) => (
    libraryDb.hiddenMedia({ q: request.query.q?.slice(0, 200), page: positive(request.query.page, 1), pageSize: positive(request.query.pageSize, 48, 100) })
  ));
  app.post<{ Params: { id: string } }>("/api/library/hidden/:id/restore", async (request) => {
    const media = libraryDb.getMedia(request.params.id, { includeHidden: true });
    if (!media) throw Object.assign(new Error("Media not found"), { statusCode: 404 });
    // The same check that hid it: a read of the file the player would open. Deliberately not
    // `playbackFile` -- that remuxes a non-faststart MP4, which would stall this request for
    // minutes on a large file just to prove it is readable.
    let stat: fs.Stats | undefined;
    try { stat = fs.statSync(catalog.absolutePath(media)); } catch { stat = undefined; }
    if (!stat?.isFile() || stat.size <= 0) {
      throw Object.assign(new Error("The file is still unreadable, so this entry stays hidden"), { statusCode: 409 });
    }
    if (!libraryDb.markMediaPlayable(media.id)) throw Object.assign(new Error("This entry is not hidden"), { statusCode: 409 });
    return payload(requiredMedia(media.id));
  });
  // Removing a hidden entry has to work when its file is already gone: that is usually *why* it is
  // hidden, and `deleteMedia` refuses a missing file, so the row would otherwise be stuck forever.
  app.delete<{ Params: { id: string } }>("/api/library/hidden/:id", async (request) => {
    const media = libraryDb.getMedia(request.params.id, { includeHidden: true });
    if (!media) throw Object.assign(new Error("Media not found"), { statusCode: 404 });
    let bytes = 0;
    try { bytes = catalog.deleteMedia(media).bytes; }
    catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      // Only a missing file is forgiven; a permission problem must surface, not be papered over.
      if (status !== 404) throw error;
      catalog.forgetMedia(media);
    }
    return { id: media.id, bytes, fileDeleted: bytes > 0 };
  });
  app.get("/api/library-performers", async () => libraryDb.performers().map((performer) => {
    const cover = libraryDb.getMedia(performer.coverId);
    return { ...performer, coverUrl: cover ? payload(cover).thumbnailUrl : "" };
  }));
  app.get<{ Querystring: Record<string, string | undefined> }>("/api/facets", async (request) => {
    const query = groupedQuery(request.query);
    return libraryDb.facets({ performer: query.performer, performers: query.performers, watched: query.watched });
  });
  app.get<{ Params: { id: string } }>("/api/media/:id", async (request) => payload(requiredMedia(request.params.id)));

  app.put<{ Body: { enabled?: unknown; languages?: unknown } }>("/api/settings/subtitles", async (request) => {
    if (typeof request.body?.enabled !== "boolean" || !Array.isArray(request.body.languages)) throw Object.assign(new Error("enabled must be a boolean and languages must be an array"), { statusCode: 400 });
    const languages = request.body.languages.filter((item): item is string => typeof item === "string");
    if (languages.some((language) => !subtitleLanguageCodes.has(language))) throw Object.assign(new Error("One or more subtitle languages are not supported"), { statusCode: 400 });
    return libraryDb.setSubtitleSettings({ enabled: request.body.enabled, languages });
  });
  app.get("/api/subtitles/status", async () => libraryDb.subtitleOverview());
  app.get<{ Params: { id: string } }>("/api/media/:id/subtitles", async (request) => libraryDb.subtitleStatus(request.params.id) ?? requiredMedia(request.params.id));
  app.put<{ Params: { id: string; language: string }; Body: { content?: unknown; label?: unknown } }>("/api/media/:id/subtitles/:language", async (request) => {
    const media = requiredMedia(request.params.id);
    if (media.kind !== "video") throw Object.assign(new Error("Subtitles can only be added to videos"), { statusCode: 400 });
    if (!subtitleLanguageCodes.has(request.params.language)) throw Object.assign(new Error("Unsupported subtitle language"), { statusCode: 400 });
    if (typeof request.body?.content !== "string" || request.body.content.length > 6 * 1024 * 1024) throw Object.assign(new Error("A subtitle file up to 6 MB is required"), { statusCode: 400 });
    let result: { trackId: string };
    try { result = writeManualSubtitle(dataDir, media.id, request.params.language, request.body.content); }
    catch (error) { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { statusCode: 400 }); }
    const label = typeof request.body.label === "string" && request.body.label.trim() ? request.body.label.trim().slice(0, 80) : subtitleLanguageLabel(request.params.language);
    libraryDb.upsertSubtitleTrack(media.id, result.trackId, request.params.language, label, "manual", request.params.language);
    return libraryDb.subtitleStatus(media.id);
  });
  app.get<{ Params: { id: string; track: string } }>("/api/media/:id/subtitles/:track.vtt", async (request, reply) => {
    requiredMedia(request.params.id);
    if (!libraryDb.subtitleTracks(request.params.id).some((track) => track.id === request.params.track)) return reply.status(404).send({ error: "Subtitle track not found" });
    let file: string;
    try { file = subtitleFilePath(dataDir, request.params.id, request.params.track); } catch { return reply.status(404).send({ error: "Subtitle track not found" }); }
    if (!fs.existsSync(file)) return reply.status(404).send({ error: "Subtitle track not found" });
    return reply.type("text/vtt; charset=utf-8").header("cache-control", "no-store").send(fs.createReadStream(file));
  });
  app.put<{ Params: { id: string }; Body: { favorite?: unknown } }>("/api/media/:id/favorite", async (request) => {
    if (typeof request.body?.favorite !== "boolean") throw Object.assign(new Error("favorite must be a boolean"), { statusCode: 400 });
    return payload(libraryDb.setFavorite(request.params.id, request.body.favorite) ?? requiredMedia(request.params.id));
  });
  app.put<{ Params: { id: string }; Body: { position?: unknown; duration?: unknown; completed?: unknown } }>("/api/media/:id/progress", async (request) => {
    const position = Number(request.body?.position); const duration = Number(request.body?.duration);
    if (!Number.isFinite(position) || position < 0 || !Number.isFinite(duration) || duration < 0) throw Object.assign(new Error("position and duration must be non-negative numbers"), { statusCode: 400 });
    return payload(libraryDb.updateProgress(request.params.id, position, duration, request.body.completed === true) ?? requiredMedia(request.params.id));
  });
  app.post<{ Body: { ids?: unknown } }>("/api/media/delete", async (request) => {
    const ids = request.body?.ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100 || ids.some((id) => typeof id !== "string" || !/^[a-f0-9]{24}$/.test(id))) throw Object.assign(new Error("ids must contain between 1 and 100 media IDs"), { statusCode: 400 });
    const deleted: Array<{ id: string; bytes: number; downloaderTracked: boolean }> = []; const failed: Array<{ id: string; error: string }> = [];
    // A merge streams its sources for minutes while the Library page stays fully clickable, so
    // deleting one out from under it would fail the concat halfway through. Refuse instead, and let
    // the job finish first.
    const merging = new Set(mergingIds());
    for (const id of [...new Set(ids as string[])]) {
      if (merging.has(id)) { failed.push({ id, error: "This video is part of a merge that is still running — wait for it to finish" }); continue; }
      try {
        const media = requiredMedia(id); const result = catalog.deleteMedia(media); const tracked = Boolean(downloadDb.markStoredItemDeleted(media.relativePath));
        deleted.push({ id, bytes: result.bytes, downloaderTracked: tracked });
      } catch (error) { failed.push({ id, error: error instanceof Error ? error.message : String(error) }); }
    }
    return { deleted, failed };
  });
  app.get<{ Params: { id: string } }>("/api/media/:id/thumbnail", async (request, reply) => {
    const media = requiredMedia(request.params.id);
    let file: string;
    // The thumbnail is generated before the content type is declared. Fastify rejects a send()
    // whose payload does not match a type already set on the reply, so declaring image/jpeg first
    // turned this recovery path into a 500 instead of the 404 it claims to be.
    try { file = await catalog.thumbnail(media); }
    catch { return reply.status(404).send({ error: "Thumbnail is not available" }); }
    return reply.type("image/jpeg").header("cache-control", "public, max-age=31536000, immutable").send(fs.createReadStream(file));
  });
  app.get<{ Params: { id: string } }>("/api/media/:id/preview.gif", async (request, reply) => {
    const media = requiredMedia(request.params.id);
    if (media.kind !== "video") return reply.status(400).send({ error: "Animated previews are only available for videos" });
    try { return reply.type("image/gif").header("cache-control", "public, max-age=31536000, immutable").send(fs.createReadStream(await catalog.preview(media))); }
    catch (error) { app.log.warn(error, "Animated preview could not be generated"); return reply.status(422).send({ error: "Animated preview is not available" }); }
  });

  const sendMedia = async (request: FastifyRequest, reply: FastifyReply, id: string) => {
    const media = requiredMedia(id); const playback = await catalog.playbackFile(media); const file = playback.file; let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { throw Object.assign(new Error("Media file is not available"), { statusCode: 404 }); }
    if (!stat.isFile() || stat.size <= 0) { libraryDb.markMediaUnplayable(media.id); throw Object.assign(new Error("Media file is not playable"), { statusCode: 404 }); }
    const range = request.headers.range;
    // An exported link is meant for a download manager, not for a player. Without this the
    // browser opens the video inline and a multi-gigabyte file looks like a download that never
    // starts -- the same bytes, delivered, but as something the browser wants to play.
    if ((request.query as { download?: string } | undefined)?.download === "1") {
      reply.header("content-disposition", attachmentDisposition(media.relativePath));
      // Close the connection once the file is out. The player benefits from a kept-alive socket
      // for its next range request, but a download manager that reads until the connection ends
      // rather than trusting the content length would otherwise sit waiting for an EOF that only
      // arrives when the keep-alive timer expires -- a link that looks like it never answers.
      reply.header("connection", "close");
    }
    reply.header("accept-ranges", "bytes").header("content-type", playback.mimeType).header("cache-control", "private, max-age=3600");
    if (!range) return reply.header("content-length", stat.size).send(fs.createReadStream(file));
    const parsed = parseMediaRange(range, stat.size);
    if (!parsed) return reply.status(416).header("content-range", `bytes */${stat.size}`).send();
    const { start, end } = parsed;
    return reply.status(206).header("content-range", `bytes ${start}-${end}/${stat.size}`).header("content-length", end - start + 1).send(fs.createReadStream(file, { start, end }));
  };
  app.get<{ Params: { id: string } }>("/api/media/:id/stream", async (request, reply) => sendMedia(request, reply, request.params.id));
  // The same stream under a name that looks like a file. The name is ignored when serving; it only
  // exists so a download manager sees ".mp4" and can name its task properly.
  app.get<{ Params: { id: string; name: string } }>("/api/media/:id/stream/:name", async (request, reply) => sendMedia(request, reply, request.params.id));

  return { settings: () => ({ subtitles: libraryDb.subtitleSettings(), subtitleLanguages: SUBTITLE_LANGUAGES }), scan: () => catalog.scan() };
}
