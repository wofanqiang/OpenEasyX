import { DatabaseSync, type StatementSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { shortfallReason } from "../packages/capture-shortfall.js";
import { asJson, id, now, safeSegment } from "./utils.js";
import type { MediaCandidate, PersonCandidate, SourceCandidate } from "../packages/plugin-sdk/index.js";
import { firstMediaDate, oldestMediaDate, validMediaDate } from "../packages/media-date.js";
import { outputDefaults } from "../packages/output-settings.js";
import { liveCrawlBudgetDefaults } from "../packages/live-budget.js";
import { presetChoice, type PresetChoice } from "../packages/output-settings.js";
import type { VideoFingerprint } from "./video-matching.js";
import { profileIdentity, type PerformerConflict } from "../packages/profile-identity.js";
import { PerformerConflictError } from "./performer-conflict.js";

export type Performer = {
  id: string; name: string; aliases: string[]; imageUrl?: string; externalRefs: Record<string, string>; autoRecord: boolean;
  /** Recording priority: -1 low, 0 normal, 1 high. Higher priorities start first and may preempt lower live recordings. */
  priority?: number;
  /** The group (folder) this performer belongs to, if any. */
  groupId?: string;
  createdAt: string; updatedAt: string;
};

/**
 * A named folder that groups performers. Its settings sit between the global settings and the
 * per-source overrides: source > group > global. Empty / null values inherit from the global setting.
 */
export type PerformerGroup = {
  id: string; name: string;
  recordingPreset: PresetChoice; recordingPresetHd: PresetChoice;
  /** null = use the global limit; 0 = explicitly no limit for this group. */
  segmentMaxMinutes: number | null; segmentMaxMegabytes: number | null;
  performerIds: string[];
  createdAt: string; updatedAt: string;
};
export type PerformerGroupInput = Partial<Pick<PerformerGroup, "name" | "recordingPreset" | "recordingPresetHd" | "segmentMaxMinutes" | "segmentMaxMegabytes">>;

export const PERFORMER_PRIORITIES = { low: -1, normal: 0, high: 1 } as const;

/** A group segment limit: null inherits the global value, otherwise an integer between 0 and max. */
function limitValue(value: number | null, max: number): number | null {
  return value === null || !Number.isFinite(value) ? null : Math.min(max, Math.max(0, Math.trunc(value)));
}

/**
 * Resolves a stored file to the item that produced it.
 *
 * Exported so the test can EXPLAIN the exact statement the server runs. An index guard that
 * explains a hand-written copy of the query protects nothing: the copy keeps using the index
 * while the real query quietly goes back to a full table scan per media file.
 *
 * The predicate must stay on `storage_path_norm` -- the generated column -- and never on
 * `replace(storage_path, ...)`, which wraps the column and defeats every index on it.
 */
export const STORED_MEDIA_SQL = `SELECT p.name AS performer,s.domain AS source,i.* FROM items i
  JOIN performers p ON p.id=i.performer_id JOIN sources s ON s.id=i.source_id
  WHERE i.storage_path_norm=? AND i.status='completed' LIMIT 1`;

export type Source = {
  id: string; performerId: string; pluginId: string; externalId: string; label: string;
  profileUrl: string; domain: string; enabled: boolean; autoDownload: boolean;
  scraperPluginId?: string; scrapeEnabled: boolean;
  syncIntervalSeconds: number; lastSyncedAt?: string; nextSyncAt?: string; lastError?: string;
};

export type PerformerInput = { name: string; aliases?: string[]; imageUrl?: string | null };

export type DownloadItem = {
  id: string; performerId: string; sourceId: string; pluginId: string; externalId: string;
  identityKey?: string; title?: string; pageUrl?: string; mediaType: string; filename?: string;
  qualityScore: number; expectedBytes?: number; publishedAt?: string; metadata: Record<string, unknown>;
  status: string; progress: number; downloadedBytes: number; checksumSha256?: string; visualHash?: string; storagePath?: string; error?: string;
  attempts?: number; nextRetryAt?: string;
  downloadStartedAt?: string; downloadFinishedAt?: string; captureEndedAt?: string;
  duplicateOf?: string; duplicateReason?: string;
  createdAt: string; updatedAt: string;
};

export type ItemCategory = "active" | "ready" | "downloaded" | "errors" | "other";
export type ItemPageOptions = {
  page?: number; pageSize?: number; category?: ItemCategory; status?: string;
  mediaType?: string; sourceId?: string; sourceDomain?: string; performerId?: string; search?: string;
};
export type ItemPage = {
  items: DownloadItem[]; page: number; pageSize: number; total: number; totalPages: number;
  statusCounts: Record<string, number>; mediaTypes: string[];
};

export type LiveCamFavorite = {
  providerId: string; camId: string; username: string; title?: string; pageUrl: string; thumbnailUrl?: string;
  autoRecord: boolean;
  createdAt: string; updatedAt: string;
};
export type LiveCamFavoriteInput = Pick<LiveCamFavorite, "camId" | "username" | "pageUrl"> & Partial<Pick<LiveCamFavorite, "title" | "thumbnailUrl">>;
export type LiveCamFavoriteChange = { providerId: string; cam: LiveCamFavoriteInput; favorite: boolean; revision: string; state: "pending" | "sent" | "local" | "failed"; error?: string };

export const ACTIVE_ITEM_STATUSES: string[] = ["queued", "downloading", "paused", "stopping", "cancelling"];

export class Database {
  readonly sqlite: DatabaseSync;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.sqlite = new DatabaseSync(path.join(dataDir, "easyx.sqlite"));
    this.sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  // WAL sidecars grow while any reader holds a snapshot open (streaming responses, library
  // scans), so the file stopped shrinking and could dwarf the database itself. A TRUNCATE
  // checkpoint in a quiet moment trims it; a busy database simply tries again next hour.
  checkpoint(): { busy: number; log: number; checkpointed: number } | undefined {
    try { return this.sqlite.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number; log: number; checkpointed: number }; }
    catch { return undefined; }
  }

  close() { this.sqlite.close(); }

  private migrate() {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS plugin_state (
        plugin_id TEXT PRIMARY KEY, installed INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 0, config_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS performers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE, aliases_json TEXT NOT NULL DEFAULT '[]',
        image_url TEXT, external_refs_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS performers_name_unique ON performers(name COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS performer_groups (
        id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE,
        recording_preset TEXT NOT NULL DEFAULT '', recording_preset_hd TEXT NOT NULL DEFAULT '',
        segment_max_minutes INTEGER, segment_max_megabytes INTEGER,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS performer_groups_name_unique ON performer_groups(name COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS performer_identities (
        performer_id TEXT NOT NULL REFERENCES performers(id) ON DELETE CASCADE,
        plugin_id TEXT NOT NULL, external_id TEXT NOT NULL,
        PRIMARY KEY(performer_id,plugin_id,external_id)
      );
      CREATE TABLE IF NOT EXISTS performer_redirects (
        name TEXT PRIMARY KEY COLLATE NOCASE,
        performer_id TEXT NOT NULL REFERENCES performers(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY, performer_id TEXT NOT NULL REFERENCES performers(id) ON DELETE CASCADE,
        plugin_id TEXT NOT NULL, external_id TEXT NOT NULL, label TEXT NOT NULL, profile_url TEXT NOT NULL,
        domain TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, auto_download INTEGER NOT NULL DEFAULT 0,
        scraper_plugin_id TEXT, scrape_enabled INTEGER NOT NULL DEFAULT 0,
        sync_interval_minutes INTEGER NOT NULL DEFAULT 360, sync_interval_seconds INTEGER NOT NULL DEFAULT 21600,
        last_synced_at TEXT, next_sync_at TEXT, last_error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(performer_id, plugin_id, external_id)
      );
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY, performer_id TEXT NOT NULL REFERENCES performers(id) ON DELETE CASCADE,
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, plugin_id TEXT NOT NULL,
        external_id TEXT NOT NULL, identity_key TEXT, title TEXT, page_url TEXT, media_type TEXT NOT NULL,
        filename TEXT, quality_score REAL NOT NULL DEFAULT 0, expected_bytes INTEGER, published_at TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'available', progress REAL NOT NULL DEFAULT 0, downloaded_bytes INTEGER NOT NULL DEFAULT 0,
        checksum_sha256 TEXT, visual_hash TEXT, storage_path TEXT, error TEXT, duplicate_of TEXT,
        download_started_at TEXT, download_finished_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(source_id, external_id)
      );
      CREATE INDEX IF NOT EXISTS items_status_idx ON items(status, updated_at);
      CREATE INDEX IF NOT EXISTS items_identity_idx ON items(identity_key, quality_score DESC);
      CREATE INDEX IF NOT EXISTS items_checksum_idx ON items(checksum_sha256);
      CREATE TABLE IF NOT EXISTS video_fingerprints (
        item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
        file_stamp TEXT NOT NULL, fingerprint_json TEXT
      );
      CREATE TABLE IF NOT EXISTS live_recording_state (
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        room_url TEXT NOT NULL, suppressed INTEGER NOT NULL DEFAULT 0,
        offline INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(source_id,room_url)
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS live_cam_favorites (
        provider_id TEXT NOT NULL, username_key TEXT NOT NULL, cam_id TEXT NOT NULL, username TEXT NOT NULL,
        title TEXT, page_url TEXT NOT NULL, thumbnail_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(provider_id, username_key)
      );
      CREATE TABLE IF NOT EXISTS live_cam_favorite_changes (
        provider_id TEXT NOT NULL, username_key TEXT NOT NULL, cam_json TEXT NOT NULL,
        favorite INTEGER NOT NULL, revision TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', error TEXT,
        PRIMARY KEY(provider_id, username_key)
      );
    `);
    const favoriteColumns = new Set((this.sqlite.prepare("PRAGMA table_info(live_cam_favorites)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!favoriteColumns.has("auto_record")) this.sqlite.exec("ALTER TABLE live_cam_favorites ADD COLUMN auto_record INTEGER NOT NULL DEFAULT 0");
    const performerColumns = new Set((this.sqlite.prepare("PRAGMA table_info(performers)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!performerColumns.has("auto_record")) this.sqlite.exec("ALTER TABLE performers ADD COLUMN auto_record INTEGER NOT NULL DEFAULT 0");
    if (!performerColumns.has("priority")) this.sqlite.exec("ALTER TABLE performers ADD COLUMN priority INTEGER NOT NULL DEFAULT 0");
    if (!performerColumns.has("group_id")) this.sqlite.exec("ALTER TABLE performers ADD COLUMN group_id TEXT REFERENCES performer_groups(id) ON DELETE SET NULL");
    this.sqlite.exec("CREATE INDEX IF NOT EXISTS performers_group_idx ON performers(group_id)");
    const sourceColumns = new Set((this.sqlite.prepare("PRAGMA table_info(sources)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!sourceColumns.has("profile_key")) this.sqlite.exec("ALTER TABLE sources ADD COLUMN profile_key TEXT");
    for (const source of this.sqlite.prepare("SELECT id,profile_url FROM sources WHERE profile_key IS NULL").all() as Array<{ id: string; profile_url: string }>) {
      this.sqlite.prepare("UPDATE sources SET profile_key=? WHERE id=?").run(profileIdentity(source.profile_url) ?? null, source.id);
    }
    this.sqlite.exec("CREATE INDEX IF NOT EXISTS sources_profile_key_idx ON sources(profile_key,performer_id)");
    this.sqlite.exec(`INSERT OR IGNORE INTO performer_identities(performer_id,plugin_id,external_id)
      SELECT p.id,j.key,j.value FROM performers p,json_each(p.external_refs_json) j WHERE j.type='text'`);
    if (!sourceColumns.has("scraper_plugin_id")) this.sqlite.exec("ALTER TABLE sources ADD COLUMN scraper_plugin_id TEXT");
    if (!sourceColumns.has("scrape_enabled")) this.sqlite.exec("ALTER TABLE sources ADD COLUMN scrape_enabled INTEGER NOT NULL DEFAULT 0");
    if (!sourceColumns.has("sync_interval_seconds")) {
      this.sqlite.exec("ALTER TABLE sources ADD COLUMN sync_interval_seconds INTEGER NOT NULL DEFAULT 21600");
      this.sqlite.exec("UPDATE sources SET sync_interval_seconds=sync_interval_minutes*60");
    }
    const itemColumns = new Set((this.sqlite.prepare("PRAGMA table_info(items)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!itemColumns.has("original_external_id")) this.sqlite.exec("ALTER TABLE items ADD COLUMN original_external_id TEXT");
    if (!itemColumns.has("visual_hash")) this.sqlite.exec("ALTER TABLE items ADD COLUMN visual_hash TEXT");
    if (!itemColumns.has("download_started_at")) this.sqlite.exec("ALTER TABLE items ADD COLUMN download_started_at TEXT");
    if (!itemColumns.has("download_finished_at")) this.sqlite.exec("ALTER TABLE items ADD COLUMN download_finished_at TEXT");
    // When the capture process itself ended. A live recording keeps running post-processing
    // (concat + TS remux + faststart) for minutes after its ffmpeg is gone, and for that whole
    // window it is no longer capturing the room -- see activeLiveItemForSource below.
    if (!itemColumns.has("capture_ended_at")) this.sqlite.exec("ALTER TABLE items ADD COLUMN capture_ended_at TEXT");
    if (!itemColumns.has("downloaded_bytes")) this.sqlite.exec("ALTER TABLE items ADD COLUMN downloaded_bytes INTEGER NOT NULL DEFAULT 0");
    if (!itemColumns.has("duplicate_reason")) this.sqlite.exec("ALTER TABLE items ADD COLUMN duplicate_reason TEXT");
    if (!itemColumns.has("attempts")) this.sqlite.exec("ALTER TABLE items ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    if (!itemColumns.has("next_retry_at")) this.sqlite.exec("ALTER TABLE items ADD COLUMN next_retry_at TEXT");
    // A plain column maintained by the write paths, not a generated one: the queue queries used
    // to derive "is this a live capture" with json_extract(...) on metadata_json, which no index
    // can serve, so every scheduler tick (1s x slot) scanned the whole table. Backfill once so
    // databases written before this column existed keep the same pool split.
    if (!itemColumns.has("is_live")) {
      this.sqlite.exec("ALTER TABLE items ADD COLUMN is_live INTEGER NOT NULL DEFAULT 0");
      this.sqlite.exec("UPDATE items SET is_live=1 WHERE json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,'$.live')=1");
    }
    // Recordings filed before a shortfall had a name carry `truncated`/`videoTruncated` and nothing
    // ever read them, so they sit in the library looking complete. Promote those flags to the marker
    // the Activity page and the card show, which is also what makes the recordings already on disk
    // visible instead of only the ones recorded from now on. Runs once: the promoted rows stop
    // matching the query.
    const unnamedShortfall = this.sqlite.prepare(`SELECT id,metadata_json FROM items WHERE
      (json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,'$.truncated')=1
        OR json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,'$.videoTruncated')=1)
      AND json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,'$.incomplete') IS NULL`).all() as Array<{ id: string; metadata_json: string }>;
    for (const row of unnamedShortfall) {
      try {
        const stored = JSON.parse(row.metadata_json) as Record<string, unknown>;
        const reason = shortfallReason({
          expectedSec: typeof stored.expectedDurationSec === "number" ? stored.expectedDurationSec : undefined,
          actualSec: typeof stored.actualDurationSec === "number" ? stored.actualDurationSec : undefined,
          containerSec: typeof stored.containerDurationSec === "number" ? stored.containerDurationSec : undefined,
          videoSec: typeof stored.videoTrackSec === "number" ? stored.videoTrackSec : undefined,
        });
        if (reason) this.setItemMetadata(row.id, { incomplete: true, incompleteReason: reason });
      } catch { /* A row whose metadata will not parse stays as it is; a repair must not block boot. */ }
    }
    // storedMediaMetadata matches items by their storage path with the separator normalised, which
    // wraps the column in replace() and therefore defeats every index on storage_path -- a library
    // scan ran one full table scan per media file (O(files x items)). A generated column keeps the
    // exact same semantics but is indexable, and it needs no write-path maintenance: SQLite derives
    // it from storage_path.
    //
    // The probe MUST be table_xinfo. PRAGMA table_info omits generated columns, so a table_info
    // guard would think the column was missing on every boot, re-run the ALTER, and crash the
    // process on "duplicate column name".
    const itemXColumns = new Set((this.sqlite.prepare("PRAGMA table_xinfo(items)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!itemXColumns.has("storage_path_norm")) {
      this.sqlite.exec("ALTER TABLE items ADD COLUMN storage_path_norm TEXT GENERATED ALWAYS AS (replace(storage_path,'\\','/')) VIRTUAL");
    }
    this.sqlite.exec("CREATE INDEX IF NOT EXISTS items_storage_norm_idx ON items(storage_path_norm,status)");
    // (status, is_live, created_at) rather than also carrying next_retry_at: the OR in the
    // queue predicate would sever the ordering, forcing a temp b-tree sort per tick, while
    // this shape lets SQLite walk straight to the oldest eligible row and stop at LIMIT 1.
    this.sqlite.exec("CREATE INDEX IF NOT EXISTS items_queue_pool_idx ON items(status,is_live,created_at)");
    this.sqlite.exec("CREATE INDEX IF NOT EXISTS items_source_live_idx ON items(source_id,is_live,status)");
    this.sqlite.exec("CREATE INDEX IF NOT EXISTS items_visual_hash_idx ON items(performer_id,media_type,visual_hash)");
    this.sqlite.exec("CREATE INDEX IF NOT EXISTS items_storage_path_idx ON items(storage_path)");
    this.migrateNitterToPublicX();
    this.setDefault("retentionDays", 0);
    this.setDefault("maxConcurrentDownloads", 2);
    this.setDefault("maxConcurrentRecordings", 4);
    this.setDefault("minFreeDiskGb", 1);
    this.setDefault("downloadRetryAttempts", 5);
    this.setDefault("downloadRetryBaseSeconds", 30);
    this.setDefault("downloadStallTimeoutSeconds", 120);
    // Live captures get a tighter bound: they produce bytes continuously, so a minute of silence
    // is a dead capture rather than a slow one, and every waited second is lost broadcast.
    this.setDefault("liveStallTimeoutSeconds", 60);
    this.setDefault("autoQueueDiscovered", true);
    this.setDefault("defaultScrapeIntervalMinutes", 360);
    this.setDefault("defaultLiveIntervalSeconds", 10);
    this.setDefault("autoRecordCheckSeconds", 60);
    // Two independent inputs each start at their own live edge, which bakes a constant A/V offset
    // into the capture; "split" is the behaviour every existing install has, so it stays the default.
    this.setDefault("liveCaptureInput", "split");
    // 1080 keeps a full-HD broadcast intact while stopping a 1440p one from splitting the
    // recording into files that no longer share a layout.
    this.setDefault("recordingMaxHeight", 1080);
    this.setDefault("autoRecordCooldownSeconds", 120);
    this.setDefault("autoRecordMinBytes", 5 * 1024 * 1024);
    this.setDefault("admin_password_hash", "");
    for (const [key, value] of Object.entries(outputDefaults)) this.setDefault(key, value);
    for (const [key, value] of Object.entries(liveCrawlBudgetDefaults)) this.setDefault(key, value);
  }

  private migrateNitterToPublicX() {
    const legacyId = "org.easyx.nitter-rss"; const publicId = "org.easyx.x";
    const legacy = this.sqlite.prepare("SELECT * FROM plugin_state WHERE plugin_id=?").get(legacyId) as any;
    if (legacy) {
      const current = this.sqlite.prepare("SELECT * FROM plugin_state WHERE plugin_id=?").get(publicId) as any;
      const legacyConfig = asJson<Record<string, unknown>>(legacy.config_json, {});
      const currentConfig = asJson<Record<string, unknown>>(current?.config_json, {});
      const migratedConfig = {
        ...Object.fromEntries(["maxItems", "includeImages", "includeVideos"].flatMap((key) => legacyConfig[key] === undefined ? [] : [[key, legacyConfig[key]]])),
        ...currentConfig,
      };
      this.sqlite.prepare(`INSERT INTO plugin_state(plugin_id,installed,enabled,config_json,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(plugin_id) DO UPDATE SET installed=excluded.installed,enabled=excluded.enabled,config_json=excluded.config_json,updated_at=excluded.updated_at`)
        .run(publicId, current?.installed || legacy.installed ? 1 : 0, current?.enabled || legacy.enabled ? 1 : 0, JSON.stringify(migratedConfig), now());
      this.sqlite.prepare("DELETE FROM plugin_state WHERE plugin_id=?").run(legacyId);
    }
    this.sqlite.prepare("UPDATE sources SET scraper_plugin_id=? WHERE scraper_plugin_id=?").run(publicId, legacyId);
    this.sqlite.prepare("UPDATE items SET plugin_id=? WHERE plugin_id=?").run(publicId, legacyId);
  }

  private setDefault(key: string, value: unknown) {
    this.sqlite.prepare("INSERT OR IGNORE INTO settings(key,value_json,updated_at) VALUES(?,?,?)")
      .run(key, JSON.stringify(value), now());
  }

  getSettings(): Record<string, unknown> {
    return Object.fromEntries((this.sqlite.prepare("SELECT * FROM settings").all() as any[])
      .map((row) => [row.key, asJson(row.value_json, null)]));
  }

  // Cached because a library scan calls this once per media file. Re-preparing the statement on
  // every call meant one SQL compile per file, on a single-threaded event loop that is also
  // running the recording scheduler.
  private storedMediaStmt?: StatementSync;

  storedMediaMetadata(relativePath: string): Record<string, unknown> {
    const normalized = relativePath.replaceAll("\\", "/");
    this.storedMediaStmt ??= this.sqlite.prepare(STORED_MEDIA_SQL);
    const row = this.storedMediaStmt.get(normalized) as any;
    if (!row) return {};
    const stored = asJson<Record<string, unknown>>(row.metadata_json, {});
    const live = stored.live === true;
    const recordedAt = live ? firstMediaDate(row.download_started_at, row.created_at) : undefined;
    const publishedAt = live ? recordedAt : validMediaDate(row.published_at);
    // A capture that was filed while its content fell short is carried into the library with the
    // reason attached: the file stays catalogued and playable (it is real footage), but a card that
    // silently looks like a complete recording is how a 18-second clip passes for a finished one.
    const incompleteReason = stored.incomplete === true && typeof stored.incompleteReason === "string" ? stored.incompleteReason : undefined;
    return { performer: row.performer, source: row.source, ...(row.title ? { title: row.title } : {}),
      live, ...(recordedAt ? { recordedAt } : {}), ...(publishedAt ? { publishedAt } : {}),
      ...(incompleteReason ? { incomplete: true, incompleteReason } : {}),
      downloadedAt: firstMediaDate(row.download_started_at, row.created_at) };
  }

  updateSettings(values: Record<string, unknown>) {
    const stmt = this.sqlite.prepare("INSERT INTO settings(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at");
    for (const [key, value] of Object.entries(values)) stmt.run(key, JSON.stringify(value), now());
    return this.getSettings();
  }

  listLiveCamFavorites(providerId?: string): LiveCamFavorite[] {
    const rows = providerId
      ? this.sqlite.prepare("SELECT * FROM live_cam_favorites WHERE provider_id=? ORDER BY username COLLATE NOCASE").all(providerId)
      : this.sqlite.prepare("SELECT * FROM live_cam_favorites ORDER BY username COLLATE NOCASE").all();
    return (rows as any[]).map(this.mapLiveCamFavorite);
  }

  setLiveCamFavoriteAutoRecord(providerId: string, username: string, autoRecord: boolean): LiveCamFavorite | undefined {
    const usernameKey = username.trim().toLowerCase();
    const updated = this.sqlite.prepare("UPDATE live_cam_favorites SET auto_record=?,updated_at=? WHERE provider_id=? AND username_key=?")
      .run(autoRecord ? 1 : 0, now(), providerId, usernameKey);
    if (!updated.changes) return undefined;
    const row = this.sqlite.prepare("SELECT * FROM live_cam_favorites WHERE provider_id=? AND username_key=?").get(providerId, usernameKey) as any;
    return row ? this.mapLiveCamFavorite(row) : undefined;
  }

  isLiveCamFavorite(providerId: string, username: string): boolean {
    return Boolean(this.sqlite.prepare("SELECT 1 FROM live_cam_favorites WHERE provider_id=? AND username_key=?").get(providerId, username.trim().toLowerCase()));
  }

  setLiveCamFavorite(providerId: string, cam: LiveCamFavoriteInput, favorite: boolean): LiveCamFavorite | undefined {
    const usernameKey = cam.username.trim().toLowerCase();
    if (!favorite) {
      this.sqlite.prepare("DELETE FROM live_cam_favorites WHERE provider_id=? AND username_key=?").run(providerId, usernameKey);
      return undefined;
    }
    const stamp = now();
    this.sqlite.prepare(`INSERT INTO live_cam_favorites(provider_id,username_key,cam_id,username,title,page_url,thumbnail_url,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(provider_id,username_key) DO UPDATE SET
      cam_id=excluded.cam_id,username=excluded.username,title=excluded.title,page_url=excluded.page_url,
      thumbnail_url=COALESCE(excluded.thumbnail_url,live_cam_favorites.thumbnail_url),updated_at=excluded.updated_at`)
      .run(providerId, usernameKey, cam.camId, cam.username, cam.title ?? null, cam.pageUrl, cam.thumbnailUrl ?? null, stamp, stamp);
    const row = this.sqlite.prepare("SELECT * FROM live_cam_favorites WHERE provider_id=? AND username_key=?").get(providerId, usernameKey) as any;
    return row ? this.mapLiveCamFavorite(row) : undefined;
  }

  saveLiveCamFavoriteChange(providerId: string, cam: LiveCamFavoriteInput, favorite: boolean) {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const item = this.setLiveCamFavorite(providerId, cam, favorite);
      this.sqlite.prepare(`INSERT INTO live_cam_favorite_changes(provider_id,username_key,cam_json,favorite,revision,state)
        VALUES(?,?,?,?,?,'pending') ON CONFLICT(provider_id,username_key) DO UPDATE SET
        cam_json=excluded.cam_json,favorite=excluded.favorite,revision=excluded.revision,state='pending',error=NULL`)
        .run(providerId, cam.username.toLowerCase(), JSON.stringify(cam), favorite ? 1 : 0, id("favorite"));
      this.sqlite.exec("COMMIT"); return item;
    } catch (error) { this.sqlite.exec("ROLLBACK"); throw error; }
  }

  listLiveCamFavoriteChanges(providerId?: string): LiveCamFavoriteChange[] {
    const rows = providerId ? this.sqlite.prepare("SELECT * FROM live_cam_favorite_changes WHERE provider_id=?").all(providerId)
      : this.sqlite.prepare("SELECT * FROM live_cam_favorite_changes").all();
    return (rows as any[]).map((row) => ({ providerId: row.provider_id, cam: asJson<LiveCamFavoriteInput>(row.cam_json, { camId: "", username: "", pageUrl: "" }), favorite: !!row.favorite, revision: row.revision, state: row.state, ...(row.error ? { error: row.error } : {}) }));
  }

  updateLiveCamFavoriteChange(revision: string, state: LiveCamFavoriteChange["state"], error?: string) {
    this.sqlite.prepare("UPDATE live_cam_favorite_changes SET state=?,error=? WHERE revision=?").run(state, error ?? null, revision);
  }

  confirmLiveCamFavoriteChange(revision: string) {
    this.sqlite.prepare("DELETE FROM live_cam_favorite_changes WHERE revision=?").run(revision);
  }

  getPluginState(pluginId: string) {
    const row = this.sqlite.prepare("SELECT * FROM plugin_state WHERE plugin_id=?").get(pluginId) as any;
    return row ? { installed: !!row.installed, enabled: !!row.enabled, config: asJson<Record<string, unknown>>(row.config_json, {}) } : { installed: false, enabled: false, config: {} };
  }

  setPluginState(pluginId: string, patch: { installed?: boolean; enabled?: boolean; config?: Record<string, unknown> }) {
    const old = this.getPluginState(pluginId);
    const next = { ...old, ...patch };
    this.sqlite.prepare(`INSERT INTO plugin_state(plugin_id,installed,enabled,config_json,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(plugin_id) DO UPDATE SET installed=excluded.installed, enabled=excluded.enabled, config_json=excluded.config_json, updated_at=excluded.updated_at`)
      .run(pluginId, next.installed ? 1 : 0, next.enabled ? 1 : 0, JSON.stringify(next.config), now());
    return next;
  }

  listPerformers(): Performer[] {
    return (this.sqlite.prepare("SELECT * FROM performers ORDER BY name").all() as any[]).map(this.mapPerformer);
  }

  getPerformer(performerId: string): Performer | undefined {
    const row = this.sqlite.prepare("SELECT * FROM performers WHERE id=?").get(performerId) as any;
    return row ? this.mapPerformer(row) : undefined;
  }

  getPerformerByName(name: string): Performer | undefined {
    const row = this.sqlite.prepare("SELECT * FROM performers WHERE name=? COLLATE NOCASE").get(name) as any;
    return row ? this.mapPerformer(row) : undefined;
  }

  resolvePerformerName(name: string): string {
    const row = this.sqlite.prepare("SELECT p.name FROM performer_redirects r JOIN performers p ON p.id=r.performer_id WHERE r.name=? COLLATE NOCASE").get(name) as { name: string } | undefined;
    return row?.name ?? name;
  }

  findPerformerByIdentity(pluginId: string, externalId: string): Performer | undefined {
    const row = this.sqlite.prepare("SELECT p.* FROM performer_identities i JOIN performers p ON p.id=i.performer_id WHERE i.plugin_id=? AND i.external_id=? LIMIT 1").get(pluginId, externalId) as any;
    return row ? this.mapPerformer(row) : undefined;
  }

  sourceConflicts(performerId: string, profileUrl?: string): PerformerConflict[] {
    const keys = profileUrl === undefined
      ? this.listSources(performerId).map((source) => ({ key: profileIdentity(source.profileUrl), url: source.profileUrl }))
      : [{ key: profileIdentity(profileUrl), url: profileUrl }];
    const conflicts = new Map<string, PerformerConflict>();
    for (const { key, url } of keys) {
      if (!key) continue;
      const rows = this.sqlite.prepare("SELECT DISTINCT p.id,p.name FROM sources s JOIN performers p ON p.id=s.performer_id WHERE s.profile_key=? AND p.id<>?").all(key, performerId) as Array<{ id: string; name: string }>;
      for (const existingPerformer of rows) conflicts.set(existingPerformer.id, { performerId, existingPerformer, profileUrl: url });
    }
    return [...conflicts.values()];
  }

  private assertSourceOwner(performerId: string, profileUrl: string) {
    const conflict = this.sourceConflicts(performerId, profileUrl)[0];
    if (conflict) throw new PerformerConflictError(conflict);
  }

  createPerformer(values: PerformerInput): Performer {
    const mergedName = this.resolvePerformerName(values.name);
    if (mergedName !== values.name) throw Object.assign(new Error(`This name belongs to the merged profile ${mergedName}`), { statusCode: 409 });
    const performerId = id("person"); const stamp = now();
    this.sqlite.prepare("INSERT INTO performers(id,name,aliases_json,image_url,external_refs_json,auto_record,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(performerId, values.name, JSON.stringify(values.aliases ?? []), values.imageUrl ?? null, "{}", 0, stamp, stamp);
    return this.getPerformer(performerId)!;
  }

  updatePerformer(performerId: string, values: PerformerInput): Performer | undefined {
    const performer = this.getPerformer(performerId);
    if (!performer) return undefined;
    this.sqlite.prepare("UPDATE performers SET name=?,aliases_json=?,image_url=?,updated_at=? WHERE id=?")
      .run(values.name, JSON.stringify(values.aliases ?? []), values.imageUrl ?? null, now(), performerId);
    return this.getPerformer(performerId);
  }

  setPerformerAutoRecord(performerId: string, autoRecord: boolean): boolean {
    return this.sqlite.prepare("UPDATE performers SET auto_record=?,updated_at=? WHERE id=?").run(autoRecord ? 1 : 0, now(), performerId).changes > 0;
  }

  /** Merges imported details into a performer: aliases and links are added, an existing image is kept. */
  mergePerformerDetails(performerId: string, values: { aliases?: string[]; imageUrl?: string; externalRefs?: Record<string, string>; identities?: Array<{ pluginId: string; externalId: string }> }): Performer | undefined {
    const performer = this.getPerformer(performerId);
    if (!performer) return undefined;
    const aliases = [...new Map([...performer.aliases, ...(values.aliases ?? [])]
      .filter((alias) => typeof alias === "string" && alias.trim() && alias.toLowerCase() !== performer.name.toLowerCase())
      .map((alias) => [alias.toLowerCase(), alias])).values()];
    const identities = [...Object.entries(values.externalRefs ?? {}).map(([pluginId, externalId]) => ({ pluginId, externalId })), ...(values.identities ?? [])];
    for (const { pluginId, externalId } of identities) {
      const owner = this.findPerformerByIdentity(pluginId, externalId);
      if (owner && owner.id !== performerId) throw new PerformerConflictError({ performerId, existingPerformer: owner });
    }
    const refs = { ...Object.fromEntries(Object.entries(values.externalRefs ?? {}).filter(([, value]) => typeof value === "string" && value)), ...performer.externalRefs };
    this.sqlite.prepare("UPDATE performers SET aliases_json=?,image_url=COALESCE(image_url,?),external_refs_json=?,updated_at=? WHERE id=?")
      .run(JSON.stringify(aliases), values.imageUrl ?? null, JSON.stringify(refs), now(), performerId);
    const identity = this.sqlite.prepare("INSERT OR IGNORE INTO performer_identities(performer_id,plugin_id,external_id) VALUES(?,?,?)");
    for (const { pluginId, externalId } of identities) identity.run(performerId, pluginId, externalId);
    return this.getPerformer(performerId);
  }

  performerIdentities(performerId: string): Array<{ pluginId: string; externalId: string }> {
    return this.sqlite.prepare("SELECT plugin_id AS pluginId, external_id AS externalId FROM performer_identities WHERE performer_id=? ORDER BY plugin_id,external_id").all(performerId) as Array<{ pluginId: string; externalId: string }>;
  }

  setPerformerPriority(performerId: string, priority: number): Performer | undefined {
    const value = Math.max(-1, Math.min(1, Math.trunc(priority)));
    this.sqlite.prepare("UPDATE performers SET priority=?,updated_at=? WHERE id=?").run(value, now(), performerId);
    return this.getPerformer(performerId);
  }

  /** Recording priority of the performer an item belongs to (0 when unknown). */
  itemPriority(itemId: string): number {
    const row = this.sqlite.prepare("SELECT p.priority FROM items i LEFT JOIN performers p ON p.id=i.performer_id WHERE i.id=?").get(itemId) as { priority: number | null } | undefined;
    return Number(row?.priority ?? 0) || 0;
  }

  /** Priorities of queued live recordings, highest first. */
  queuedLivePriorities(): number[] {
    return (this.sqlite.prepare(`SELECT COALESCE(p.priority,0) AS priority FROM items i LEFT JOIN performers p ON p.id=i.performer_id
      WHERE i.status='queued' AND json_extract(i.metadata_json,'$.live')=1 ORDER BY priority DESC, i.created_at`).all() as Array<{ priority: number }>)
      .map((row) => Number(row.priority) || 0);
  }

  listGroups(): PerformerGroup[] {
    const members = new Map<string, string[]>();
    for (const row of this.sqlite.prepare("SELECT id,group_id FROM performers WHERE group_id IS NOT NULL ORDER BY name").all() as Array<{ id: string; group_id: string }>) {
      members.set(row.group_id, [...(members.get(row.group_id) ?? []), row.id]);
    }
    return (this.sqlite.prepare("SELECT * FROM performer_groups ORDER BY name").all() as any[]).map((row) => this.mapGroup(row, members.get(row.id) ?? []));
  }

  getGroup(groupId: string): PerformerGroup | undefined {
    return this.listGroups().find((group) => group.id === groupId);
  }

  getGroupByName(name: string): PerformerGroup | undefined {
    const row = this.sqlite.prepare("SELECT id FROM performer_groups WHERE name=? COLLATE NOCASE").get(name.trim()) as { id: string } | undefined;
    return row ? this.getGroup(row.id) : undefined;
  }

  createGroup(values: PerformerGroupInput & { name: string }): PerformerGroup {
    const name = values.name.trim();
    if (!name) throw Object.assign(new Error("A group needs a name"), { statusCode: 400 });
    if (this.getGroupByName(name)) throw Object.assign(new Error("A group with this name already exists"), { statusCode: 409 });
    const groupId = id("group"); const stamp = now();
    this.sqlite.prepare("INSERT INTO performer_groups(id,name,created_at,updated_at) VALUES(?,?,?,?)").run(groupId, name, stamp, stamp);
    return this.updateGroup(groupId, values)!;
  }

  updateGroup(groupId: string, values: PerformerGroupInput): PerformerGroup | undefined {
    const group = this.getGroup(groupId); if (!group) return undefined;
    if (values.name !== undefined) {
      const name = values.name.trim();
      if (!name) throw Object.assign(new Error("A group needs a name"), { statusCode: 400 });
      const same = this.getGroupByName(name);
      if (same && same.id !== groupId) throw Object.assign(new Error("A group with this name already exists"), { statusCode: 409 });
      this.sqlite.prepare("UPDATE performer_groups SET name=? WHERE id=?").run(name, groupId);
    }
    if (values.recordingPreset !== undefined) this.sqlite.prepare("UPDATE performer_groups SET recording_preset=? WHERE id=?").run(presetChoice(values.recordingPreset), groupId);
    if (values.recordingPresetHd !== undefined) this.sqlite.prepare("UPDATE performer_groups SET recording_preset_hd=? WHERE id=?").run(presetChoice(values.recordingPresetHd), groupId);
    if (values.segmentMaxMinutes !== undefined) this.sqlite.prepare("UPDATE performer_groups SET segment_max_minutes=? WHERE id=?").run(limitValue(values.segmentMaxMinutes, 1440), groupId);
    if (values.segmentMaxMegabytes !== undefined) this.sqlite.prepare("UPDATE performer_groups SET segment_max_megabytes=? WHERE id=?").run(limitValue(values.segmentMaxMegabytes, 1_048_576), groupId);
    this.sqlite.prepare("UPDATE performer_groups SET updated_at=? WHERE id=?").run(now(), groupId);
    return this.getGroup(groupId);
  }

  /** Deleting a group only ungroups its performers; their files and sources are untouched. */
  deleteGroup(groupId: string): boolean {
    return this.sqlite.prepare("DELETE FROM performer_groups WHERE id=?").run(groupId).changes > 0;
  }

  /** Put a performer in a group, or take it out with null. A performer belongs to at most one group. */
  setPerformerGroup(performerId: string, groupId: string | null): Performer | undefined {
    if (!this.getPerformer(performerId)) return undefined;
    if (groupId !== null && !this.getGroup(groupId)) throw Object.assign(new Error("Group not found"), { statusCode: 404 });
    this.sqlite.prepare("UPDATE performers SET group_id=?,updated_at=? WHERE id=?").run(groupId, now(), performerId);
    return this.getPerformer(performerId);
  }

  /** The group of the performer an item belongs to. */
  groupOfPerformer(performerId: string): PerformerGroup | undefined {
    const row = this.sqlite.prepare("SELECT group_id FROM performers WHERE id=?").get(performerId) as { group_id: string | null } | undefined;
    return row?.group_id ? this.getGroup(row.group_id) : undefined;
  }

  /** Library folder names (performer names) of a group's members. */
  groupPerformerNames(groupId: string): string[] {
    return (this.sqlite.prepare("SELECT name FROM performers WHERE group_id=? ORDER BY name").all(groupId) as Array<{ name: string }>).map((row) => row.name);
  }

  private mapGroup(row: any, performerIds: string[]): PerformerGroup {
    const limit = (value: unknown) => value === null || value === undefined ? null : Number(value);
    return { id: row.id, name: row.name, recordingPreset: presetChoice(row.recording_preset), recordingPresetHd: presetChoice(row.recording_preset_hd),
      segmentMaxMinutes: limit(row.segment_max_minutes), segmentMaxMegabytes: limit(row.segment_max_megabytes), performerIds,
      createdAt: row.created_at, updatedAt: row.updated_at };
  }

  deletePerformer(performerId: string): boolean {
    return this.sqlite.prepare("DELETE FROM performers WHERE id=?").run(performerId).changes > 0;
  }

  performerMergePreview(fromId: string, targetId: string) {
    if (fromId === targetId) throw Object.assign(new Error("Choose two different performers"), { statusCode: 400 });
    const from = this.getPerformer(fromId); const target = this.getPerformer(targetId);
    if (!from || !target) throw Object.assign(new Error("Performer not found"), { statusCode: 404 });
    const counts = (performer: Performer) => ({ id: performer.id, name: performer.name,
      sources: this.listSources(performer.id).length,
      files: Number((this.sqlite.prepare("SELECT count(*) n FROM items WHERE performer_id=? AND storage_path IS NOT NULL").get(performer.id) as any).n) });
    const active = this.sqlite.prepare("SELECT id FROM items WHERE performer_id IN (?,?) AND status IN ('downloading','paused','stopping','cancelling') LIMIT 1").get(fromId, targetId);
    return { from: counts(from), target: counts(target), blocked: !!active };
  }

  mergePerformers(fromId: string, targetId: string, imageUrl?: string) {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const preview = this.performerMergePreview(fromId, targetId);
      if (preview.blocked) throw Object.assign(new Error("Finish or cancel active downloads for both performers before merging"), { statusCode: 409 });
      const from = this.getPerformer(fromId)!; const target = this.getPerformer(targetId)!;
      const aliases = [...new Set([...target.aliases, from.name, ...from.aliases])].filter((name) => name.toLowerCase() !== target.name.toLowerCase());
      this.sqlite.prepare("UPDATE performers SET aliases_json=?,external_refs_json=?,image_url=?,updated_at=? WHERE id=?")
        .run(JSON.stringify(aliases), JSON.stringify({ ...from.externalRefs, ...target.externalRefs }), target.imageUrl ?? imageUrl ?? from.imageUrl ?? null, now(), targetId);
      this.sqlite.prepare("INSERT OR IGNORE INTO performer_identities SELECT ?,plugin_id,external_id FROM performer_identities WHERE performer_id=?").run(targetId, fromId);
      this.sqlite.prepare("UPDATE items SET performer_id=? WHERE performer_id=?").run(targetId, fromId);
      for (const source of this.listSources(fromId)) {
        const same = this.sqlite.prepare("SELECT id FROM sources WHERE performer_id=? AND plugin_id=? AND (external_id=? OR (profile_key IS NOT NULL AND profile_key=?)) ORDER BY created_at LIMIT 1")
          .get(targetId, source.pluginId, source.externalId, profileIdentity(source.profileUrl) ?? null) as { id: string } | undefined;
        if (!same) this.sqlite.prepare("UPDATE sources SET performer_id=?,updated_at=? WHERE id=?").run(targetId, now(), source.id);
        else {
          // Keep every item ID and storage path, including two already stored
          // variants of the same external ID. The resolver still sees its original ID.
          for (const item of this.sqlite.prepare("SELECT id,external_id FROM items WHERE source_id=?").all(source.id) as Array<{ id: string; external_id: string }>) {
            const collision = this.sqlite.prepare("SELECT id FROM items WHERE source_id=? AND external_id=?").get(same.id, item.external_id);
            if (collision) this.sqlite.prepare("UPDATE items SET original_external_id=COALESCE(original_external_id,external_id),external_id=? WHERE id=?")
              .run(`merged:${item.id}`, item.id);
          }
          this.sqlite.prepare("UPDATE items SET source_id=? WHERE source_id=?").run(same.id, source.id);
          this.sqlite.prepare("DELETE FROM sources WHERE id=?").run(source.id);
        }
      }
      this.sqlite.prepare("UPDATE performer_redirects SET performer_id=? WHERE performer_id=?").run(targetId, fromId);
      this.sqlite.prepare("INSERT INTO performer_redirects(name,performer_id) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET performer_id=excluded.performer_id").run(from.name, targetId);
      if (safeSegment(from.name) !== from.name && !this.getPerformerByName(safeSegment(from.name))) this.sqlite.prepare("INSERT INTO performer_redirects(name,performer_id) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET performer_id=excluded.performer_id").run(safeSegment(from.name), targetId);
      this.sqlite.prepare("UPDATE performers SET group_id=(SELECT group_id FROM performers WHERE id=?) WHERE id=? AND group_id IS NULL").run(fromId, targetId);
      this.sqlite.prepare("DELETE FROM performers WHERE id=?").run(fromId);
      this.sqlite.exec("COMMIT");
      return { performer: this.getPerformer(targetId)!, previousName: from.name };
    } catch (error) { this.sqlite.exec("ROLLBACK"); throw error; }
  }

  upsertPerformer(candidate: PersonCandidate, pluginId: string, targetPerformerId?: string): Performer {
    const owner = this.findPerformerByIdentity(pluginId, candidate.externalId);
    const existing = (targetPerformerId
      ? this.sqlite.prepare("SELECT * FROM performers WHERE id=?").get(targetPerformerId)
      : this.sqlite.prepare("SELECT * FROM performers WHERE name=? COLLATE NOCASE").get(this.resolvePerformerName(candidate.name))
        ?? (owner ? this.sqlite.prepare("SELECT * FROM performers WHERE id=?").get(owner.id) : undefined)) as any;
    if (owner && existing && owner.id !== existing.id) throw new PerformerConflictError({ performerId: existing.id, existingPerformer: owner, profileUrl: candidate.profileUrls?.[0] });
    const stamp = now();
    if (existing) {
      const aliases = [...new Set([...asJson<string[]>(existing.aliases_json, []), ...(candidate.aliases ?? []), ...(candidate.name.toLowerCase() !== existing.name.toLowerCase() ? [candidate.name] : [])])];
      const refs = { ...asJson<Record<string, string>>(existing.external_refs_json, {}), [pluginId]: candidate.externalId };
      this.sqlite.prepare("UPDATE performers SET aliases_json=?, image_url=COALESCE(?,image_url), external_refs_json=?, updated_at=? WHERE id=?")
        .run(JSON.stringify(aliases), candidate.imageUrl ?? null, JSON.stringify(refs), stamp, existing.id);
      this.sqlite.prepare("INSERT OR IGNORE INTO performer_identities VALUES(?,?,?)").run(existing.id, pluginId, candidate.externalId);
      return this.getPerformer(existing.id)!;
    }
    const performerId = id("person");
    this.sqlite.prepare("INSERT INTO performers(id,name,aliases_json,image_url,external_refs_json,auto_record,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(performerId, candidate.name, JSON.stringify(candidate.aliases ?? []), candidate.imageUrl ?? null, JSON.stringify({ [pluginId]: candidate.externalId }), 0, stamp, stamp);
    this.sqlite.prepare("INSERT OR IGNORE INTO performer_identities VALUES(?,?,?)").run(performerId, pluginId, candidate.externalId);
    return this.getPerformer(performerId)!;
  }

  private mapPerformer(row: any): Performer {
    return { id: row.id, name: row.name, aliases: asJson(row.aliases_json, []), imageUrl: row.image_url ?? undefined,
      externalRefs: asJson(row.external_refs_json, {}), autoRecord: !!row.auto_record, priority: Number(row.priority ?? 0) || 0, groupId: row.group_id ?? undefined, createdAt: row.created_at, updatedAt: row.updated_at };
  }

  addSource(performerId: string, pluginId: string, candidate: SourceCandidate): Source {
    this.assertSourceOwner(performerId, candidate.profileUrl);
    const sourceId = id("source"); const stamp = now();
    this.sqlite.prepare(`INSERT INTO sources(id,performer_id,plugin_id,external_id,label,profile_url,domain,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(performer_id,plugin_id,external_id) DO UPDATE SET label=excluded.label,profile_url=excluded.profile_url,domain=excluded.domain,updated_at=excluded.updated_at`)
      .run(sourceId, performerId, pluginId, candidate.externalId, candidate.label, candidate.profileUrl, candidate.domain, stamp, stamp);
    const row = this.sqlite.prepare("SELECT * FROM sources WHERE performer_id=? AND plugin_id=? AND external_id=?").get(performerId, pluginId, candidate.externalId) as any;
    this.sqlite.prepare("UPDATE sources SET profile_key=? WHERE id=?").run(profileIdentity(candidate.profileUrl) ?? null, row.id);
    return this.mapSource(row);
  }

  listSources(performerId?: string): Source[] {
    const rows = performerId
      ? this.sqlite.prepare("SELECT * FROM sources WHERE performer_id=? ORDER BY domain").all(performerId)
      : this.sqlite.prepare("SELECT * FROM sources ORDER BY updated_at DESC").all();
    return (rows as any[]).map(this.mapSource);
  }

  getSource(sourceId: string): Source | undefined {
    const row = this.sqlite.prepare("SELECT * FROM sources WHERE id=?").get(sourceId) as any;
    return row ? this.mapSource(row) : undefined;
  }

  updateSource(sourceId: string, values: Partial<Pick<Source, "pluginId" | "label" | "profileUrl" | "domain" | "enabled" | "autoDownload" | "scrapeEnabled" | "syncIntervalSeconds">> & { scraperPluginId?: string | null }) {
    const source = this.getSource(sourceId); if (!source) return undefined;
    // Refreshing an already stored account must not turn a legacy conflict into
    // a runtime failure. New associations still require an explicit merge.
    if (values.profileUrl !== undefined && profileIdentity(values.profileUrl) !== profileIdentity(source.profileUrl)) {
      this.assertSourceOwner(source.performerId, values.profileUrl);
    }
    this.sqlite.prepare("UPDATE sources SET plugin_id=?,label=?,profile_url=?,domain=?,enabled=?,auto_download=?,scraper_plugin_id=?,scrape_enabled=?,sync_interval_seconds=?,sync_interval_minutes=?,updated_at=? WHERE id=?")
      .run(values.pluginId ?? source.pluginId, values.label ?? source.label, values.profileUrl ?? source.profileUrl, values.domain ?? source.domain,
        (values.enabled ?? source.enabled) ? 1 : 0, (values.autoDownload ?? source.autoDownload) ? 1 : 0,
        values.scraperPluginId === undefined ? source.scraperPluginId ?? null : values.scraperPluginId,
        (values.scrapeEnabled ?? source.scrapeEnabled) ? 1 : 0, values.syncIntervalSeconds ?? source.syncIntervalSeconds,
        Math.max(1, Math.round((values.syncIntervalSeconds ?? source.syncIntervalSeconds) / 60)), now(), sourceId);
    if (values.profileUrl !== undefined) this.sqlite.prepare("UPDATE sources SET profile_key=? WHERE id=?").run(profileIdentity(values.profileUrl) ?? null, sourceId);
    return this.getSource(sourceId);
  }

  deleteSource(sourceId: string): boolean {
    return this.sqlite.prepare("DELETE FROM sources WHERE id=?").run(sourceId).changes > 0;
  }

  resetSourceSchedule(sourceId: string): Source | undefined {
    this.sqlite.prepare("UPDATE sources SET next_sync_at=NULL,last_error=NULL,updated_at=? WHERE id=?").run(now(), sourceId);
    return this.getSource(sourceId);
  }

  /**
   * Push a source's next scan out without pretending a scan happened.
   *
   * Used when a live room is already being captured: the scan has nothing to learn, but the
   * source is still "due", so without this it would be re-evaluated on every tick of the
   * scheduler's five-second loop. `last_synced_at` is deliberately left alone -- nothing was read.
   */
  postponeSource(sourceId: string, intervalSeconds: number): void {
    const next = new Date(Date.now() + Math.max(1, intervalSeconds) * 1000).toISOString();
    this.sqlite.prepare("UPDATE sources SET next_sync_at=?,updated_at=? WHERE id=?").run(next, now(), sourceId);
  }

  markSourceSynced(sourceId: string, intervalSeconds: number, error?: string) {
    const stamp = now(); const next = new Date(Date.now() + intervalSeconds * 1000).toISOString();
    this.sqlite.prepare("UPDATE sources SET last_synced_at=?,next_sync_at=?,last_error=?,updated_at=? WHERE id=?").run(stamp, next, error ?? null, stamp, sourceId);
  }

  dueSources(): Source[] {
    return (this.sqlite.prepare("SELECT * FROM sources WHERE enabled=1 AND scrape_enabled=1 AND scraper_plugin_id IS NOT NULL AND (next_sync_at IS NULL OR next_sync_at<=?) ORDER BY COALESCE(next_sync_at,'') LIMIT 100").all(now()) as any[]).map(this.mapSource);
  }

  private mapSource(row: any): Source {
    return { id: row.id, performerId: row.performer_id, pluginId: row.plugin_id, externalId: row.external_id,
      label: row.label, profileUrl: row.profile_url, domain: row.domain, enabled: !!row.enabled, autoDownload: !!row.auto_download,
      scraperPluginId: row.scraper_plugin_id ?? undefined, scrapeEnabled: !!row.scrape_enabled,
      syncIntervalSeconds: row.sync_interval_seconds ?? row.sync_interval_minutes * 60, lastSyncedAt: row.last_synced_at ?? undefined, nextSyncAt: row.next_sync_at ?? undefined, lastError: row.last_error ?? undefined };
  }

  /** Explicitly reconsider rediscovered missing media; ordinary scans keep deletion history. */
  hardRefreshItems(source: Source, candidates: MediaCandidate[], hasStoredFile: (item: DownloadItem) => boolean, onStoredDateChange?: (itemId: string, publishedAt: string) => void) {
    let recovered = 0;
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      for (const candidate of candidates) {
        const item = this.getItemBySourceExternalId(source.id, candidate.externalId);
        if (!item || !["completed", "deleted", "failed", "cancelled", "duplicate", "superseded"].includes(item.status) || hasStoredFile(item)) continue;
        const original = item.duplicateOf ? this.getItem(item.duplicateOf) : undefined;
        if (original && hasStoredFile(original)) continue;
        this.sqlite.prepare(`UPDATE items SET status=?,progress=0,downloaded_bytes=0,error=NULL,checksum_sha256=NULL,visual_hash=NULL,storage_path=NULL,duplicate_of=NULL,duplicate_reason=NULL,
          download_started_at=NULL,download_finished_at=NULL,metadata_json=?,page_url=?,filename=?,title=?,updated_at=? WHERE id=?`)
          .run(source.autoDownload || this.getSettings().autoQueueDiscovered ? "queued" : "available", JSON.stringify(candidate.metadata ?? {}), candidate.pageUrl ?? null,
            candidate.filename ?? null, candidate.title ?? null, now(), item.id);
        this.sqlite.prepare("DELETE FROM video_fingerprints WHERE item_id=?").run(item.id);
        recovered++;
      }
      const result = this.ingestItems(source, candidates, onStoredDateChange, true);
      this.sqlite.exec("COMMIT");
      return { ...result, recovered };
    } catch (error) { this.sqlite.exec("ROLLBACK"); throw error; }
  }

  // Source scans own live sessions: plugins do not open the application's database.
  liveScanCandidates(source: Source, candidates: MediaCandidate[], nowMs = Date.now()): MediaCandidate[] {
    if (!candidates.length) {
      this.sqlite.prepare("UPDATE live_recording_state SET offline=1,suppressed=0,retries=0 WHERE source_id=?").run(source.id);
      return candidates;
    }
    return candidates.flatMap((candidate) => {
      if (candidate.metadata?.live !== true) return [candidate];
      const room = candidate.pageUrl ?? source.profileUrl;
      this.sqlite.prepare("INSERT OR IGNORE INTO live_recording_state(source_id,room_url) VALUES(?,?)").run(source.id, room);
      const state = this.sqlite.prepare("SELECT * FROM live_recording_state WHERE source_id=? AND room_url=?").get(source.id, room) as any;
      const previous = this.sqlite.prepare(`SELECT * FROM items WHERE source_id=? AND json_extract(metadata_json,'$.live')=1
        AND COALESCE(page_url,?)=? ORDER BY CASE WHEN status IN ('available','queued','downloading','paused','stopping','cancelling') THEN 0 ELSE 1 END,
        created_at DESC,rowid DESC LIMIT 1`).get(source.id, source.profileUrl, room) as any;
      if (previous && ["available", "queued", "downloading", "paused", "stopping", "cancelling"].includes(previous.status)) return [];
      if (state.suppressed || (previous && ["cancelled", "deleted"].includes(previous.status) && !state.offline)) return [];
      if (!previous) {
        this.sqlite.prepare("UPDATE live_recording_state SET offline=0 WHERE source_id=? AND room_url=?").run(source.id, room);
        return [candidate];
      }
      const ended = Date.parse(previous.download_finished_at ?? previous.updated_at);
      const started = Date.parse(previous.download_started_at ?? "");
      const short = previous.status === "failed" || !Number.isFinite(started) || ended - started < 300_000;
      const delay = Math.min(900_000, 45_000 * 2 ** Math.min(state.retries, 5));
      if (!state.offline && short && (!Number.isFinite(ended) || nowMs - ended < delay)) return [];
      const retries = short && !state.offline ? state.retries + 1 : 0;
      this.sqlite.prepare("UPDATE live_recording_state SET offline=0,retries=? WHERE source_id=? AND room_url=?").run(retries, source.id, room);
      const session = id("live");
      const filename = path.parse(candidate.filename ?? "live.mp4");
      return [{ ...candidate, externalId: `${candidate.externalId}#${session}`, identityKey: undefined,
        filename: `${filename.name}-${session}${filename.ext}`, metadata: { ...candidate.metadata, session } }];
    });
  }

  suppressLiveRecording(itemId: string) {
    const item = this.getItem(itemId);
    if (item?.metadata.live !== true) return;
    const room = item.pageUrl ?? this.getSource(item.sourceId)?.profileUrl;
    if (!room) return;
    this.sqlite.prepare(`INSERT INTO live_recording_state(source_id,room_url,suppressed) VALUES(?,?,1)
      ON CONFLICT(source_id,room_url) DO UPDATE SET suppressed=1,offline=0`).run(item.sourceId, room);
  }

  ingestItems(source: Source, candidates: MediaCandidate[], onStoredDateChange?: (itemId: string, publishedAt: string) => void, ignoreDeletedHistory = false): { added: number; upgraded: number; skipped: number } {
    let added = 0, upgraded = 0, skipped = 0; const autoGlobal = !!this.getSettings().autoQueueDiscovered;
    for (const candidate of candidates) {
      let canonicalDate = candidate.metadata?.live === true ? now() : validMediaDate(candidate.publishedAt);
      const existing = this.sqlite.prepare("SELECT id,published_at,status,storage_path,created_at,download_started_at FROM items WHERE source_id=? AND external_id=?").get(source.id, candidate.externalId) as any;
      if (existing) {
        canonicalDate = candidate.metadata?.live === true
          ? firstMediaDate(existing.download_started_at, existing.created_at)
          : oldestMediaDate(existing.published_at, canonicalDate);
        if (canonicalDate && canonicalDate !== existing.published_at) {
          this.sqlite.prepare("UPDATE items SET published_at=?,updated_at=? WHERE id=?").run(canonicalDate, now(), existing.id);
          if (existing.status === "completed" && existing.storage_path) onStoredDateChange?.(existing.id, canonicalDate);
        }
        skipped++; continue;
      }
      if (candidate.identityKey) {
        const deleted = this.sqlite.prepare("SELECT id FROM items WHERE performer_id=? AND identity_key=? AND status='deleted' LIMIT 1").get(source.performerId, candidate.identityKey);
        if (deleted && !ignoreDeletedHistory) { skipped++; continue; }
        const best = this.sqlite.prepare("SELECT id,quality_score,status,published_at,storage_path FROM items WHERE performer_id=? AND identity_key=? AND status NOT IN ('failed','superseded') AND (?=0 OR status NOT IN ('deleted','cancelled','duplicate')) ORDER BY quality_score DESC LIMIT 1").get(source.performerId, candidate.identityKey, ignoreDeletedHistory ? 1 : 0) as any;
        canonicalDate = oldestMediaDate(best?.published_at, canonicalDate);
        if (best && Number(best.quality_score) >= (candidate.qualityScore ?? 0)) {
          if (canonicalDate && canonicalDate !== best.published_at) {
            this.sqlite.prepare("UPDATE items SET published_at=?,updated_at=? WHERE id=?").run(canonicalDate, now(), best.id);
            if (best.status === "completed" && best.storage_path) onStoredDateChange?.(best.id, canonicalDate);
          }
          skipped++; continue;
        }
        if (best) {
          if (!["completed", "downloading"].includes(best.status)) this.sqlite.prepare("UPDATE items SET status='superseded',updated_at=? WHERE id=?").run(now(), best.id);
          upgraded++;
        }
      }
      const stamp = now();
      const liveMetadata = (candidate.metadata as Record<string, unknown> | undefined)?.live === true;
      this.sqlite.prepare(`INSERT INTO items(id,performer_id,source_id,plugin_id,external_id,identity_key,title,page_url,media_type,filename,quality_score,expected_bytes,published_at,metadata_json,is_live,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id("item"), source.performerId, source.id, source.scraperPluginId ?? source.pluginId, candidate.externalId, candidate.identityKey ?? null,
          candidate.title ?? null, candidate.pageUrl ?? null, candidate.mediaType, candidate.filename ?? null, candidate.qualityScore ?? 0,
          candidate.expectedBytes ?? null, canonicalDate ?? null, JSON.stringify(candidate.metadata ?? {}), liveMetadata ? 1 : 0,
          // A live stream is not a stored file. The global "queue discovered media" switch must
          // not turn a broadcast into a recording on its own, so live candidates only queue when
          // this very source opted in (the recorder sets its own item to queued explicitly).
          (source.autoDownload || (autoGlobal && !liveMetadata)) ? "queued" : "available", stamp, stamp);
      added++;
    }
    return { added, upgraded, skipped };
  }

  listItems(limit = 100): DownloadItem[] {
    return (this.sqlite.prepare("SELECT * FROM items ORDER BY updated_at DESC LIMIT ?").all(limit) as any[]).map(this.mapItem);
  }

  listItemsByPerformer(performerId: string): DownloadItem[] {
    return (this.sqlite.prepare("SELECT * FROM items WHERE performer_id=?").all(performerId) as any[]).map(this.mapItem);
  }

  listItemsBySource(sourceId: string): DownloadItem[] {
    return (this.sqlite.prepare("SELECT * FROM items WHERE source_id=?").all(sourceId) as any[]).map(this.mapItem);
  }

  /**
   * Every live capture in the given statuses, oldest capture first. The session splicer needs the
   * whole set at once -- which captures belong to one broadcast, and whether any of them is still
   * on the air -- so `listItems(limit)` is not good enough: it orders by updated_at and would drop
   * a quiet room's rows behind unrelated recent traffic.
   */
  listLiveItems(statuses: string[], limit = 2000): DownloadItem[] {
    if (!statuses.length) return [];
    return (this.sqlite.prepare(`SELECT * FROM items WHERE is_live=1 AND status IN (${statuses.map(() => "?").join(",")})
      ORDER BY COALESCE(download_started_at,published_at,created_at) ASC LIMIT ?`).all(...statuses, limit) as any[]).map(this.mapItem);
  }

  // The sidebar facet counts below do not depend on the requested page or filter, yet they were
  // recomputed with two full table scans on every single request -- and /api/items is polled every
  // 1.5s by every open tab. A two-second snapshot is short enough that no UI can notice, and short
  // enough that no invalidation hook is needed, which matters: item rows are mutated from the
  // queue, retention, merge and cleanup paths, and one missed hook would leave a counter wrong
  // until the process restarted.
  private facetCache?: { statusCounts: Record<string, number>; mediaTypes: string[] };
  private facetCachedAt = 0;

  private facets(): { statusCounts: Record<string, number>; mediaTypes: string[] } {
    if (!this.facetCache || Date.now() - this.facetCachedAt >= 2000) {
      this.facetCache = {
        statusCounts: Object.fromEntries((this.sqlite.prepare("SELECT status,count(*) count FROM items GROUP BY status").all() as Array<{ status: string; count: number }>)
          .map((row) => [row.status, Number(row.count)])),
        mediaTypes: (this.sqlite.prepare("SELECT DISTINCT media_type value FROM items ORDER BY media_type").all() as Array<{ value: string }>).map((row) => row.value),
      };
      this.facetCachedAt = Date.now();
    }
    // Shallow copies: the caller gets the numbers, never the snapshot itself.
    return { statusCounts: { ...this.facetCache.statusCounts }, mediaTypes: [...this.facetCache.mediaTypes] };
  }

  listItemsPage(options: ItemPageOptions = {}): ItemPage {
    const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize ?? 50)));
    const requestedPage = Math.max(1, Math.floor(options.page ?? 1));
    const clauses: string[] = [];
    const parameters: Array<string | number> = [];
    const categoryStatuses: Record<ItemCategory, string[]> = {
      active: ["queued", "downloading", "paused", "stopping", "cancelling"], ready: ["available"], downloaded: ["completed"],
      errors: ["failed"], other: ["cancelled", "duplicate", "superseded", "deleted"],
    };
    if (options.category) {
      const statuses = categoryStatuses[options.category];
      clauses.push(`i.status IN (${statuses.map(() => "?").join(",")})`);
      parameters.push(...statuses);
    }
    if (options.status) { clauses.push("i.status=?"); parameters.push(options.status); }
    if (options.mediaType) { clauses.push("i.media_type=?"); parameters.push(options.mediaType); }
    if (options.sourceId) { clauses.push("i.source_id=?"); parameters.push(options.sourceId); }
    if (options.sourceDomain) { clauses.push("lower(s.domain)=?"); parameters.push(options.sourceDomain.trim().toLowerCase()); }
    if (options.performerId) { clauses.push("i.performer_id=?"); parameters.push(options.performerId); }
    const search = options.search?.trim().toLowerCase();
    if (search) {
      clauses.push("(lower(i.id) LIKE ? OR lower(COALESCE(i.title,'')) LIKE ? OR lower(i.external_id) LIKE ? OR lower(p.name) LIKE ? OR lower(s.label) LIKE ? OR lower(s.domain) LIKE ?)");
      parameters.push(...Array(6).fill(`%${search}%`));
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const joins = "FROM items i JOIN performers p ON p.id=i.performer_id JOIN sources s ON s.id=i.source_id";
    const total = Number((this.sqlite.prepare(`SELECT count(*) value ${joins} ${where}`).get(...parameters) as { value: number }).value);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(requestedPage, totalPages);
    const rows = this.sqlite.prepare(`SELECT i.* ${joins} ${where}
      ORDER BY CASE i.status WHEN 'downloading' THEN 0 WHEN 'queued' THEN 1 WHEN 'available' THEN 2 WHEN 'failed' THEN 3 WHEN 'completed' THEN 4 ELSE 5 END,
      i.updated_at DESC LIMIT ? OFFSET ?`).all(...parameters, pageSize, (page - 1) * pageSize) as any[];
    const { statusCounts, mediaTypes } = this.facets();
    return { items: rows.map(this.mapItem), page, pageSize, total, totalPages, statusCounts, mediaTypes };
  }

  getItem(itemId: string): DownloadItem | undefined {
    const row = this.sqlite.prepare("SELECT * FROM items WHERE id=?").get(itemId) as any;
    return row ? this.mapItem(row) : undefined;
  }

  getItemBySourceExternalId(sourceId: string, externalId: string): DownloadItem | undefined {
    const row = this.sqlite.prepare("SELECT * FROM items WHERE source_id=? AND external_id=?").get(sourceId, externalId) as any;
    return row ? this.mapItem(row) : undefined;
  }

  markStoredItemDeleted(relativePath: string): DownloadItem | undefined {
    const normalized = relativePath.replaceAll("\\", "/").replace(/^\.\//, "");
    const row = this.sqlite.prepare("SELECT id FROM items WHERE replace(storage_path,'\\','/')=? AND status='completed' ORDER BY updated_at DESC LIMIT 1").get(normalized) as { id: string } | undefined;
    if (!row) return undefined;
    this.suppressLiveRecording(row.id);
    this.sqlite.prepare("UPDATE items SET status='deleted',progress=1,error=NULL,updated_at=? WHERE id=?").run(now(), row.id);
    return this.getItem(row.id);
  }

  // `live` picks the pool: true = live recordings, false = ordinary downloads,
  // undefined = whatever is oldest. `is_live` is a maintained mirror of metadata.live whose
  // composite index (items_queue_pool_idx) lets this run as a search instead of a table scan.
  nextQueued(live?: boolean): DownloadItem | undefined {
    const pool = live === undefined ? "" : live ? " AND is_live=1" : " AND is_live=0";
    // Highest performer priority first, then oldest.
    const row = this.sqlite.prepare(`SELECT i.* FROM items i LEFT JOIN performers p ON p.id=i.performer_id WHERE i.status='queued' AND (i.next_retry_at IS NULL OR i.next_retry_at<=?)${pool} ORDER BY COALESCE(p.priority,0) DESC, i.created_at LIMIT 1`).get(now()) as any;
    return row ? this.mapItem(row) : undefined;
  }

  /**
   * Record that the capture process for a live item has ended, while the item is still being
   * packaged (concat, TS remux, re-encode).
   *
   * `status` deliberately stays `downloading` for that whole stretch -- it is the status the
   * queue and the Activity page understand -- so the room needs this separate marker to know
   * it is free to broadcast into a new recording. Without it a room that went live again was
   * refused for as long as the previous capture took to convert, which on a 1-core box is
   * minutes per part and can be quarter of an hour for a long session.
   */
  markCaptureEnded(itemId: string): void {
    const stamp = now();
    this.sqlite.prepare("UPDATE items SET capture_ended_at=COALESCE(capture_ended_at,?),updated_at=? WHERE id=?").run(stamp, stamp, itemId);
  }

  /**
   * The live capture already in flight for a source, if any.
   *
   * One broadcast can be reached from two entry points -- the recorder, and a scraper that lists
   * the live stream as media -- and two ffmpeg captures of one room fight over the same viewer
   * session, the same CPU and the same disk budget until both die. `capture_ended_at IS NULL` is
   * part of the test, not an afterthought: a live item stays `downloading` while it is packaged
   * (concat, remux, faststart), and during that stretch it no longer occupies the broadcast.
   *
   * Every caller that would open a capture consults this first: `live-cams.record()` returns the
   * capture already running instead of creating a second, the download queue closes the newcomer
   * as `duplicate`, and a plugin scan defers while its room is being captured.
   */
  activeLiveItemForSource(sourceId: string, exceptItemId?: string): DownloadItem | undefined {
    const row = this.sqlite.prepare(`SELECT * FROM items WHERE source_id=? AND id<>? AND is_live=1
      AND status IN ('queued','downloading','paused','stopping','cancelling') AND capture_ended_at IS NULL ORDER BY created_at LIMIT 1`)
      .get(sourceId, exceptItemId ?? "") as any;
    return row ? this.mapItem(row) : undefined;
  }

  requeueInterruptedDownloads() {
    const stamp = now();
    const queued = this.sqlite.prepare("UPDATE items SET status='queued',progress=0,downloaded_bytes=0,error=NULL,attempts=0,next_retry_at=NULL,download_started_at=NULL,download_finished_at=NULL,capture_ended_at=NULL,updated_at=? WHERE status='downloading'").run(stamp);
    const cancelled = this.sqlite.prepare("UPDATE items SET status='cancelled',error=NULL,download_finished_at=?,updated_at=? WHERE status IN ('stopping','cancelling')").run(stamp, stamp);
    return Number(queued.changes) + Number(cancelled.changes);
  }

  retryFailedItems() {
    const result = this.sqlite.prepare("UPDATE items SET status='queued',progress=0,downloaded_bytes=0,error=NULL,attempts=0,next_retry_at=NULL,download_started_at=NULL,download_finished_at=NULL,capture_ended_at=NULL,updated_at=? WHERE status='failed'").run(now());
    return Number(result.changes);
  }

  scheduleRetry(itemId: string, error: string, attempts: number, nextRetryAt: string) {
    // A9: downloaded_bytes is deliberately kept -- the staging partial file survives the
    // retry, and the downloader re-derives the true value from the file on disk anyway.
    this.sqlite.prepare("UPDATE items SET status='queued',progress=0,error=?,attempts=?,next_retry_at=?,download_started_at=NULL,download_finished_at=NULL,capture_ended_at=NULL,updated_at=? WHERE id=?")
      .run(error, attempts, nextRetryAt, now(), itemId);
  }

  setItemStatus(itemId: string, status: string, values: { progress?: number; downloadedBytes?: number; error?: string | null; checksum?: string; storagePath?: string; duplicateOf?: string; finishedAt?: string | null } = {}) {
    const stamp = now();
    // `finishedAt` keeps a capture's real end time when a later step (filing a rescued recording
    // into the library) changes its status without the recording having continued. Writing the
    // bookkeeping moment instead would tell the live-session splicer the room kept broadcasting
    // through the gap, folding separate appearances into one file.
    const finishedAt = values.finishedAt ?? stamp;
    this.sqlite.prepare(`UPDATE items SET status=?,progress=COALESCE(?,progress),downloaded_bytes=CASE WHEN ?='queued' THEN 0 ELSE COALESCE(?,downloaded_bytes) END,error=?,checksum_sha256=COALESCE(?,checksum_sha256),storage_path=COALESCE(?,storage_path),duplicate_of=CASE WHEN ?='queued' THEN NULL ELSE COALESCE(?,duplicate_of) END,
      duplicate_reason=CASE WHEN ?='duplicate' THEN duplicate_reason ELSE NULL END,
      published_at=CASE WHEN ?='downloading' AND json_extract(metadata_json,'$.live')=1 THEN COALESCE(download_started_at,?) ELSE published_at END,
      attempts=CASE WHEN ? IN ('completed','duplicate') THEN 0 ELSE attempts END,next_retry_at=CASE WHEN ? IN ('completed','duplicate') THEN NULL ELSE next_retry_at END,
      download_started_at=CASE WHEN ?='queued' THEN NULL WHEN ?='downloading' AND download_started_at IS NULL THEN ? ELSE download_started_at END,
      download_finished_at=CASE WHEN ? IN ('queued','downloading','paused','stopping','cancelling') THEN NULL WHEN ? IN ('completed','duplicate','failed','cancelled','deleted') THEN ? ELSE download_finished_at END,
      capture_ended_at=CASE WHEN ?='queued' THEN NULL ELSE capture_ended_at END,
      updated_at=? WHERE id=?`)
      .run(status, values.progress ?? null, status, values.downloadedBytes ?? null, values.error ?? null, values.checksum ?? null, values.storagePath ?? null, status, values.duplicateOf ?? null, status, status, stamp, status, status, status, status, stamp, status, status, finishedAt, status, stamp, itemId);
    return this.getItem(itemId);
  }

  setItemMetadata(itemId: string, patch: Record<string, unknown>) {
    const item = this.getItem(itemId);
    if (!item) return undefined;
    const next = { ...item.metadata, ...patch };
    // Keep the indexable is_live mirror in lockstep with metadata_json; it is what the queue
    // queries read, so a patch that flips `live` must move the row between pools.
    this.sqlite.prepare("UPDATE items SET metadata_json=?,is_live=?,updated_at=? WHERE id=?")
      .run(JSON.stringify(next), (next as Record<string, unknown>).live === true ? 1 : 0, now(), itemId);
    return this.getItem(itemId);
  }

  findByChecksum(checksum: string, exceptId: string, performerId: string): DownloadItem | undefined {
    const row = this.sqlite.prepare("SELECT * FROM items WHERE checksum_sha256=? AND id<>? AND performer_id=? AND status='completed' ORDER BY quality_score DESC LIMIT 1").get(checksum, exceptId, performerId) as any;
    return row ? this.mapItem(row) : undefined;
  }

  findByIdentity(identityKey: string, exceptId: string, performerId: string): DownloadItem | undefined {
    const row = this.sqlite.prepare("SELECT * FROM items WHERE identity_key=? AND id<>? AND performer_id=? AND status='completed' ORDER BY quality_score DESC LIMIT 1").get(identityKey, exceptId, performerId) as any;
    return row ? this.mapItem(row) : undefined;
  }

  completedVideos(performerId: string, exceptId: string): DownloadItem[] {
    return (this.sqlite.prepare("SELECT * FROM items WHERE performer_id=? AND id<>? AND media_type='video' AND status='completed' AND storage_path IS NOT NULL ORDER BY created_at DESC")
      .all(performerId, exceptId) as any[]).map(this.mapItem);
  }

  getVideoFingerprint(itemId: string, fileStamp: string): VideoFingerprint | null | undefined {
    const row = this.sqlite.prepare("SELECT fingerprint_json FROM video_fingerprints WHERE item_id=? AND file_stamp=?")
      .get(itemId, fileStamp) as { fingerprint_json: string | null } | undefined;
    if (!row) return undefined;
    if (!row.fingerprint_json) return null;
    const value = asJson<VideoFingerprint | null>(row.fingerprint_json, null);
    return value?.version === 1 && Number.isFinite(value.duration) && Array.isArray(value.hashes)
      && value.hashes.every((hash) => typeof hash === "string" && (hash === "" || /^[a-f0-9]{32}$/.test(hash))) ? value : undefined;
  }

  setVideoFingerprint(itemId: string, fileStamp: string, fingerprint: VideoFingerprint | undefined) {
    this.sqlite.prepare(`INSERT INTO video_fingerprints(item_id,file_stamp,fingerprint_json) VALUES(?,?,?)
      ON CONFLICT(item_id) DO UPDATE SET file_stamp=excluded.file_stamp,fingerprint_json=excluded.fingerprint_json`)
      .run(itemId, fileStamp, fingerprint ? JSON.stringify(fingerprint) : null);
  }

  markVideoExcerpt(itemId: string, originalId: string, checksum: string) {
    this.setItemStatus(itemId, "duplicate", { progress: 1, checksum, duplicateOf: originalId });
    this.sqlite.prepare("UPDATE items SET duplicate_reason='contained-excerpt',storage_path=NULL WHERE id=?").run(itemId);
  }

  findVisualDuplicate(visualHash: string, exceptId: string, performerId: string, mediaType: string, maximumDistance = 5): DownloadItem | undefined {
    const candidates = (this.sqlite.prepare("SELECT * FROM items WHERE performer_id=? AND media_type=? AND visual_hash IS NOT NULL AND id<>? AND status='completed' ORDER BY updated_at DESC LIMIT 200").all(performerId, mediaType, exceptId) as any[])
      .map((row) => ({ row, distance: hammingDistance(visualHash, String(row.visual_hash)) }))
      .filter((candidate) => candidate.distance <= maximumDistance)
      .sort((left, right) => left.distance - right.distance || Number(right.row.quality_score) - Number(left.row.quality_score));
    return candidates[0] ? this.mapItem(candidates[0].row) : undefined;
  }

  setDownloadFingerprint(itemId: string, visualHash: string | undefined, qualityScore: number) {
    this.sqlite.prepare("UPDATE items SET visual_hash=COALESCE(?,visual_hash),quality_score=MAX(quality_score,?),updated_at=? WHERE id=?")
      .run(visualHash ?? null, qualityScore, now(), itemId);
    return this.getItem(itemId);
  }

  setCanonicalMediaDate(itemId: string, publishedAt?: string) {
    const item = this.getItem(itemId);
    const canonical = item?.metadata.live === true
      ? firstMediaDate(item.downloadStartedAt, item.createdAt)
      : oldestMediaDate(item?.publishedAt, publishedAt);
    if (canonical) this.sqlite.prepare("UPDATE items SET published_at=?,updated_at=? WHERE id=?").run(canonical, now(), itemId);
    return canonical;
  }

  supersedeDownload(itemId: string, betterItemId: string) {
    this.sqlite.prepare("UPDATE items SET status='superseded',duplicate_of=?,storage_path=NULL,updated_at=? WHERE id=?").run(betterItemId, now(), itemId);
  }

  /**
   * The session splicer folded the captures around this item into its file. Two recorded facts go
   * stale at once and both would be read as truth later:
   *  - the checksum and visual hash describe the bytes finalize hashed, which are no longer the
   *    bytes at this item's storage path, so a later download could match a fingerprint that
   *    belongs to a different file;
   *  - the recording really ended with the LAST segment of the broadcast, not with this one, and
   *    that timestamp is what the splicer uses to decide whether the room went quiet.
   */
  markSessionCollapsed(itemId: string, values: { finishedAt?: string; segmentIds: string[] }) {
    const item = this.getItem(itemId);
    if (!item) return undefined;
    const metadata = { ...item.metadata, sessionSegments: values.segmentIds };
    this.sqlite.prepare(`UPDATE items SET checksum_sha256=NULL,visual_hash=NULL,
      download_finished_at=COALESCE(?,download_finished_at),metadata_json=?,updated_at=? WHERE id=?`)
      .run(values.finishedAt ?? null, JSON.stringify(metadata), now(), itemId);
    return this.getItem(itemId);
  }

  deleteItem(itemId: string) {
    this.suppressLiveRecording(itemId);
    return Number(this.sqlite.prepare("DELETE FROM items WHERE id=?").run(itemId).changes) > 0;
  }

  /**
   * Register a library row for footage rescued into `.recording-recovery` whose original item row is
   * gone. Deleting a queue entry removes its row outright, so a rescue folder can outlive its owner:
   * `getItem` then answers undefined, and the Recovery page's archive action had nothing to file the
   * bytes under and answered 404 for every click. The row is inserted as `completed` so the queue can
   * never mistake salvaged footage for something still to be downloaded.
   */
  adoptRecoveredItem(values: { performerId: string; sourceId: string; pluginId: string; externalId: string;
    title?: string; filename?: string; mediaType: string; publishedAt?: string; metadata?: Record<string, unknown> }): DownloadItem {
    const itemId = id("item"); const stamp = now();
    this.sqlite.prepare(`INSERT INTO items(id,performer_id,source_id,plugin_id,external_id,identity_key,title,page_url,media_type,filename,quality_score,expected_bytes,published_at,metadata_json,is_live,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(itemId, values.performerId, values.sourceId, values.pluginId, values.externalId, null,
        values.title ?? null, null, values.mediaType, values.filename ?? null, 0, null,
        values.publishedAt ?? null, JSON.stringify(values.metadata ?? {}), 0, "completed", stamp, stamp);
    return this.getItem(itemId)!;
  }

  stats() {
    const scalar = (sql: string) => Number((this.sqlite.prepare(sql).get() as any).value);
    return { performers: scalar("SELECT count(*) value FROM performers"), sources: scalar("SELECT count(*) value FROM sources"),
      available: scalar("SELECT count(*) value FROM items WHERE status='available'"), queued: scalar("SELECT count(*) value FROM items WHERE status IN ('queued','downloading','paused','stopping','cancelling')"),
      completed: scalar("SELECT count(*) value FROM items WHERE status='completed'"), bytes: scalar("SELECT COALESCE(sum(expected_bytes),0) value FROM items WHERE status='completed'") };
  }

  private mapItem(row: any): DownloadItem {
    return { id: row.id, performerId: row.performer_id, sourceId: row.source_id, pluginId: row.plugin_id, externalId: row.original_external_id ?? row.external_id,
      identityKey: row.identity_key ?? undefined, title: row.title ?? undefined, pageUrl: row.page_url ?? undefined, mediaType: row.media_type,
      filename: row.filename ?? undefined, qualityScore: row.quality_score, expectedBytes: row.expected_bytes ?? undefined, publishedAt: row.published_at ?? undefined,
      metadata: asJson(row.metadata_json, {}), status: row.status, progress: row.progress, downloadedBytes: Number(row.downloaded_bytes ?? 0), checksumSha256: row.checksum_sha256 ?? undefined, visualHash: row.visual_hash ?? undefined,
      storagePath: row.storage_path ?? undefined, error: row.error ?? undefined,
      duplicateOf: row.duplicate_of ?? undefined, duplicateReason: row.duplicate_reason ?? undefined,
      attempts: Number(row.attempts ?? 0), nextRetryAt: row.next_retry_at ?? undefined,
      downloadStartedAt: row.download_started_at ?? undefined, downloadFinishedAt: row.download_finished_at ?? undefined,
      captureEndedAt: row.capture_ended_at ?? undefined,
      createdAt: row.created_at, updatedAt: row.updated_at };
  }

  private mapLiveCamFavorite(row: any): LiveCamFavorite {
    return {
      providerId: row.provider_id, camId: row.cam_id, username: row.username, title: row.title ?? undefined,
      pageUrl: row.page_url, thumbnailUrl: row.thumbnail_url ?? undefined, autoRecord: !!row.auto_record,
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }
}

function hammingDistance(left: string, right: string): number {
  if (left.length !== right.length) return Number.POSITIVE_INFINITY;
  let distance = 0;
  for (let index = 0; index < left.length; index += 1) {
    let value = Number.parseInt(left[index], 16) ^ Number.parseInt(right[index], 16);
    while (value) { distance += value & 1; value >>>= 1; }
  }
  return distance;
}
