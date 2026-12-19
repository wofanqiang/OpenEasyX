import { concurrentDownloads } from "./download-limits.js";
import { validMediaDate } from "../packages/media-date.js";
import { shortfallReason, type ShortfallFacts } from "../packages/capture-shortfall.js";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { spawn, type ChildProcess } from "node:child_process";
import type { Database, DownloadItem } from "./database.js";
import type { PluginManager } from "./plugin-manager.js";
import type { LogWriter } from "./log-store.js";
import { filenameFromUrl, safeSegment } from "./utils.js";
import { downloadOutputPath, recordingEncodingArgs } from "./output-settings.js";
import { outputSettings, presetForHeight, segmentLimits } from "../packages/output-settings.js";
import { SINGLE_INPUT_MARKER, captureInputPreference, chooseDirectCaptureInput, liveCamFor, livePageUrl, liveRecordingRequest } from "../packages/live-capture.js";
import { avSyncPlan, readAvSyncSidecar, startAvSyncMeasurement, type AvSyncWatcher } from "../packages/av-sync-measure.js";
import type { LiveStream, MediaCandidate } from "../packages/plugin-sdk/index.js";
import type { LogLevel } from "./log-store.js";
import { isOfflineConfirmedError } from "./offline-error.js";
import { reapOrphans, reapModeFromEnv } from "./process-reap.js";
import { PostProcessGate } from "./postprocess-gate.js";
import { CaptureStartGate } from "./capture-gate.js";
import type { HlsProxy } from "./hls-proxy.js";
import { canMatchVideoExcerpt, fingerprintVideo, verifyVideoContainment, videoFileStamp, type VideoFingerprint } from "./video-matching.js";
import type { TaskRegistry } from "./tasks.js";

type ActiveDownload = {
  child?: ChildProcess; closed?: Promise<void>; abort?: AbortController; paused: boolean; encoding?: boolean; action?: "stop" | "cancel" | "delete"; stalled?: boolean; live?: boolean; manualStop?: boolean; lastOutput?: string;
  /** Live recording of a performer with this priority; preempted when a higher one has to wait for a slot. */
  priority?: number; startedAt?: number; preempted?: boolean; matching?: boolean };

/** Item-level progress of a residual sweep, so the Activity page can show a real bar. */
export type RecoveryProgress = { total: number; done: number; detail?: string };
export type RecoveryReport = {
  scanned: number; rescued: number; deleted: number; skipped: number; failed: number; leftover: number; superseded: number; dryRun: boolean;
  items: Array<{ itemId: string; action: "rescued" | "deleted" | "skipped" | "failed" | "superseded" }>;
};

// Concurrency lives in two independent pools. Downloads keep their historical range so the
// setting keeps meaning what it always meant; recordings get their own, larger one because a
// broadcast is time sensitive and cannot be retried later.
const DEFAULT_MAX_DOWNLOADS = 2;
/**
 * How long a start counts as "replacing a preempted capture". Preemption stops a lower-priority
 * capture so a higher-priority one can take the slot; if the load gate refused that start the box
 * would end up with one capture fewer than it had, so the swap is exempt from the gate.
 */
const PREEMPT_RELEASE_MS = 30_000;
const MAX_DOWNLOADS = 8;
// Default lowered from 8: on the small (1-core / 1.6GB) boxes this app commonly runs on,
// eight simultaneous ffmpeg captures starve the very recordings they serve (measured: the
// captures fall to ~50% of real time, fall behind the LL-HLS edge, and the CDN starts
// evicting segments -> "recorded 30 minutes, got 3"). Four is the measured safe *default*.
//
// It is only a default: an explicit `maxConcurrentRecordings` is honoured literally, with no
// core-count ceiling. The ceiling used to be `max(4, cores * 2)`, which silently halved an
// explicit 6 to 4 on a 1-core box -- so the operator's setting and the running pool disagreed,
// and the surplus live rooms sat in `queued` while their broadcasts went unrecorded (a live
// stream cannot be backfilled). What made the old ceiling necessary is gone: the capture path
// no longer races a concurrent remux (postprocess-gate serialises it and yields under load),
// and six lanes with no remux alongside were measured fine on a 1-core box.
const DEFAULT_MAX_RECORDINGS = 4;
const MAX_RECORDINGS = 32;
// A live capture that has produced no bytes for this long is dead, not slow (see
// resolveLiveStallSeconds). Kept above the 15s ffmpeg read timeout in packages/live-capture.ts so
// a reconnect attempt is always given time to land before the capture is written off.
const LIVE_STALL_DEFAULT_SECONDS = 60;
// Live captures do NOT use the download retry ladder, in fact they get no retry at all. A
// broadcast cannot be backfilled, so the five-step schedule (~930s by default) only guarantees
// that the rest of the show is lost, and every attempt re-resolves the room upstream -- on a
// provider that rate-limits per IP, five attempts per dead room starve the checks for the rooms
// that really are live. A failed capture ends, frees its slot, and is handed straight back to
// the auto-recorder's watcher, which re-asks the provider and starts a fresh capture the moment
// the room is in a public show again. See `failureRetryPlan`.
// A stale staging directory that still holds media is worth rescuing (A10); anything else
// in .downloads is scaffolding (sidecars, empty dirs) and is simply removed.
const MEDIA_EXTENSIONS = new Set([".ts", ".mp4", ".mkv", ".webm", ".mov", ".m4v", ".mp3", ".m4a", ".jpg", ".jpeg", ".png", ".webp"]);
// The recovery area must not grow without bound (P3): cap it by entries and bytes and evict
// the oldest directories first when a move would exceed either.
const RECOVERY_MAX_ENTRIES = 50;
const RECOVERY_MAX_BYTES = 20 * 1024 ** 3;
// Performer/source rows rebuilt from a salvage sidecar are attributed to this plugin id. It is
// deliberately not a real downloader: `dueSources()` only sweeps sources that carry a
// `scraper_plugin_id`, so an owner reconstructed here is never handed back to a plugin.
const RECOVERED_PLUGIN_ID = "org.easyx.recovery";

/** Clamp a configured concurrency value into the range the pool can serve. */
export function concurrentLimit(value: unknown, fallback: number, max: number): number {
  const raw = Number(value);
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(1, Math.min(max, Math.trunc(raw)));
}

/**
 * The slots that may start right now, recordings first. Recordings lead because a live
 * broadcast cannot be re-downloaded later, while a backfill download can wait.
 */
export function slotPlan(
  counts: { recordings: number; downloads: number },
  limits: { recordings: number; downloads: number },
): Array<"recording" | "download"> {
  const plan: Array<"recording" | "download"> = [];
  for (let i = Math.max(0, limits.recordings - counts.recordings); i > 0; i--) plan.push("recording");
  for (let i = Math.max(0, limits.downloads - counts.downloads); i > 0; i--) plan.push("download");
  return plan;
}

/** How much a spawned command yields to the live captures it shares a machine with. */
export type CommandPriority = "idle" | "low";

/**
 * Two levels, because they answer different questions.
 *
 * `idle` is for post-processing: a remux only has to finish before the next slot opens, so it can
 * sit in the idle I/O class and at the bottom of the CPU queue. `low` is for backfill downloads:
 * they must still make progress on a busy box, so they stay best-effort at the lowest weight rather
 * than being starved outright by a live capture that runs for hours.
 *
 * On a machine without `nice`/`ionice` the caller skips the wrapper entirely.
 */
export const COMMAND_PRIORITY_WRAPPER: Record<CommandPriority, string[]> = {
  idle: ["-n", "19", "ionice", "-c", "3"],
  low: ["-n", "10", "ionice", "-c", "2", "-n", "7"],
};

/**
 * A live capture runs at the default priority: it is the thing everything else yields to. Anything
 * that is not live is backfill and yields -- which is the inversion this had before, where a
 * downloaded backfill competed with a broadcast on equal terms.
 */
export function downloadPriority(liveItem: boolean): CommandPriority | undefined {
  return liveItem ? undefined : "low";
}

/**
 * Whether the download stall timer should give up on the running item.
 *
 * Post-processing (TS remux, live re-encode) reports no progress by design: ffmpeg frame
 * counters are not relayed as download progress and the staging directory already holds the
 * capture, so `lastActivity` freezes for the whole step. Treating that as a stall SIGKILLs
 * ffmpeg halfway through the `+faststart` pass, which for a multi-GB capture takes minutes --
 * exactly how long recordings used to "fail" right after the capture had already finished.
 * Those steps run under `postProcessDeadlineMs` instead.
 */
/**
 * Whether a stalled capture has run out of its grace window, or may still recover on its own.
 *
 * A live capture runs inside a recorder wrapper that watches its own output and restarts ffmpeg when
 * it stops writing; the wrapper then re-resolves the stream and continues the recording *in the same
 * item*. Killing the process group at the first stall takes that path away -- measured on a live box,
 * 26 recordings in three days ended as short files, each one a CDN hiccup the wrapper could have
 * ridden out. So a live capture keeps a grace window on top of the stall bound, while everything
 * else (a VOD download, or a wrapper that stopped responding to its own watchdog) is killed at once.
 */
export function outOfStallGrace(live: boolean, stalledSince: number, now: number, timeoutMs: number): boolean {
  if (!live) return true;
  return now - stalledSince >= timeoutMs * 2;
}

export function stalledDownload(control: Pick<ActiveDownload, "encoding" | "action" | "paused">, lastActivity: number, now: number, timeoutMs: number): boolean {
  if (control.encoding) return false;
  if (control.action || control.paused) return false;
  return now - lastActivity > timeoutMs;
}

/**
 * Stall timeout that applies to a live capture, in seconds.
 *
 * Live and VOD failures are not symmetric. A stalled VOD download resumes from the byte offset it
 * stopped at, so waiting longer costs nothing but time. A stalled live capture loses the broadcast
 * for every second it waits, and the broadcast does not come back. The default therefore drops to
 * `LIVE_STALL_DEFAULT_SECONDS` (60s) whatever the download timeout is, while still honouring a
 * *smaller* configured value and an explicit `liveStallTimeoutSeconds` override. `0` keeps its
 * existing meaning (no stall detection) for operators who want it disabled outright.
 */
export function resolveLiveStallSeconds(liveValue: unknown, downloadSeconds: number): number {
  const explicit = Number(liveValue);
  if (Number.isFinite(explicit) && explicit >= 0) return Math.floor(explicit);
  if (downloadSeconds === 0) return 0;
  return Math.min(downloadSeconds, LIVE_STALL_DEFAULT_SECONDS);
}

/**
 * Whether a capture has to travel through the server's own HLS proxy instead of going straight to
 * the provider. Three reasons, each fatal to a direct ffmpeg:
 *
 *  - `playlistDecodeKey` — the playlist hides its segment addresses and the key to decrypt them is
 *    known. ffmpeg cannot unwrap either half.
 *  - `playlistRewrite` — the same hiding, without a key we can name. The address substitution still
 *    has to happen, and only the proxy performs it between the CDN and ffmpeg.
 *  - `requiresTlsFingerprint` — the CDN answers 403 to ffmpeg's OpenSSL stack for the very same URL
 *    while a Chrome fingerprint gets 200, so the proxy has to carry every byte.
 *
 * Providers that ask for none of this are untouched and keep the direct path.
 */
export function requiresLiveProxy(stream: LiveStream): boolean {
  return Boolean(stream.playlistDecodeKey || stream.playlistRewrite || stream.requiresTlsFingerprint);
}

/**
 * Whether a failed attempt gets another try, and after how long.
 *
 * Downloads keep the operator's configured ladder because waiting is free for them: a stalled
 * fetch resumes from the byte offset it stopped at, and the media is still on the server.
 *
 * A live capture is never retried here. The broadcast keeps running while a retry waits, so
 * every second of the backoff is content lost, and re-resolving the room spends the provider
 * budget the genuinely live rooms need. Retrying would also hold a recording slot for a room
 * that has just proved unrecordable. Restarting a capture is the watcher's job instead: once
 * this attempt ends, the next status pass records the room again if it is still in a public
 * show, which is both cheaper and driven by the provider's own answer rather than by a timer.
 */
export function failureRetryPlan(
  message: string,
  attempts: number,
  options: { live: boolean; maxAttempts: number; baseSeconds: number },
): { retry: boolean; delaySeconds: number } {
  if (options.live) return { retry: false, delaySeconds: 0 };
  if (retryDisposition(message, attempts) !== "retry") return { retry: false, delaySeconds: 0 };
  if (attempts >= options.maxAttempts) return { retry: false, delaySeconds: 0 };
  const base = Math.max(1, options.baseSeconds);
  return { retry: true, delaySeconds: Math.min(base * 2 ** (attempts - 1), 3600) };
}

/**
 * Deadline for a post-processing step that cannot report progress.
 *
 * The rate has to stay pessimistic: `+faststart` rewrites the whole file, so the budget
 * covers far more I/O than the input size alone suggests. Measured on the 1-core VPS, a
 * 2.42 GiB segmented capture remuxed at ~4.05 MB/s and needed ~596s -- the old 4 MiB/s
 * assumption granted only 576s, so a perfectly healthy remux was SIGKILLed 20s short of
 * the finish line. Losing that race remuxes the same bytes all over again during recovery
 * and files a good capture as `failed`, so the estimate is cut to 1 MiB/s (~4x headroom
 * over the measurement), floored at 8 minutes and capped at 3 hours.
 */
export function postProcessDeadlineMs(inputBytes: number): number {
  const scaled = Math.ceil(Math.max(0, inputBytes) / (1 * 1024 * 1024)) * 1000;
  return Math.min(3 * 60 * 60_000, Math.max(8 * 60_000, scaled));
}

/** HTTP status codes a media URL can never recover from: the resource is gone for good. */
const PERMANENT_HTTP_STATUS = new Set([404, 410]);
/**
 * 403 is deliberately NOT permanent on the first strike: many CDNs answer with 403 for an
 * expired signed URL, which a fresh stream resolution fixes. It only becomes permanent once a
 * retry has already failed, so a genuinely forbidden resource still stops wasting a slot.
 */
const RETRY_ONCE_HTTP_STATUS = new Set([403]);

/** Pull the first 4xx/5xx HTTP status out of a download error message, if the message carries one. */
export function httpStatusFromError(message: string): number | undefined {
  const patterns = [
    /download returned http\s*(\d{3})/i,
    /server returned\s*(\d{3})/i,
    /http error\s*(\d{3})/i,
    /status(?:\s*code)?[:\s]+(\d{3})/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(message);
    if (!match) continue;
    const status = Number(match[1]);
    if (status >= 400 && status <= 599) return status;
  }
  return undefined;
}

/**
 * Decide whether a failed download is worth retrying.
 *
 * Only an *explicit* HTTP status may mark a failure permanent: 404/410 mean the media is gone,
 * and 403 is treated as an expired token that survives exactly one retry. Everything else --
 * 5xx, 400/401, timeouts, socket resets, stalls -- stays retryable, because a wrong
 * "permanent" verdict would drop a recording a plain retry would have saved.
 */
export function retryDisposition(message: string, attempts: number): "permanent" | "retry" {
  const status = httpStatusFromError(message);
  if (status === undefined) return "retry";
  if (PERMANENT_HTTP_STATUS.has(status)) return "permanent";
  if (RETRY_ONCE_HTTP_STATUS.has(status) && attempts >= 2) return "permanent";
  return "retry";
}

/** File name pattern of one rolling MPEG-TS capture segment (A10 segmented live capture). */
const CAPTURE_SEGMENT_PATTERN = /^capture_part(\d+)\.ts$/;

/**
 * Segmented live captures land as capture_part000.ts, capture_part001.ts, ... Sorted by
 * their numeric index. With skipEmpty, zero-byte parts are dropped: an aborted capture can
 * leave an empty tail part that must neither be concatenated nor block a later salvage.
 */
export function captureSegmentFiles(directory: string, options: { skipEmpty?: boolean } = {}): string[] {
  try {
    return fs.readdirSync(directory)
      .map((name) => ({ name, index: Number(CAPTURE_SEGMENT_PATTERN.exec(name)?.[1] ?? NaN) }))
      .filter((entry) => Number.isInteger(entry.index))
      .sort((a, b) => a.index - b.index)
      .map((entry) => path.join(directory, entry.name))
      .filter((file) => !options.skipEmpty || fs.statSync(file).size > 0);
  } catch {
    return [];
  }
}

/** The segment number a NEW capture attempt must start at, so a resumed recording never overwrites an earlier part. */
export function nextSegmentStart(directory: string): number {
  let max = -1;
  try {
    for (const name of fs.readdirSync(directory)) {
      const index = Number(CAPTURE_SEGMENT_PATTERN.exec(name)?.[1] ?? NaN);
      if (Number.isInteger(index) && index > max) max = index;
    }
  } catch { /* no directory yet: start fresh */ }
  return max + 1;
}

/**
 * Bytes actually received into a staging directory -- the number the progress poll reports.
 *
 * A segmented live capture keeps its recording as capture_partNNN.ts, and the same directory may
 * ALSO hold derived copies of that very content: the folded capture.ts, the remuxed encoded.mp4,
 * and the finished <name>.mp4 that an A10 resume deliberately leaves in place from an earlier
 * round of the same broadcast. Summing such a directory flat counts the recording twice or three
 * times -- a 16.89 GB capture was displayed as 30 GB because the 13 GB finished MP4 was added on
 * top of the parts it had just been folded from. Parts are the single source of truth whenever
 * they exist, so no derived copy is ever added to them; every other staging directory (fetch and
 * yt-dlp partials, a single capture.ts) keeps the flat sum.
 */
export function receivedBytes(directory: string): number {
  try {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile());
    const parts = files.filter((entry) => CAPTURE_SEGMENT_PATTERN.test(entry.name));
    const total = (parts.length ? parts : files).reduce((sum, entry) => {
      try { return sum + fs.statSync(path.join(directory, entry.name)).size; } catch { return sum; }
    }, 0);
    // The recorder wrapper writes its segments into a live-parts/ subdirectory, so a capture in
    // progress was invisible to a top-level scan: the queue read zero bytes, took that for a stall
    // and killed the very recording that was writing. Measured on a live box: every wrapper-path
    // capture ended three minutes in, "no progress received", while the captures that write their
    // segments flat ran for hours.
    let segments = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name !== "live-parts") continue;
      segments = sumFiles(path.join(directory, entry.name));
    }
    return total + segments;
  } catch { return 0; }
}

/** The bytes held by the files of one directory. */
function sumFiles(directory: string): number {
  try {
    return fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isFile())
      .reduce((sum, entry) => {
        try { return sum + fs.statSync(path.join(directory, entry.name)).size; } catch { return sum; }
      }, 0);
  } catch { return 0; }
}

/** ffmpeg arguments that concatenate capture parts into one TS via the concat demuxer. */
export function concatCaptureArgs(listPath: string, output: string): string[] {
  return ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", output];
}

/**
 * ffmpeg arguments that turn a finished capture into the delivered MP4.
 *
 * Video is never re-encoded: the capture is a byte copy of the provider's stream, so decoding and
 * re-encoding it could only lose quality.
 *
 * Audio is decided by *why* it would otherwise be touched:
 *
 *  - A measured offset must be removed, and that is only possible while re-encoding (a constant
 *    shift cannot be fixed by `-async`, which only stretches for drift). `asetpts` moves the PTS by
 *    exactly the measured amount and `-async 1` cleans up whatever drifted inside the timeline.
 *  - No offset, and the audio is already AAC: copy it. A dual-HLS capture used to be the only case
 *    that reached this step, so `-c:a aac` was unconditional and every recording paid a full audio
 *    re-encode for nothing -- on a multi-GB capture that is the slowest part of the remux, and it
 *    is why the post-processing gate kept filling up. The MP4 muxer only needs the ADTS headers in
 *    a TS capture converted to ASC, which `aac_adtstoasc` does without touching a frame.
 *  - No offset but the audio is not AAC (a provider still serving mp2/ac3): re-encode. Those
 *    codecs are not safely copyable into an MP4 every player accepts, and a wrong container here
 *    fails at playback time, long after the capture is gone.
 *
 * An unknown codec counts as "not AAC": the cheap path is only taken on a positive identification.
 */
export function remuxCaptureArgs(options: {
  /** The captured TS. Mutually exclusive with `concatList`. */
  tsPath?: string;
  /** A concat-demuxer list of capture parts, for a segmented capture. */
  concatList?: string;
  output: string;
  /** Measured constant A/V offset in seconds; 0 means the streams start together. */
  audioShift: number;
  /** First audio stream's codec name, as ffprobe reports it. */
  audioCodec?: string;
}): string[] {
  const input = options.concatList
    ? ["-f", "concat", "-safe", "0", "-i", options.concatList]
    : ["-i", options.tsPath ?? ""];
  // Emit the sign explicitly rather than "PTS+-1.750": the expression parser accepts both, but a
  // double sign is the kind of thing that reads as a bug six months later.
  const shiftExpression = `asetpts=PTS${options.audioShift < 0 ? "-" : "+"}${Math.abs(options.audioShift).toFixed(3)}/TB`;
  const audio = options.audioShift !== 0
    ? ["-c:a", "aac", "-af", shiftExpression, "-async", "1"]
    : options.audioCodec === "aac"
      ? ["-c:a", "copy", "-bsf:a", "aac_adtstoasc"]
      : ["-c:a", "aac"];
  return [
    "-y", "-fflags", "+genpts+igndts",
    ...input,
    "-map", "0", "-c:v", "copy",
    ...audio,
    "-avoid_negative_ts", "make_zero", "-movflags", "+faststart", options.output,
  ];
}


export class DownloadQueue {
  private active = new Map<string, ActiveDownload>();
  private finalizers = new Map<string, Promise<void>>();
  private timer?: NodeJS.Timeout;
  private lowPrioritySupport?: boolean;
  private readonly postProcessGate: PostProcessGate;
  /** Declines a capture *start* while the box is overloaded; never blocks and never stops one. */
  private readonly captureGate: CaptureStartGate;
  /** When a capture was last stopped to make room for a higher-priority one. */
  private preemptedAt = 0;
  constructor(
    private db: Database,
    private plugins: PluginManager,
    private mediaRoot: string,
    private writeLog?: LogWriter,
    private onCompleted?: () => unknown | Promise<unknown>,
    private onDeleteCompleted?: (item: DownloadItem) => unknown,
    private readonly liveProxy?: HlsProxy,
    private readonly selfOrigin?: string,
    private readonly onLiveFailure?: (item: DownloadItem, message: string) => void,
    /** Answers true only when the room is positively known to be offline (see LiveCamService). */
    private readonly isKnownOffline?: (item: DownloadItem) => boolean,
  ) {
    // Post-processing (concat fold / TS remux / re-encode) runs serialized and load-gated:
    // N workers finishing at once must not start N concurrent ffmpeg remuxes, because on a
    // small VPS that saturates the CPU and starves the live captures themselves (measured:
    // 1-core box, loadavg 13, capture throughput ~0). Concurrency and thresholds are tunable
    // via EASYX_POSTPROCESS_CONCURRENCY / _LOAD_PAUSE / _LOAD_RESUME.
    this.postProcessGate = PostProcessGate.fromEnv((level, message, meta) => this.writeLog?.(level, "download", message, meta));
    // Starting a capture is the one place where waiting is cheaper than working: the broadcast is
    // still there in a second, and a capture started on a saturated box makes the saturation worse.
    // Thresholds: EASYX_CAPTURE_LOAD_PAUSE / _RESUME / _MAX_WAIT_SECONDS.
    this.captureGate = CaptureStartGate.fromEnv((level, message, meta) => this.writeLog?.(level, "download", message, meta));
  }

  /**
   * Record through the app's own HLS proxy when a plugin asks for it -- by naming a
   * `playlistDecodeKey`, by asking for a `playlistRewrite`, or by flagging that the CDN gates on
   * the TLS fingerprint. ffmpeg cannot de-obfuscate a playlist itself, and it does not send a
   * provider's private headers, so for those streams the proxy is not an optimisation but the
   * only thing that makes recording possible. Providers that do not opt in are untouched.
   *
   * A `master` capture opts in for a second reason: the proxy already synthesizes the master
   * playlist the browser preview plays, so pointing ffmpeg at it turns two inputs into one and
   * removes the A/V offset at its source. That master cannot be handed over as a local file --
   * ffmpeg rejects the input options on a local path and then finds no streams in it at all.
   */
  private recordThroughProxy(stream: LiveStream, captureInput: string, refresh?: () => Promise<LiveStream | undefined>): string | undefined {
    if (!this.liveProxy || !this.selfOrigin) return undefined;
    if (!requiresLiveProxy(stream) && chooseDirectCaptureInput(stream, captureInput) !== "master") return undefined;
    return this.selfOrigin + this.liveProxy.register(stream, refresh);
  }

  start() {
    fs.mkdirSync(this.mediaRoot, { recursive: true });
    fs.mkdirSync(this.downloadsRoot, { recursive: true, mode: 0o700 });
    this.db.requeueInterruptedDownloads();
    const mode = reapModeFromEnv();
    const protectedDirs = mode === "off"
      ? new Set<string>()
      : reapOrphans({
          mode,
          log: (level, scope, message, meta) => this.writeLog?.(level as LogLevel, scope, message, meta),
        });
    this.cleanupStaleDownloads(protectedDirs);
    this.timer = setInterval(() => void this.tick(), 1000);
    this.timer.unref();
    void this.tick();
  }

  stop(timeoutMs = Number(process.env.EASYX_STOP_REAP_MS ?? 25_000)) {
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    const controls = [...this.active.values()];
    for (const control of controls) { this.signal(control, "SIGTERM"); control.abort?.abort(); }
    const deadline = Date.now() + timeoutMs;
    return Promise.all(controls.map((control) => this.waitForExit(control, deadline))).then(() => undefined);
  }

  /** Process ids of the children this queue is running right now. The diagnostics orphan scan
   *  needs them: a healthy live capture matches the "stray ffmpeg" pattern just as well as a
   *  crash leftover does, and only ownership tells the two apart. */
  activePids(): number[] {
    return [...this.active.values()]
      .map((control) => control.child?.pid)
      .filter((pid): pid is number => typeof pid === "number");
  }

  /** Wait for a child to exit, escalating SIGTERM -> SIGKILL if it outlives the grace window.
   *  Detached ffmpeg reparents to init when node dies, so we MUST confirm exit before the
   *  process leaves or the capture keeps running (and writing to a deleted dir) forever. */
  private async waitForExit(control: ActiveDownload, deadline: number): Promise<void> {
    const exit = control.closed;
    if (!exit) return;
    const remaining = Math.max(0, deadline - Date.now());
    await Promise.race([exit, new Promise<void>((resolve) => setTimeout(resolve, remaining))]);
    const child = control.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      this.signal(control, "SIGKILL");
      await exit.catch(() => {});
    }
  }

  pause(itemId: string) {
    const item = this.requiredItem(itemId);
    if (item.status === "queued") return this.db.setItemStatus(itemId, "paused");
    const control = this.active.get(itemId);
    if (control?.matching) throw Object.assign(new Error("Video comparison is finishing; the download can still be cancelled"), { statusCode: 409 });
    if (item.status !== "downloading" || !control) throw Object.assign(new Error(`Cannot pause an item with status '${item.status}'`), { statusCode: 409 });
    control.paused = true;
    if (control.child) this.signal(control, "SIGSTOP");
    else control.abort?.abort();
    return this.db.setItemStatus(itemId, "paused");
  }

  resume(itemId: string) {
    const item = this.requiredItem(itemId);
    if (item.status !== "paused") throw Object.assign(new Error(`Cannot resume an item with status '${item.status}'`), { statusCode: 409 });
    const control = this.active.get(itemId);
    if (!control) return this.db.setItemStatus(itemId, "queued");
    control.paused = false; this.signal(control, "SIGCONT");
    return this.db.setItemStatus(itemId, "downloading");
  }

  stopRecording(itemId: string) { return this.interrupt(itemId, "stop"); }
  cancel(itemId: string) { return this.interrupt(itemId, "cancel"); }
  delete(itemId: string) {
    const item = this.requiredItem(itemId);
    if (["downloading", "paused"].includes(item.status) && this.active.has(itemId)) return this.interrupt(itemId, "delete");
    let mediaDeletion: unknown;
    if (item.status === "completed") {
      if (!item.storagePath) throw Object.assign(new Error("Completed item has no stored media path"), { statusCode: 409 });
      if (!this.onDeleteCompleted) throw Object.assign(new Error("Completed media deletion is not configured"), { statusCode: 409 });
      mediaDeletion = this.onDeleteCompleted(item);
    }
    this.noteOrphanedRecovery(itemId);
    this.db.deleteItem(itemId);
    this.discardStaging(itemId);
    return { deleted: true, id: itemId, ...(mediaDeletion && typeof mediaDeletion === "object" ? mediaDeletion : {}) };
  }

  /**
   * Remove the staging directory of an item that was just deleted.
   *
   * A failed or cancelled capture keeps its staging alive on purpose: the recorded segments are the
   * resume point for a retry (A9/A10). Once the operator deletes the item there is nothing left to
   * resume, and leaving the directory behind only postpones the problem -- the next boot finds an
   * unowned directory that still holds media and parks it in the recovery area, where it grows
   * unseen (measured: 7.8 GB of a finished three-hour recording that no screen ever shows).
   *
   * Active items are left alone: the download loop owns their staging until its process exits, and
   * it removes the directory itself in the same `finally` that deletes the row.
   */
  private discardStaging(itemId: string) {
    if (this.active.has(itemId)) return;
    const staging = path.join(this.downloadsRoot, safeSegment(itemId, "download"));
    let bytes = 0;
    try {
      for (const entry of fs.readdirSync(staging, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        try { bytes += fs.statSync(path.join(staging, entry.name)).size; } catch { /* vanished mid-scan */ }
      }
    } catch { return; } // no staging directory: nothing to do
    try {
      fs.rmSync(staging, { recursive: true, force: true });
      if (bytes > 0) this.writeLog?.("info", "download", "Removed the staged capture of a deleted item", { itemId, bytes });
    } catch (error) {
      this.writeLog?.("warn", "download", "Could not remove the staging directory of a deleted item", { itemId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Join already-finished recordings listed in `listPath` into `output`, under the same contract
   * as every other post-process command: one shared, load-gated slot (so a splice never runs beside
   * a remux) and the lowest CPU/I/O priority. A splice of a multi-hour session is a full read and
   * write, and a live capture that misses the HLS edge because of it cannot be recovered.
   * `-c copy` through the concat demuxer re-encodes nothing and adds no A/V gap.
   */
  concatFinishedFiles(listPath: string, output: string): Promise<void> {
    return this.postProcessGate.run("Session concat", () => this.runPostProcessCommand(
      "ffmpeg", concatCaptureArgs(listPath, output), path.dirname(output), { paused: false, live: false } as ActiveDownload));
  }

  /**
   * Join finished library videos into `output`, reporting real progress (Library merge).
   *
   * Same contract as `concatFinishedFiles` -- one shared, load-gated post-process slot and the
   * lowest CPU/I/O priority, because a merge is a full read and write of every input and a live
   * capture that misses the HLS edge cannot be recovered. Two differences: `-progress pipe:1`
   * turns ffmpeg's own timeline into a percentage for the Activity page, and the AbortSignal lets
   * the operator cancel the job. Cancelling SIGKILLs ffmpeg and leaves the partial output to the
   * caller, which is the one that knows whether it has already been published.
   *
   * A job cancelled while it is still queued behind the gate is dropped when it reaches the front
   * (the gate has no abort path); nothing is spawned and nothing is written.
   */
  mergeMediaFiles(listPath: string, output: string, totalSeconds: number, totalBytes: number, onProgress: (fraction: number) => void, signal: AbortSignal): Promise<void> {
    return this.postProcessGate.run("Media merge", async () => {
      if (signal.aborted) throw new Error("Merge cancelled");
      const lowPriority = await this.lowPrioritySupported();
      const args = [
        "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
        // Machine-readable timeline on stdout; `-nostats` keeps the human progress line off stderr
        // so the only thing parsed below is our own protocol.
        "-progress", "pipe:1", "-nostats",
        "-f", "concat", "-safe", "0", "-i", listPath,
        "-c", "copy", output,
      ];
      // nice(1) and ionice(1) exec() into ffmpeg, so the PID we signal is still the child.
      const command = lowPriority ? "nice" : "ffmpeg";
      const spawnArgs = lowPriority ? ["-n", "19", "ionice", "-c", "3", "ffmpeg", ...args] : args;
      const control: ActiveDownload = { paused: false, live: false };
      await new Promise<void>((resolve, reject) => {
        const child = spawn(command, spawnArgs, { stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
        control.child = child;
        let stderr = "";
        let timeline = "";
        let settled = false;
        let stopped: string | undefined;
        const stop = (reason: string) => { stopped = stopped ?? reason; this.signal(control, "SIGKILL"); };
        const budgetMs = postProcessDeadlineMs(totalBytes);
        const deadline = setTimeout(() => stop(`Merge timed out after ${Math.round(budgetMs / 1000)}s`), budgetMs);
        deadline.unref();
        const onAbort = () => stop("Merge cancelled");
        signal.addEventListener("abort", onAbort, { once: true });
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(deadline);
          signal.removeEventListener("abort", onAbort);
          control.child = undefined;
          if (error) reject(error); else resolve();
        };
        child.stdout?.on("data", (chunk: Buffer) => {
          if (!(totalSeconds > 0)) return;
          timeline = `${timeline}${chunk.toString("utf8")}`.slice(-2000);
          // `out_time=HH:MM:SS.ffffff` is the one `-progress` field whose meaning has stayed put
          // across releases (`out_time_ms` is microseconds despite the name), and matching over a
          // rolling buffer survives a line split across two chunks.
          const matches = [...timeline.matchAll(/^out_time=(\d+):(\d\d):(\d\d(?:\.\d+)?)$/gm)];
          const last = matches.at(-1);
          if (!last) return;
          const seconds = Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
          if (Number.isFinite(seconds)) onProgress(Math.max(0, Math.min(1, seconds / totalSeconds)));
        });
        child.stderr?.on("data", (chunk: Buffer) => { stderr = `${stderr}${String(chunk)}`.slice(-4000); });
        child.once("error", (error) => finish(error));
        child.once("close", (code) => {
          if (stopped) return finish(new Error(stopped));
          if (code === 0) return finish();
          finish(new Error(`ffmpeg exited with code ${code}: ${stderr.trim() || "no error output"}`));
        });
      });
    });
  }

  outputPath(itemId: string) {
    const item = this.requiredItem(itemId); if (item.storagePath) return item.storagePath;
    const performer = this.db.getPerformer(item.performerId); const source = this.db.getSource(item.sourceId);
    const fallback = `${item.externalId}.${item.mediaType === "image" ? "jpg" : item.mediaType === "video" ? "mp4" : "bin"}`;
    return downloadOutputPath(this.db.getSettings(), item, performer?.name ?? "Unknown", source?.domain ?? "unknown", item.filename ?? fallback, performer ? this.db.groupOfPerformer(performer.id) : undefined);
  }

  private requiredItem(itemId: string) {
    const item = this.db.getItem(itemId);
    if (!item) throw Object.assign(new Error("Item not found"), { statusCode: 404 });
    return item;
  }

  private interrupt(itemId: string, action: ActiveDownload["action"]) {
    const item = this.requiredItem(itemId); const control = this.active.get(itemId);
    if (action === "stop" && (control?.encoding || control?.matching)) return item;
    if (!control) {
      if (!["queued", "paused"].includes(item.status)) throw Object.assign(new Error(`Cannot ${action} an item with status '${item.status}'`), { statusCode: 409 });
      this.db.suppressLiveRecording(itemId);
      return this.db.setItemStatus(itemId, action === "delete" ? "deleted" : "cancelled");
    }
    this.db.suppressLiveRecording(itemId);
    control.action = action; control.paused = false;
    if (action === "stop") control.manualStop = true;
    this.signal(control, "SIGCONT"); this.signal(control, action === "stop" ? "SIGINT" : "SIGTERM"); control.abort?.abort();
    return this.db.setItemStatus(itemId, action === "stop" ? "stopping" : "cancelling");
  }

  /** Active items split by pool: live recordings and everything else. */
  private activeCounts() {
    // A live item whose capture already ended (`encoding`: concat, TS remux, re-encode) is
    // charged to the download pool instead: its capture ffmpeg is gone, so the room is free to
    // open a new recording while the old capture converts. Counting it as a recording would
    // hold the slot for as long as post-processing takes, which on a 1-core box is minutes.
    let recordings = 0, downloads = 0;
    for (const control of this.active.values()) {
      if (control.live && !control.encoding) recordings++; else downloads++;
    }
    return { recordings, downloads };
  }

  private startItem(item: DownloadItem) {
    // Read the live flag off the item itself, so slot accounting can never disagree with
    // the branch download() takes (both keyed on metadata.live).
    const control: ActiveDownload = { paused: false, live: (item.metadata as Record<string, unknown> | undefined)?.live === true, priority: this.db.itemPriority(item.id), startedAt: Date.now() };
    this.active.set(item.id, control);
    this.db.setItemStatus(item.id, "downloading", { progress: 0 });
    this.writeLog?.("info", "download", "Download started", { itemId: item.id, pluginId: item.pluginId, title: item.title, mediaType: item.mediaType });
    // `.finally()` does not swallow rejections. Anything thrown while recording the
    // outcome (setItemStatus, scheduleRetry) would otherwise escape as an unhandled
    // rejection, so catch it here and keep the queue's slot accounting intact.
    void this.download(item, control).catch((error) => {
      this.writeLog?.("error", "download", "Download failed outside of its own error handling", { itemId: item.id, error: error instanceof Error ? error.message : String(error) });
    }).finally(() => this.active.delete(item.id));
  }

  private tick() {
    const settings = this.db.getSettings();
    // Both pools are the operator's configured value, bounded only by the pool maxima. The
    // recordings pool is deliberately NOT scaled down by core count: see DEFAULT_MAX_RECORDINGS.
    const limits = {
      recordings: concurrentLimit(settings.maxConcurrentRecordings, DEFAULT_MAX_RECORDINGS, MAX_RECORDINGS),
      downloads: concurrentDownloads(settings.maxConcurrentDownloads),
    };
    // A higher-priority live recording waiting for a slot preempts a lower one, but only when
    // the recordings pool is actually full: with a free slot both recordings can run side by side.
    if (this.activeCounts().recordings >= limits.recordings) this.preemptForPriority();
    // One verdict per tick, never per item: a plan can name both pools, and two answers inside one
    // tick would contradict each other. A preemption that just gave up a slot is exempt -- refusing
    // the replacement would leave the box one capture short of what it had a moment ago.
    const captureAllowed = this.captureGate.allowsStart();
    const replacingPreempted = this.preemptedAt > 0 && Date.now() - this.preemptedAt < PREEMPT_RELEASE_MS;
    // Each pool drains only its own queue, so a recording can never be blocked behind a
    // backfill and a backfill can never be blocked behind a broadcast. A pool whose queue
    // is empty yields nothing and the plan simply moves on to the other one.
    for (const kind of slotPlan(this.activeCounts(), limits)) {
      // Declining here only skips this attempt; the next tick re-asks a second later.
      if (kind === "recording" && !captureAllowed && !replacingPreempted) continue;
      let item = this.db.nextQueued(kind === "recording");
      // A queued capture can outlive the room it was queued for: the status said live when it was
      // queued, but the broadcast may end while the item waits for a slot. Dropping it here costs
      // nothing; opening ffmpeg costs a slot, a failed row and a retry. Only a confirmed-offline
      // verdict counts, so an unknown room behaves exactly as before.
      for (let dropped = 0; item && kind === "recording" && dropped < 5; dropped += 1) {
        if (!this.isKnownOffline?.(item)) break;
        this.db.setItemStatus(item.id, "cancelled", { error: "The room went offline while this capture waited for a slot" });
        this.writeLog?.("info", "download", "Queued capture dropped: the room is known to be offline", { itemId: item.id, title: item.title });
        item = this.db.nextQueued(true);
      }
      if (!item || this.active.has(item.id)) continue;
      // One capture per room. A second live item for a source that is already capturing would
      // open another ffmpeg on the same broadcast; the two then starve each other and end
      // together. Close the newcomer as a duplicate of the capture in flight instead.
      if (kind === "recording") {
        const inFlight = this.db.activeLiveItemForSource(item.sourceId, item.id);
        if (inFlight) {
          this.db.setItemStatus(item.id, "duplicate", {
            duplicateOf: inFlight.id,
            error: `Another live capture of this source is already running (${inFlight.id})`,
          });
          this.writeLog?.("warn", "download", "Live item closed as a duplicate: this source is already being captured", { itemId: item.id, duplicateOf: inFlight.id, title: item.title });
          continue;
        }
      }
      this.startItem(item);

    }
  }

  /**
   * All slots are busy and a live recording of a higher-priority performer is waiting:
   * stop the lowest-priority live recording (latest started first) so the waiting one
   * gets its slot. The stopped recording is kept, and the room is not suppressed, so
   * it is recorded again once a slot is free. Recordings already being stopped for a
   * waiting item are counted, so one waiting item never stops two recordings.
   */
  private preemptForPriority() {
    const waiting = this.db.queuedLivePriorities();
    if (!waiting.length) return;
    for (const [itemId, control] of this.active) control.priority = this.db.itemPriority(itemId);
    let freeing = [...this.active.values()].filter((control) => control.preempted || control.action).length;
    for (const priority of waiting) {
      if (freeing > 0) { freeing -= 1; continue; }
      const victim = [...this.active.entries()]
        .filter(([, control]) => control.live && !control.preempted && !control.action && !control.paused && !control.encoding && !control.matching && (control.priority ?? 0) < priority)
        .sort(([, left], [, right]) => (left.priority ?? 0) - (right.priority ?? 0) || (right.startedAt ?? 0) - (left.startedAt ?? 0))[0];
      if (!victim) return;
      const [itemId, control] = victim;
      control.preempted = true; control.action = "stop"; this.preemptedAt = Date.now();
      this.signal(control, "SIGCONT"); this.signal(control, "SIGINT"); control.abort?.abort();
      const item = this.db.setItemStatus(itemId, "stopping");
      this.writeLog?.("info", "download", "Recording stopped for a higher-priority performer", { itemId, title: item?.title, priority: control.priority ?? 0, waitingPriority: priority });
    }
  }

  private async download(item: DownloadItem, control: ActiveDownload) {
    let temporary = "";
    let temporaryDirectory = "";
    let preserveTemporary = false;
    let recordingFinalize = false;
    let avWatcher: AvSyncWatcher | undefined;
    let lastProgress = 0; let lastBytes = 0; let lastProgressUpdate = 0; let lastActivity = Date.now();
    // Stall detection must key off *byte growth*, not "any progress report". The staging
    // poll below calls reportProgress every 1.5s whenever the output directory holds >0
    // bytes, so a live capture that stopped growing (the recorder fell behind the broadcast
    // edge and the CDN started evicting segments) used to refresh lastActivity forever and
    // the stall timer never fired -- the mechanism behind "recorded 30 minutes, got 3".
    // lastByteGrowthAt only advances when the byte count actually rises.
    let lastByteGrowthAt = Date.now();
    let lastSampledBytes = 0;
    /** When the stall was first noticed, so the grace window is measured from there, not per tick. */
    let stalledSince = 0;
    // On top of the stall gate, a sustained near-zero growth rate is the earliest symptom of
    // "losing the race against the live edge" (403s typically follow within minutes), so warn
    // about it while there is still time to react.
    const isLiveRecording = (item.metadata as Record<string, unknown> | undefined)?.live === true;
    const LOW_RATE_BYTES_PER_S = 200 * 1024;
    const LOW_RATE_SUSTAIN_MS = 30_000;
    const LOW_RATE_WARN_INTERVAL_MS = 5 * 60_000;
    let rateAnchorAt = Date.now();
    let rateAnchorBytes = 0;
    let lastLowRateWarnAt = 0;
    const noteBytes = (stamp: number, bytes: number) => {
      if (bytes > lastSampledBytes) { lastByteGrowthAt = stamp; stalledSince = 0; control.stalled = false; }
      lastSampledBytes = bytes;
      if (!isLiveRecording || control.encoding || control.action || control.paused) { rateAnchorAt = stamp; rateAnchorBytes = bytes; return; }
      // No bytes yet says nothing about falling behind (a slow resolve has not started
      // writing); the stall timer owns the "never produced output" case.
      if (bytes === 0) { rateAnchorAt = stamp; return; }
      const elapsed = stamp - rateAnchorAt;
      if (elapsed < LOW_RATE_SUSTAIN_MS) return;
      const rate = (bytes - rateAnchorBytes) / (elapsed / 1000);
      if (rate < LOW_RATE_BYTES_PER_S && stamp - lastLowRateWarnAt >= LOW_RATE_WARN_INTERVAL_MS) {
        lastLowRateWarnAt = stamp;
        this.writeLog?.("warn", "download", `Live capture is falling behind the broadcast (${Math.round(rate / 1024)} KB/s over the last ${Math.round(elapsed / 1000)}s); the room is about to outrun this recording`, { itemId: item.id, rateBps: Math.round(rate) });
      }
      rateAnchorAt = stamp; rateAnchorBytes = bytes;
    };
    const reportProgress = (progress?: number, downloadedBytes?: number, force = false) => {
      const nextProgress = progress === undefined ? lastProgress : Math.max(lastProgress, Math.min(0.99, Math.max(0, progress)));
      const nextBytes = downloadedBytes === undefined ? lastBytes : Math.max(lastBytes, downloadedBytes);
      const stamp = Date.now();
      noteBytes(stamp, nextBytes);
      if (!force && stamp - lastProgressUpdate < 250 && nextProgress - lastProgress < 0.005 && nextBytes - lastBytes < 256 * 1024) { lastActivity = stamp; return; }
      lastProgress = nextProgress; lastBytes = nextBytes; lastProgressUpdate = stamp; lastActivity = stamp;
      if (!control.action) this.db.setItemStatus(item.id, control.paused ? "paused" : "downloading", { progress: nextProgress, downloadedBytes: nextBytes });
    };
    // A live capture writes continuously (a segment lands every few seconds), so a whole minute
    // with no byte growth is already a dead capture: the read timeout inside ffmpeg has fired and
    // its reconnects are failing. Waiting the download-sized timeout (120s by default) only
    // deepens the hole against the live edge, and every one of those seconds is lost content --
    // a VOD retry, by contrast, resumes from the same byte offset and loses nothing. So live
    // captures get their own, tighter bound; an explicit `liveStallTimeoutSeconds` (0 disables)
    // overrides it, and the configured download timeout still caps the value.
    const configuredStallSeconds = Math.max(0, Number(this.db.getSettings().downloadStallTimeoutSeconds ?? 120));
    const liveStallSeconds = resolveLiveStallSeconds(this.db.getSettings().liveStallTimeoutSeconds, configuredStallSeconds);
    const stallTimeoutMs = (isLiveRecording ? liveStallSeconds : configuredStallSeconds) * 1000;
    // The stall clock measures the capture, not the attempt. Resolving a room can legitimately
    // take longer than the live bound -- yt-dlp against a provider slow to answer, then the
    // Chromium fallback -- and a timer armed before that work kills the resolve itself and files
    // the failure as a "download stall" for a capture that never started, with the resolver's
    // abort as the only clue. So it is armed once the request is in hand, anchor reset: whatever
    // the resolve cost, the capture gets the whole budget. The resolve has its own bounds
    // (yt-dlp's socket timeout, the browser fetch's), so nothing is left unbounded.
    let stallTimer: NodeJS.Timeout | undefined;
    const armStallTimer = () => {
      lastByteGrowthAt = Date.now();
      if (stallTimeoutMs <= 0 || stallTimer) return;
      stallTimer = setInterval(() => {
        if (!stalledDownload(control, lastByteGrowthAt, Date.now(), stallTimeoutMs)) { stalledSince = 0; return; }
        if (!stalledSince) stalledSince = Date.now();
        // The wrapper restarts its own ffmpeg on a stall; only a capture that stays silent past the
        // grace window is killed here.
        if (!outOfStallGrace(isLiveRecording, stalledSince, Date.now(), stallTimeoutMs)) return;
        control.stalled = true; control.abort?.abort(); this.signal(control, "SIGKILL");
      }, 5000);
      stallTimer.unref();
    };
    try {
      const plugin = this.plugins.get(item.pluginId);
      const performer = this.db.getPerformer(item.performerId); const source = this.db.getSource(item.sourceId);
      if (!performer || !source) throw new Error("The performer or source no longer exists");
      const settings = outputSettings(this.db.getSettings());
      // Resolution order: source > group > global.
      const group = this.db.groupOfPerformer(performer.id);
      const resolutionController = new AbortController(); control.abort = resolutionController;
      const context = this.plugins.context(item.pluginId, resolutionController.signal);
      const candidate: MediaCandidate = {
        externalId: item.externalId, identityKey: item.identityKey, title: item.title, pageUrl: item.pageUrl,
        mediaType: item.mediaType as MediaCandidate["mediaType"], filename: item.filename, qualityScore: item.qualityScore,
        expectedBytes: item.expectedBytes, publishedAt: item.publishedAt, metadata: item.metadata,
      };
      resolutionController.signal.throwIfAborted();
      // TS-first live capture wins over the plugin's own download path: any live item
      // records as ffmpeg MPEG-TS (then the remux below turns it into MP4) no matter
      // which plugin resolved it. Non-live items and plugins without a live resolver
      // keep using resolveDownload unchanged.
      // "split" keeps the historical two-input capture. The stored setting decides, and a
      // deployment override wins so one box can be switched and switched back without a data change.
      const captureInput = captureInputPreference(this.db.getSettings().liveCaptureInput, process.env.EASYX_LIVE_CAPTURE_INPUT);
      // The address a live stream is reached by carries the provider's session, and that session
      // expires while the broadcast is still running: the CDN then answers 403 and the capture
      // dies on a stream that never stopped. Handing the proxy a way to ask for the room again
      // gives the recorder a fresh address to follow, so it keeps recording instead of ending.
      const resolveLiveStream = plugin.resolveLiveStream?.bind(plugin);
      const refreshPageUrl = livePageUrl(candidate);
      // A recording follows one rendition for its whole length; the ceiling keeps that rendition
      // stable across the captures of one broadcast, which is what lets them be folded into a
      // single file later. 0 means best available.
      const recordingMaxHeight = Math.max(0, Number(this.db.getSettings().recordingMaxHeight ?? 0));
      const refreshStream = resolveLiveStream && refreshPageUrl
        ? async () => {
            try { return await resolveLiveStream(context, liveCamFor(candidate, refreshPageUrl, recordingMaxHeight)); }
            catch (error) {
              // A failed re-resolve used to be swallowed into `undefined` with no trace anywhere:
              // the proxy then answered the playlist 403 and the capture died, with no way to tell
              // a dead room from a broken resolver. Say which item and why before giving up.
              this.writeLog?.("warn", "download", "Live stream re-resolve failed; the proxy will answer the refusal",
                { itemId: item.id, error: error instanceof Error ? error.message : String(error) });
              return undefined;
            }
          }
        : undefined;
      const request = (await liveRecordingRequest(plugin, context, candidate, (stream) => this.recordThroughProxy(stream, captureInput, refreshStream), recordingMaxHeight))
        ?? (plugin.resolveDownload ? await plugin.resolveDownload(context, candidate) : undefined);
      if (!request) throw new Error("This plugin cannot resolve downloads");
      // The resolve is done; from here on the clock is the capture's.
      armStallTimer();
      const fallback = `${item.externalId}.${item.mediaType === "image" ? "jpg" : item.mediaType === "video" ? "mp4" : "bin"}`;
      const requestUrl = request.kind === "command" ? item.pageUrl ?? item.externalId : request.url;
      const filename = safeSegment(request.filename ?? item.filename ?? filenameFromUrl(requestUrl, fallback), fallback);
      const destination = path.join(this.mediaRoot, downloadOutputPath(settings, item, performer.name, source.domain, filename, group));
      this.prepareOutputDirectory(path.dirname(destination));
      temporaryDirectory = path.join(this.downloadsRoot, safeSegment(item.id, "download"));
      // Resume rules: a retry keeps the staging directory so the partial file can be
      // continued (fetch via Range, yt-dlp via its .part files). A live capture resumes too
      // when segmented parts survived (A10): the new attempt appends at the next segment
      // number instead of discarding the recorded minutes. Anything else -- a first
      // attempt, or a live capture with no salvageable parts (a broadcast cannot be
      // re-joined where it died) -- starts from a clean directory.
      const isLiveItem = (item.metadata as Record<string, unknown> | undefined)?.live === true;
      const segmentStart = isLiveItem && fs.existsSync(temporaryDirectory) ? nextSegmentStart(temporaryDirectory) : 0;
      const keepStaging = segmentStart > 0 || ((item.attempts ?? 0) > 0 && !isLiveItem && fs.existsSync(temporaryDirectory));
      if (keepStaging) {
        this.writeLog?.("info", "download", segmentStart > 0
          ? `Retry continues the segmented capture at part ${segmentStart}`
          : "Retry resumes the partial staging files", { itemId: item.id, attempts: item.attempts, segmentStart });
      } else {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
      }
      fs.mkdirSync(temporaryDirectory, { recursive: true, mode: 0o700 });
      temporary = path.join(temporaryDirectory, filename);
      let checksum: string;
      if (request.kind === "command") {
        // A single-input capture must be recognisable at remux time, including after a restart
        // re-queued the item or a salvage picked the parts up later, so the fact lives next to the
        // capture rather than in anything this process holds. Written on every attempt, and removed
        // when the mode changed, so it always describes the bytes actually on disk.
        if (request.captureInput && temporaryDirectory) {
          const markerPath = path.join(temporaryDirectory, SINGLE_INPUT_MARKER);
          if (request.captureInput === "master") fs.writeFileSync(markerPath, "master");
          else fs.rmSync(markerPath, { force: true });
        }
        // For a live dual-HLS capture, measure the constant A/V offset while
        // ffmpeg records: watch the first segment opened per input on stderr
        // and map it to the playlist's PROGRAM-DATE-TIME. The result lands in
        // a sidecar JSON next to capture.ts, consumed by the remux below.
        // A single input has no second edge to measure -- `avSyncPlan` asks for two inputs and
        // returns nothing, which is the right answer rather than a skipped measurement.
        if ((item.metadata as Record<string, unknown> | undefined)?.live === true && temporaryDirectory) {
          const plan = avSyncPlan(request.args, temporaryDirectory);
          if (plan) avWatcher = await startAvSyncMeasurement(plan, (message) => this.writeLog?.("info", "download", message, { itemId: item.id }));
        }
        const placeholders: Record<string, string> = {
          "{output}": temporary,
          "{outputDir}": path.dirname(temporary),
          "{outputName}": path.basename(temporary),
          // A10: a resumed segmented capture starts after the parts already on disk.
          "{segmentStart}": String(segmentStart),
        };
        const splitTimer = isLiveItem ? this.watchSegmentLimits(item, control, temporaryDirectory, segmentLimits(settings, group)) : undefined;
        try {
          await this.runCommandDownload(request.command, request.args.map((argument) => {
            for (const [placeholder, value] of Object.entries(placeholders)) argument = argument.replaceAll(placeholder, value);
            return argument;
          }), temporaryDirectory, item.expectedBytes, reportProgress, control, avWatcher?.onStderr, request.requireSuccessfulExit,
            // A backfill download yields to the broadcasts sharing this machine; a live capture is
            // the thing they yield to, so it keeps the default priority. A live capture also carries
            // the stall bound into the recorder, so the wrapper restarts a wedged ffmpeg on the same
            // schedule this queue would otherwise kill the whole group on.
            { priority: downloadPriority(isLiveItem), env: isLiveItem ? { ...process.env, EASYX_LIVE_STALL_MS: String(stallTimeoutMs) } : undefined });
        } finally { if (splitTimer) clearInterval(splitTimer); }
        // Live captures land as MPEG-TS (capture.ts); remux to MP4 in place and
        // delete the TS so every downstream step only ever sees a .mp4 file.
        // Gated on the TS file actually existing so non-TS captures are untouched.
        if ((item.metadata as Record<string, unknown> | undefined)?.live === true) {
          const tsPath = path.join(temporaryDirectory, "capture.ts");
          // A10: a segmented capture lands as capture_partNNN.ts files. Fold them into the
          // single capture.ts the remux step expects: one part is renamed outright, several
          // are concatenated losslessly (-c copy through the concat demuxer). ffmpeg's
          // segment muxer only cuts on TS packet boundaries, so the join adds no A/V gap.
          const parts = captureSegmentFiles(temporaryDirectory, { skipEmpty: true });
          if (parts.length && !fs.existsSync(tsPath)) {
            // The capture already ended, so a late "stop" must not abort the fold-in (it would
            // discard a finished recording). A "cancel"/"delete" is kept so the post-process
            // checks below can still end the item as cancelled/deleted.
            if (control.action === "stop") control.action = undefined;
            control.encoding = true;
            recordingFinalize = true;
            this.db.setItemStatus(item.id, "downloading", { progress: 0.99 });
            // The capture ffmpeg has exited: the room may broadcast into a new recording from
            // now on, however long the fold-in below takes.
            this.db.markCaptureEnded(item.id);
            const partBytes = parts.reduce((total, part) => total + fs.statSync(part).size, 0);
            if (parts.length === 1) {
              fs.renameSync(parts[0], tsPath);
            } else {
              this.writeLog?.("info", "download", `Concatenating ${parts.length} segmented capture parts`, { itemId: item.id, partBytes });
              const listPath = path.join(temporaryDirectory, "capture.concat.txt");
              fs.writeFileSync(listPath, parts.map((part) => `file '${part.replaceAll("'", "'\\''")}'`).join("\n") + "\n");
              await this.postProcessGate.run("Concat", () =>
                this.withPostProcessDeadline(control, partBytes, "Concat",
                  () => this.runPostProcessCommand("ffmpeg", concatCaptureArgs(listPath, tsPath), temporaryDirectory, control)));
              if (!fs.existsSync(tsPath) || fs.statSync(tsPath).size === 0) throw new Error("Concatenation completed without producing a media file");
            }
          }
          if (fs.existsSync(tsPath) && fs.statSync(tsPath).size > 0) {
            const mp4Staging = path.join(temporaryDirectory, "encoded.mp4");
            // A live capture ends either because the user pressed stop or because the
            // stream went offline, and in both cases the capture is already finished:
            // the remux below concludes the recording, it is not a fresh download.
            // A "stop" is cleared *before* spawning ffmpeg because runCommandDownload
            // immediately signals a child spawned while control.action is still set; left
            // as "stop" it would SIGINT the remux the instant it starts and discard the
            // whole capture. A "cancel"/"delete" is kept so the remux is aborted and the
            // post-process check throws, ending the item as cancelled/deleted.
            if (control.action === "stop") control.action = undefined;
            control.encoding = true;
            recordingFinalize = true;
            this.db.setItemStatus(item.id, "downloading", { progress: 0.99 });
            this.db.markCaptureEnded(item.id);
            this.writeLog?.("info", "download", "Remuxing live TS capture to MP4", { itemId: item.id });
            // Measure the constant A/V skew baked into the capture by the dual-HLS
            // recording command: video and audio come from two independent HLS
            // playlists opened by ffmpeg at slightly different moments, so each
            // input starts at its own live edge and capture.ts carries a fixed
            // content offset (audio typically ahead 1-3s). The offset is invisible
            // in capture.ts itself (the TS muxer rebases both start_times equal),
            // so the primary source is the sidecar written during capture from the
            // playlists' PROGRAM-DATE-TIME (see packages/av-sync-measure.ts).
            // `-async 1` cannot remove a constant offset, so the audio PTS are
            // shifted by the measured delta via `asetpts` while re-encoding to
            // AAC. Video is copied. Without a sidecar, fall back to probing
            // start_time (works for sources whose raw PTS differ visibly).
            await this.remuxCaptureToMp4(tsPath, mp4Staging, control);
            fs.unlinkSync(tsPath);
            fs.renameSync(mp4Staging, temporary);
          }
        }
        if (!fs.existsSync(temporary) || fs.statSync(temporary).size === 0) throw new Error("Extractor completed without producing a media file");
        reportProgress(0.99, fs.statSync(temporary).size, true);
        checksum = await this.hashFile(temporary);
      } else {
        const controller = new AbortController(); control.abort = controller;
        // A9 resume: when a retry finds a partial file, ask the server to continue from the
        // bytes already on disk. Only a 206 whose Content-Range starts at (or before) the
        // staging size may be appended; a 200 means the server ignored the Range, so the
        // write truncates and the body is taken as the complete file.
        const stagingBytes = fs.existsSync(temporary) ? fs.statSync(temporary).size : 0;
        const mayResume = stagingBytes > 0 && (item.attempts ?? 0) > 0;
        const resumeFetch = (range: boolean) => fetch(request.url, {
          method: request.method ?? "GET",
          headers: range ? { ...request.headers, Range: `bytes=${stagingBytes}-` } : request.headers,
          body: request.body, redirect: "follow", signal: controller.signal,
        });
        let response = await resumeFetch(mayResume);
        if (response.status === 416 && mayResume) {
          // The staging file already holds everything: the previous attempt died after the
          // last byte landed (during hashing or the move into place). Take the whole body.
          response = await resumeFetch(false);
        }
        if (!response.ok || !response.body) throw new Error(`Download returned HTTP ${response.status}`);
        const contentRange = response.status === 206 ? response.headers.get("content-range") ?? "" : "";
        const resumeStart = /^bytes (\d+)-/i.exec(contentRange)?.[1];
        const totalFromRange = /\/(\d+)\s*$/.exec(contentRange)?.[1];
        if (response.status === 206 && resumeStart === undefined) {
          void response.body.cancel().catch(() => {});
          throw new Error("Server answered the Range request with 206 but no Content-Range header");
        }
        const resumeOffset = Number(resumeStart ?? 0);
        if (response.status === 206 && resumeOffset > stagingBytes) {
          // A 206 starting beyond what we hold would leave a gap in the file: unusable.
          // Fail so the normal retry path takes over instead of writing corrupt media.
          void response.body.cancel().catch(() => {});
          throw new Error(`Server resumed from byte ${resumeOffset} but staging holds ${stagingBytes}; the missing range cannot be filled`);
        }
        if (response.status === 206 && resumeOffset < stagingBytes) {
          // The server is continuing from a lower offset than we hold: truncate to its
          // offset so the bytes it is about to send stay contiguous with the file.
          fs.truncateSync(temporary, resumeOffset);
        }
        const append = response.status === 206;
        const contentLength = Number(response.headers.get("content-length") ?? 0);
        const totalSize = append ? (Number(totalFromRange) || resumeOffset + contentLength) : (contentLength || item.expectedBytes || 0);
        const baseBytes = append ? resumeOffset : 0;
        const hash = createHash("sha256"); let received = 0;
        const readable = Readable.fromWeb(response.body as any);
        readable.on("data", (chunk: Buffer) => {
          hash.update(chunk); received += chunk.length;
          const done = baseBytes + received;
          reportProgress(totalSize ? done / totalSize : undefined, done);
        });
        await pipeline(readable, fs.createWriteStream(temporary, { mode: 0o600, flags: append ? "a" : "w" }));
        reportProgress(totalSize ? (baseBytes + received) / totalSize : undefined, baseBytes + received, true);
        // An appended file's checksum must cover the bytes from earlier attempts too, so on
        // the resume path the digest is computed over the finished file, not the chunks.
        checksum = append ? await this.hashFile(temporary) : hash.digest("hex");
      }
      if (control.action === "cancel" || control.action === "delete") throw new Error("Download cancelled");
      const livePreset = presetForHeight(settings, undefined, group);
      if (item.mediaType === "video" && item.metadata.live === true && livePreset !== "source") {
        const encoded = path.join(temporaryDirectory, "encoded.mp4");
        const preset = livePreset;
        // Keep a "cancel"/"delete" so the re-encode is aborted and the item ends cancelled/deleted.
        if (control.action === "stop") control.action = undefined; control.encoding = true;
        this.db.setItemStatus(item.id, "downloading", { progress: 0.99 });
        this.db.markCaptureEnded(item.id);
        this.writeLog?.("info", "download", "Encoding live recording", { itemId: item.id, preset });
        let encodeBytes = 0; try { encodeBytes = fs.statSync(temporary).size; } catch { /* keep 0 */ }
        await this.postProcessGate.run("Re-encode", () =>
          this.withPostProcessDeadline(control, encodeBytes, "Re-encode",
            () => this.runPostProcessCommand("ffmpeg", recordingEncodingArgs(preset, temporary, encoded), temporaryDirectory, control)));
        if (control.action === "cancel" || control.action === "delete") throw new Error("Encoding cancelled");
        if (!fs.existsSync(encoded) || !fs.statSync(encoded).size) throw new Error(`Encoder completed without producing a media file${control.lastOutput ? `: ${control.lastOutput.slice(-800)}` : ""}`);
        fs.unlinkSync(temporary); temporary = encoded;
        checksum = await this.hashFile(temporary);
      }
      // C3: a live recording that ended on its own with an almost-empty file is a fragment
      // (the stream blipped or the capture opened to nothing), not a real clip. It is moved
      // to recovery so the user can inspect it, and must NOT be cataloged as a finished
      // download. A manual stop is intentional, so it is never treated as a fragment -- and
      // neither is a preemption, which stops the capture on purpose ("the stopped recording
      // is kept"), however few bytes it managed before the higher-priority room took over.
      if (item.metadata.live === true && !control.manualStop && !control.preempted) {
        const minBytes = Number(this.db.getSettings().autoRecordMinBytes ?? 5 * 1024 * 1024);
        const size = fs.existsSync(temporary) ? fs.statSync(temporary).size : 0;
        if (minBytes > 0 && size > 0 && size < minBytes) {
          this.db.setItemMetadata(item.id, { fragment: true });
          const recoveryDirectory = path.join(this.mediaRoot, ".recording-recovery", safeSegment(item.id));
          this.prepareOutputDirectory(recoveryDirectory);
          const target = this.availableDestination(path.join(recoveryDirectory, "recovered.mp4"), item.id);
          fs.renameSync(temporary, target); temporary = "";
          const relative = path.relative(this.mediaRoot, target);
          const sidecar = {
            itemId: item.id, title: item.title ?? item.id,
            performer: item.performerId ? this.db.getPerformer(item.performerId)?.name ?? "" : "",
            source: item.sourceId ? this.db.getSource(item.sourceId)?.domain ?? "" : "",
            duration: 0, width: 0, height: 0, size, recoveredAt: new Date().toISOString(), avsyncDelta: 0, fragment: true,
          };
          fs.writeFileSync(path.join(recoveryDirectory, "recovered.json"), JSON.stringify(sidecar, null, 2));
          this.db.setItemStatus(item.id, "failed", { error: `Fragment recording (${size} bytes) moved to recovery`, checksum });
          this.writeLog?.("info", "download", "Live recording flagged as fragment and moved to recovery", { itemId: item.id, size });
          void Promise.resolve(this.onCompleted?.()).catch((error) => this.writeLog?.("warn", "library", "Library refresh after download failed", { error }));
          return;
        }
      }

      // Truncation checks, in two shapes: the whole capture fell behind the wall clock, or the
      // picture stopped while the audio kept encoding. Both used to flag the item in metadata and
      // then file it as `completed` like any healthy capture -- and nothing ever read those flags,
      // so an 18-second clip of a 292-second broadcast entered the library looking perfect. The
      // facts are collected here and recorded once, in words, so the Activity page and the library
      // card can say what happened instead of showing a healthy recording.
      const shortfall: ShortfallFacts = {};
      if (item.mediaType === "video" && item.metadata.live === true && !control.manualStop) {
        // Re-read from the DB: the in-memory row was fetched before setItemStatus stamped
        // download_started_at, and scheduleRetry re-stamps it per attempt.
        const row = this.db.getItem(item.id);
        const startedAt = Date.parse(row?.downloadStartedAt ?? "");
        const endedAt = Date.parse(row?.captureEndedAt ?? "");
        // The session ends when ffmpeg exits, not when finalize runs. The concat/remux -- and any
        // time the post-process gate spent waiting on a loaded box -- happened off air, so folding
        // it into the wall clock flagged complete short captures as truncated (measured: a median
        // of 507s of post-processing on the 1-core box). markCaptureEnded() stamps the end before
        // the fold-in starts, so it is already available here. Fall back to the old wall clock
        // only when no capture end was recorded, e.g. a plugin that produced MP4 directly.
        const captureWindow = Number.isFinite(startedAt) && Number.isFinite(endedAt) && endedAt > startedAt
          ? (endedAt - startedAt) / 1000 : undefined;
        const expectedSec = captureWindow ?? (Number.isFinite(startedAt) ? Math.max(0, (Date.now() - startedAt) / 1000) : 0);
        if (expectedSec >= 60) {
          try {
            const probe = await this.probeVideo(temporary);
            const actualSec = probe.duration;
            if (actualSec > 0 && actualSec < expectedSec * 0.8) {
              this.db.setItemMetadata(item.id, { truncated: true, expectedDurationSec: Math.round(expectedSec), actualDurationSec: Math.round(actualSec) });
              this.writeLog?.("warn", "download", `Live recording looks truncated: captured ${Math.round(actualSec)}s of a ${Math.round(expectedSec)}s session`, { itemId: item.id, expectedSec: Math.round(expectedSec), actualSec: Math.round(actualSec) });
              Object.assign(shortfall, { expectedSec, actualSec });
            }
          } catch { /* Best-effort: a failed probe must never fail the finalize. */ }
        }
      }

      // Video-track check: the wall-clock comparison above reads the container, and a live
      // capture's container duration is the *audio* track's length -- ffmpeg keeps encoding silence
      // after the picture stops, so a video track that died three minutes into a thirty-minute
      // broadcast still ships as a full-length MP4 and passes every gate above. Measuring the video
      // track itself is the only way to see it. Unlike the wall-clock check this one also runs on a
      // manual stop, because pressing stop does not make a frozen picture intentional. Best-effort
      // throughout: a failed probe must never fail the finalize.
      if (item.mediaType === "video" && item.metadata.live === true) {
        try {
          const tracks = await this.probeTracks(temporary);
          // Below two minutes the ratio says nothing useful: the video track legitimately starts a
          // moment after the audio one, so a short clip would read as truncated.
          if (tracks.container >= 120 && tracks.video > 0 && tracks.video < tracks.container * 0.9) {
            this.db.setItemMetadata(item.id, { videoTruncated: true, containerDurationSec: Math.round(tracks.container), videoTrackSec: Math.round(tracks.video) });
            this.writeLog?.("warn", "download", `Live recording keeps its picture for only ${Math.round(tracks.video)}s of ${Math.round(tracks.container)}s: the video track stopped while the audio kept recording`, { itemId: item.id, containerSec: Math.round(tracks.container), videoTrackSec: Math.round(tracks.video), videoFrames: tracks.frames });
            Object.assign(shortfall, { containerSec: tracks.container, videoSec: tracks.video });
          }
        } catch { /* Best-effort: a failed probe must never fail the finalize. */ }
      }

      const reason = shortfallReason(shortfall);
      if (reason) {
        this.db.setItemMetadata(item.id, { incomplete: true, incompleteReason: reason });
        this.writeLog?.("warn", "download", `Live recording filed as incomplete: ${reason}`, { itemId: item.id, shortfall: reason });
      }

      await this.withFinalizeLock(`output:${item.id}`, async () => {
        if (["cancel", "delete"].includes(control.action ?? "")) throw new Error("Download cancelled");
        const comparison = item.mediaType === "video" ? await this.checkVideoExcerpt(item, temporary, control) : undefined;
        if (["cancel", "delete"].includes(control.action ?? "")) throw new Error("Download cancelled");
        if (comparison?.original) {
          // An excerpt must never replace the full video, even at higher resolution,
          // and its publication date must not alter the original's date.
          fs.unlinkSync(temporary); temporary = "";
          this.db.markVideoExcerpt(item.id, comparison.original.id, checksum);
          this.writeLog?.("info", "download", "Excerpt already contained in a full video", {
            itemId: item.id, duplicateOf: comparison.original.id, ...comparison.match,
          });
          return;
        }
        const visual = await this.visualFingerprint(temporary, item.mediaType);
        const qualityScore = Math.max(item.qualityScore, visual?.qualityScore ?? 0);
        this.db.setDownloadFingerprint(item.id, visual?.hash, qualityScore);
        const duplicate = (item.identityKey ? this.db.findByIdentity(item.identityKey, item.id, item.performerId) : undefined)
          ?? this.db.findByChecksum(checksum, item.id, item.performerId)
          ?? (visual ? this.db.findVisualDuplicate(visual.hash, item.id, item.performerId, item.mediaType) : undefined);
        if (duplicate?.storagePath && fs.existsSync(path.join(this.mediaRoot, duplicate.storagePath))) {
          const canonicalDate = this.db.setCanonicalMediaDate(duplicate.id, item.publishedAt);
          if (qualityScore <= duplicate.qualityScore) {
            fs.unlinkSync(temporary); temporary = "";
            this.db.setCanonicalMediaDate(item.id, canonicalDate);
            if (duplicate.storagePath) await this.applyMediaDate(path.join(this.mediaRoot, duplicate.storagePath), duplicate.mediaType, canonicalDate);
            this.db.setItemStatus(item.id, "duplicate", { progress: 1, checksum, duplicateOf: duplicate.id });
            this.writeLog?.("info", "download", "Duplicate download discarded", { itemId: item.id, duplicateOf: duplicate.id, title: item.title });
            return;
          }
          this.db.setCanonicalMediaDate(item.id, canonicalDate);
          await this.applyMediaDate(temporary, item.mediaType, canonicalDate);
          const oldPath = duplicate.storagePath ? path.join(this.mediaRoot, duplicate.storagePath) : undefined;
          const finalPath = this.availableDestination(destination, item.id, oldPath);
          fs.renameSync(temporary, finalPath); temporary = "";
          if (oldPath && path.resolve(oldPath) !== path.resolve(finalPath) && fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
          const relativePath = path.relative(this.mediaRoot, finalPath);
          this.db.setItemStatus(item.id, "completed", { progress: 1, checksum, storagePath: relativePath });
          if (comparison) this.db.setVideoFingerprint(item.id, videoFileStamp(finalPath), comparison.fingerprint);
          this.writeLog?.("info", "download", "Higher-quality download stored", { itemId: item.id, replacedItemId: duplicate.id, storagePath: relativePath });
          this.db.supersedeDownload(duplicate.id, item.id);
          if (plugin.afterDownload) await plugin.afterDownload(this.plugins.context(item.pluginId), { absolutePath: finalPath, relativePath, mediaType: item.mediaType, checksumSha256: checksum });
          void Promise.resolve(this.onCompleted?.()).catch((error) => this.writeLog?.("warn", "library", "Library refresh after download failed", { error }));
          return;
        }
        const canonicalDate = this.db.setCanonicalMediaDate(item.id, item.publishedAt);
        await this.applyMediaDate(temporary, item.mediaType, canonicalDate);
        const finalPath = this.availableDestination(destination, item.id);
        fs.renameSync(temporary, finalPath); temporary = "";
        const relativePath = path.relative(this.mediaRoot, finalPath);
        this.db.setItemStatus(item.id, "completed", { progress: 1, checksum, storagePath: relativePath });
        if (comparison) this.db.setVideoFingerprint(item.id, videoFileStamp(finalPath), comparison.fingerprint);
        this.writeLog?.("info", "download", "Download completed", { itemId: item.id, storagePath: relativePath, mediaType: item.mediaType });
        // A capture that "succeeded" while its extractor kept complaining (403s on evicted
        // segments, invalid data) is the signature of a truncated recording -- surface it.
        if (control.lastOutput) this.writeLog?.("warn", "download", "Recording finished with extractor warnings", { itemId: item.id, output: control.lastOutput.slice(-500) });
        if (plugin.afterDownload) await plugin.afterDownload(this.plugins.context(item.pluginId), { absolutePath: finalPath, relativePath, mediaType: item.mediaType, checksumSha256: checksum });
        void Promise.resolve(this.onCompleted?.()).catch((error) => this.writeLog?.("warn", "library", "Library refresh after download failed", { error }));
      });
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error);
      // A user-issued stop must never turn into an automatic retry: the capture ended because
      // the user asked for it, so a failure while wrapping up is terminal (the parts stay in
      // staging for recovery, exactly like the recordingFinalize branch below).
      const manualStop = control.action === "stop";
      const parts = temporaryDirectory && path.join(temporaryDirectory, "live-parts");
      if (!["cancel", "delete"].includes(control.action ?? "") && parts && fs.existsSync(parts) && fs.readdirSync(parts).some((file) => file.endsWith(".ts") && fs.statSync(path.join(parts, file)).size > 0)) {
        preserveTemporary = true;
        if (control.action === "stop") control.action = undefined;
        message += ` Recording parts preserved at ${temporaryDirectory}; recover them before retrying.`;
      }
      // A failed post-processing step (remux / re-encode) must never throw the capture
      // away: prefer the finished MP4, but fall back to the TS capture. Before this
      // fallback existed a failed remux deleted the entire recording, because the
      // staging file is capture.ts while `temporary` points at the not-yet-written MP4.
      const capturePath = temporaryDirectory ? path.join(temporaryDirectory, "capture.ts") : "";
      let recoverySource = temporary && fs.existsSync(temporary)
        ? temporary
        : (capturePath && fs.existsSync(capturePath) && fs.statSync(capturePath).size > 0 ? capturePath : "");
      // A10: a segmented capture that died before finalize has no capture.ts yet, only
      // parts. Salvage them: folding the parts into one TS keeps the existing single-file
      // recovery flow working; if even that fold fails, the raw parts are moved below so
      // no recorded minute is ever thrown away.
      let strayParts: string[] = [];
      if (!recoverySource && isLiveRecording && !manualStop && !control.action && !control.paused && temporaryDirectory) {
        strayParts = captureSegmentFiles(temporaryDirectory, { skipEmpty: true });
        if (strayParts.length && !control.encoding) {
          try {
            const partBytes = strayParts.reduce((total, part) => total + fs.statSync(part).size, 0);
            if (strayParts.length === 1) {
              fs.renameSync(strayParts[0], capturePath);
            } else {
              const listPath = path.join(temporaryDirectory, "capture.concat.txt");
              fs.writeFileSync(listPath, strayParts.map((part) => `file '${part.replaceAll("'", "'\\''")}'`).join("\n") + "\n");
            await this.postProcessGate.run("Concat", () =>
              this.withPostProcessDeadline(control, partBytes, "Concat",
                () => this.runPostProcessCommand("ffmpeg", concatCaptureArgs(listPath, capturePath), temporaryDirectory, control)));
            }
            if (fs.existsSync(capturePath) && fs.statSync(capturePath).size > 0) {
              recoverySource = capturePath;
              strayParts = [];
            }
          } catch { /* the raw-parts fallback below still salvages the bytes */ }
        }
      }
      if (!control.action && !control.paused && recoverySource) {
        const partialBytes = fs.statSync(recoverySource).size;
        if (control.encoding || (isLiveRecording && partialBytes > 0)) {
          try {
            const recoveryDirectory = path.join(this.mediaRoot, ".recording-recovery", safeSegment(item.id));
            this.prepareOutputDirectory(recoveryDirectory);
            const recoveredMp4 = this.availableDestination(path.join(recoveryDirectory, "recovered.mp4"), item.id);
            try {
              // Prefer a real MP4 the recovery UI can play; the post-process gate keeps it off
              // live captures' CPUs. On a corrupt capture or a missing ffmpeg, fall back to moving
              // the raw TS under the recovered.mp4 name so the file is still listed and inspectable.
              await this.remuxCaptureToMp4(recoverySource, recoveredMp4, control);
            } catch {
              fs.renameSync(recoverySource, recoveredMp4);
            }
            // Probe for real: the sidecar drives the duration/resolution the Recovery page
            // shows, and hardcoding zeros there made every salvaged recording read as 0:00.
            const probe = await this.probeVideo(recoveredMp4);
            const sidecar = {
              itemId: item.id, title: item.title ?? item.id,
              performer: item.performerId ? this.db.getPerformer(item.performerId)?.name ?? "" : "",
              source: item.sourceId ? this.db.getSource(item.sourceId)?.domain ?? "" : "",
              duration: probe.duration, width: probe.width, height: probe.height, size: fs.statSync(recoveredMp4).size,
              recoveredAt: new Date().toISOString(), avsyncDelta: 0,
            };
            fs.writeFileSync(path.join(recoveryDirectory, "recovered.json"), JSON.stringify(sidecar, null, 2));
            temporary = "";
            message += ` Recording preserved for recovery at ${path.relative(this.mediaRoot, recoveredMp4)}.`;
          } catch {
            preserveTemporary = true;
            message += ` Recording preserved in staging at ${path.relative(this.mediaRoot, recoverySource)}; recover it before retrying.`;
          }
        }
      }
      if (!control.action && !control.paused && !recoverySource && strayParts.length) {
        // The fold above (parts -> capture.ts) can fail for reasons that say nothing about the
        // parts themselves -- most often the post-process slot was held through a load spike and
        // the deadline killed the fold. So salvage straight through the concat demuxer and give
        // the Recovery page a real MP4. Without this the bytes sat here as bare parts, and
        // `listRecovered()` (which only recognises recovered.mp4) never listed them at all.
        const recoveryDirectory = path.join(this.mediaRoot, ".recording-recovery", safeSegment(item.id));
        const partBytes = strayParts.reduce((total, part) => { try { return total + fs.statSync(part).size; } catch { return total; } }, 0);
        let salvaged = false;
        if (partBytes > 0) {
          try {
            this.prepareOutputDirectory(recoveryDirectory);
            const recoveredMp4 = this.availableDestination(path.join(recoveryDirectory, "recovered.mp4"), item.id);
            // Multi-part captures go through the concat demuxer directly: an intermediate folded
            // capture.ts would double the disk footprint of a multi-GB recording.
            const concatList = strayParts.length >= 2 && temporaryDirectory ? path.join(temporaryDirectory, "capture.concat.txt") : undefined;
            if (concatList) fs.writeFileSync(concatList, strayParts.map((part) => `file '${part.replaceAll("'", "'\\''")}'`).join("\n") + "\n");
            // Suspend the download stall timer for the rest of this attempt: the salvage is
            // concluding work and must not be mistaken for a stalled capture.
            control.encoding = true;
            await this.remuxCaptureToMp4(concatList ?? strayParts[0], recoveredMp4, control, concatList, partBytes);
            const probe = await this.probeVideo(recoveredMp4);
            fs.writeFileSync(path.join(recoveryDirectory, "recovered.json"), JSON.stringify({
              itemId: item.id, title: item.title ?? item.id,
              performer: item.performerId ? this.db.getPerformer(item.performerId)?.name ?? "" : "",
              source: item.sourceId ? this.db.getSource(item.sourceId)?.domain ?? "" : "",
              duration: probe.duration, width: probe.width, height: probe.height,
              size: fs.statSync(recoveredMp4).size, recoveredAt: new Date().toISOString(), avsyncDelta: 0,
            }, null, 2));
            try { await this.ensureRecoveredPoster(item.id, recoveredMp4); } catch { /* Poster is optional. */ }
            for (const part of strayParts) { try { fs.unlinkSync(part); } catch { /* a leftover part is harmless; the next rescue run removes it */ } }
            temporary = "";
            message += ` Recording preserved for recovery at ${path.relative(this.mediaRoot, recoveredMp4)}.`;
            salvaged = true;
          } catch { /* fall through to the raw-parts fallback below */ }
        }
        if (!salvaged) {
          // Truly un-remuxable parts: keep the bytes and record what was saved, so no recorded
          // minute is ever deleted with the staging directory. The Recovery page cannot list
          // these (there is no recovered.mp4); `cleanup-residual-ts` folds them later.
          try {
            this.prepareOutputDirectory(recoveryDirectory);
            const saved: string[] = [];
            for (const part of strayParts) {
              const target = this.availableDestination(path.join(recoveryDirectory, path.basename(part)), item.id);
              fs.renameSync(part, target);
              saved.push(path.basename(target));
            }
            temporary = "";
            fs.writeFileSync(path.join(recoveryDirectory, "recovered.parts.json"), JSON.stringify({ itemId: item.id, title: item.title ?? item.id, parts: saved }, null, 2));
            message += ` ${saved.length} raw capture part(s) preserved for recovery.`;
            this.writeLog?.("warn", "download", "Recording parts kept raw; run the residual recovery pass to fold them", { itemId: item.id, parts: saved.length });
          } catch {
            preserveTemporary = true;
            message += " Raw capture parts preserved in staging; recover them before retrying.";
          }
        }
      }
      if (control.preempted && control.action === "stop") {
        // Not a user action: keep the room eligible for a new session once a slot is free.
        this.db.setItemStatus(item.id, "failed", { error: "Stopped for a higher-priority performer" });
        this.writeLog?.("info", "download", "Recording stopped for a higher-priority performer", { itemId: item.id, title: item.title });
      } else if (control.action) {
        if (control.action !== "delete") this.db.setItemStatus(item.id, "cancelled", { error: null });
        this.writeLog?.("info", "download", control.action === "stop" ? "Recording stopped" : "Download cancelled", { itemId: item.id, title: item.title });
      } else if (control.paused) {
        this.db.setItemStatus(item.id, "paused", { error: null });
      } else if (recordingFinalize || (manualStop && isLiveRecording)) {
        // The capture already ended (user stop, or the stream going offline) and only
        // the post-processing failed. Retrying would silently restart a recording the
        // user asked to stop, so report the failure once instead.
        this.db.setItemStatus(item.id, "failed", { error: message });
        this.writeLog?.("error", "download", "Live recording could not be finalized after the capture ended", { itemId: item.id, title: item.title, error: message });
      } else {
        // Keep the underlying command output: without it a stall is undiagnosable
        // (the real ffmpeg/yt-dlp error is the only clue to what went wrong).
        if (control.stalled) message = `Download timed out (no progress received within the configured stall timeout). Underlying output: ${message.slice(0, 800)}`;
        const disposition = this.handleFailure(item.id, message, control);
        // A9/A10: a scheduled retry must find its resume point in staging -- the partial
        // fetch file / yt-dlp .part for downloads, the recorded capture segments for a
        // live capture (the next attempt appends at the next segment number). A retry
        // that finds nothing to resume simply starts from a clean directory.
        if (disposition === "retry") preserveTemporary = true;
      }
    } finally {
      if (stallTimer) clearInterval(stallTimer);
      avWatcher?.dispose();
      if (temporaryDirectory && !preserveTemporary) fs.rmSync(temporaryDirectory, { recursive: true, force: true });
      if (control.action === "delete") { this.noteOrphanedRecovery(item.id); this.db.deleteItem(item.id); }
    }
  }

  /** Schedule a retry or mark the item failed. Returns which branch was taken so the caller
   *  can keep the staging directory alive for a retry (A9: the partial file is the resume point). */
  private handleFailure(itemId: string, message: string, control: ActiveDownload): "retry" | "failed" {
    const settings = this.db.getSettings();
    const live = control.live === true;
    const attempts = (this.db.getItem(itemId)?.attempts ?? 0) + 1;
    // Tell the live-cam layer on *every* live failure, not only once the retries are exhausted.
    // The watcher queued this capture from a cached "online" verdict, and that verdict has just
    // been contradicted, so the cache has to go now: the next poll must ask the provider instead
    // of replaying a stale answer and queueing the same doomed capture again. For a message the
    // provider uses to say "offline" it also suppresses re-queueing for ten minutes.
    if (live && this.onLiveFailure) {
      const failed = this.db.getItem(itemId);
      if (failed) this.onLiveFailure(failed, message);
    }
    const plan = failureRetryPlan(message, attempts, {
      live,
      maxAttempts: Math.max(0, Number(settings.downloadRetryAttempts ?? 5)),
      baseSeconds: Math.max(1, Number(settings.downloadRetryBaseSeconds ?? 30)),
    });
    // A deterministic HTTP failure (gone media, or a forbidden URL that already survived one
    // retry) must not burn the whole exponential-backoff schedule: fail it now so the slot
    // frees up. A live capture never enters this branch at all (see failureRetryPlan).
    if (plan.retry) {
      const delay = plan.delaySeconds * 1000;
      const jitter = Math.floor(Math.random() * Math.min(delay, 30_000));
      const nextRetryAt = new Date(Date.now() + delay + jitter).toISOString();
      this.db.scheduleRetry(itemId, message, attempts, nextRetryAt);
      this.writeLog?.("warn", "download", "Download failed, scheduling automatic retry", { itemId, attempt: attempts, maxAttempts: settings.downloadRetryAttempts, nextRetryAt, error: message });
      return "retry";
    } else {
      const status = httpStatusFromError(message);
      this.db.setItemStatus(itemId, "failed", { error: message });
      if (live) {
        // The broadcast is left to the watcher from here: the item is finished, its slot is
        // released, and nothing of the recording pool waits on this room any more.
        this.writeLog?.("warn", "download", "Live capture gave up; the room goes back to the liveness watcher", { itemId: itemId, attempts, offlineConfirmed: isOfflineConfirmedError(message), error: message });
      } else if (status !== undefined && retryDisposition(message, attempts) === "permanent") {
        this.writeLog?.("error", "download", "Download failed permanently: the source returned an unrecoverable HTTP status", { itemId, attempts, status, error: message });
      } else {
        this.writeLog?.("error", "download", "Download failed permanently after exhausting retries", { itemId, attempts, error: message });
      }
      return "failed";
    }
  }

  private cleanupStaleDownloads(protectedDirs: Set<string> = new Set()) {
    try {
      const root = this.downloadsRoot;
      if (!fs.existsSync(root)) return;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (this.active.has(entry.name)) continue;
        // A9: a queued item with a staging directory is a scheduled retry waiting for its
        // slot; the directory holds the partial file that retry will resume from.
        const staged = this.db.getItem(entry.name);
        if (staged?.status === "queued") continue;
        const full = path.resolve(root, entry.name);
        if (protectedDirs.has(full)) continue;
        // Deletion used to be unconditional (A10), which threw away recordings a restart
        // had interrupted mid-write. Directories that actually hold media are moved to the
        // recovery area instead; scaffolding without media is still just removed.
        if (this.containsMedia(full)) this.moveToRecovery(full, entry.name);
        else fs.rmSync(full, { recursive: true, force: true });
      }
    } catch { /* Best-effort startup cleanup; never blocks startup. */ }
  }

  private containsMedia(directory: string): boolean {
    try {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        // The recorder wrapper keeps its segments in a live-parts/ subdirectory. A directory that
        // holds them is a recording in progress, not scaffolding: treating it as empty deleted
        // what had already been captured on the next restart, right after the failure message
        // promised the parts were preserved.
        if (entry.isDirectory() && entry.name === "live-parts") {
          if (sumFiles(path.join(directory, entry.name)) > 0) return true;
          continue;
        }
        if (!entry.isFile()) continue;
        if (!MEDIA_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
        try { if (fs.statSync(path.join(directory, entry.name)).size > 0) return true; } catch { /* vanished mid-scan */ }
      }
    } catch { /* unreadable: treat as no media */ }
    return false;
  }

  private moveToRecovery(source: string, name: string) {
    const target = path.join(this.recoveryRoot, `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    try {
      this.prepareOutputDirectory(this.recoveryRoot);
      fs.renameSync(source, target);
      this.writeLog?.("warn", "download", "Moved a stale recording from the staging area to recovery", { directory: name });
      this.enforceRecoveryCap();
    } catch (error) {
      // Same mount, so rename should not fail; leave the directory in place rather than
      // deleting data the move could have saved.
      this.writeLog?.("warn", "download", "Could not move a stale recording to recovery; left in place", { directory: name, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private enforceRecoveryCap() {
    try {
      const entries = fs.readdirSync(this.recoveryRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => {
          const full = path.join(this.recoveryRoot, entry.name);
          return { full, mtime: fs.statSync(full).mtimeMs, bytes: this.directoryBytes(full) };
        });
      let bytes = entries.reduce((total, entry) => total + entry.bytes, 0);
      entries.sort((left, right) => left.mtime - right.mtime);
      while (entries.length > RECOVERY_MAX_ENTRIES || (bytes > RECOVERY_MAX_BYTES && entries.length > 0)) {
        const oldest = entries.shift()!;
        try {
          fs.rmSync(oldest.full, { recursive: true, force: true });
          bytes -= oldest.bytes;
          this.writeLog?.("warn", "download", "Recovery area is over its cap; evicted the oldest rescued directory", { directory: path.basename(oldest.full) });
        } catch { break; }
      }
    } catch { /* best-effort */ }
  }

  private get downloadsRoot() { return path.join(this.mediaRoot, ".downloads"); }

  private async checkVideoExcerpt(item: DownloadItem, file: string, control: ActiveDownload) {
    const controller = new AbortController(); control.abort = controller; control.matching = true;
    const timer = setTimeout(() => controller.abort(), 120_000); timer.unref();
    let fingerprint: VideoFingerprint | undefined;
    try {
      this.writeLog?.("info", "download", "Checking video for an already stored full version", { itemId: item.id });
      fingerprint = await fingerprintVideo(file, controller.signal);
      if (!fingerprint || !canMatchVideoExcerpt(fingerprint)) return { fingerprint };
      for (const original of this.db.completedVideos(item.performerId, item.id)) {
        controller.signal.throwIfAborted();
        const root = path.resolve(this.mediaRoot);
        const originalFile = path.resolve(root, original.storagePath!);
        if (!originalFile.startsWith(`${root}${path.sep}`)) continue;
        try {
          const stamp = videoFileStamp(originalFile);
          let full = this.db.getVideoFingerprint(original.id, stamp);
          if (full === undefined) {
            full = await fingerprintVideo(originalFile, controller.signal) ?? null;
            if (videoFileStamp(originalFile) !== stamp) continue;
            this.db.setVideoFingerprint(original.id, stamp, full ?? undefined);
          }
          if (!full) continue;
          const match = await verifyVideoContainment(file, fingerprint, originalFile, full, controller.signal);
          if (match && videoFileStamp(originalFile) === stamp && this.db.getItem(original.id)?.status === "completed") {
            return { fingerprint, original, match };
          }
        } catch (error) {
          if (controller.signal.aborted) throw error;
          // Missing files, unsupported codecs or stale cache entries cannot
          // justify discarding the new video.
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return { fingerprint };
    } catch (error) {
      this.writeLog?.("warn", "download", "Video comparison unavailable; keeping the downloaded video", { itemId: item.id, error: error instanceof Error ? error.message : String(error) });
      return fingerprint ? { fingerprint } : undefined;
    } finally {
      clearTimeout(timer); control.matching = false;
      if (control.abort === controller) control.abort = undefined;
    }
  }

  private prepareOutputDirectory(directory: string) {
    const root = path.resolve(this.mediaRoot); const relative = path.relative(root, directory);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Output path must stay inside the media volume");
    let current = root;
    for (const part of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      try { fs.mkdirSync(current); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Output folders must be real directories, not symbolic links");
    }
  }

  private availableDestination(destination: string, itemId: string, replacedPath?: string) {
    this.prepareOutputDirectory(path.dirname(destination));
    let candidate = destination; let suffix = 0;
    while (fs.existsSync(candidate) && path.resolve(candidate) !== path.resolve(replacedPath ?? "")) {
      suffix++;
      candidate = path.join(path.dirname(destination), `${path.parse(destination).name}-${itemId.slice(-6)}${suffix > 1 ? `-${suffix}` : ""}${path.extname(destination)}`);
    }
    return candidate;
  }

  private signal(control: ActiveDownload, signal: NodeJS.Signals) {
    const child = control.child; if (!child?.pid) return;
    if (process.platform !== "win32") {
      try { process.kill(-child.pid, signal); return; } catch { /* Fall back to the direct child. */ }
    }
    // Windows only maps SIGTERM/SIGKILL/SIGINT to a process kill and throws
    // ERR_UNKNOWN_SIGNAL for the rest, so an unsupported signal must not abort the
    // caller mid-stop (SIGCONT/SIGSTOP simply have no equivalent on Windows).
    try { child.kill(signal); } catch { /* Signal unsupported on this platform. */ }
  }

  private async priorityWrapper(level?: CommandPriority): Promise<string[] | undefined> {
    if (!level) return undefined;
    // A machine without nice/ionice must not fail every download: skip the wrapper instead.
    return (await this.lowPrioritySupported()) ? COMMAND_PRIORITY_WRAPPER[level] : undefined;
  }

  private async runCommandDownload(command: string, args: string[], outputDirectory: string, expectedBytes: number | undefined, reportProgress: (progress?: number, downloadedBytes?: number, force?: boolean) => void, control: ActiveDownload, onStderr?: (text: string) => void, requireSuccessfulExit = false, options?: { priority?: CommandPriority; env?: NodeJS.ProcessEnv }): Promise<void> {
    const wrapper = await this.priorityWrapper(options?.priority);
    return new Promise((resolve, reject) => {
      // Memory guard for live recordings on small VPS: cap yt-dlp fragment concurrency
      // and buffer so a single download cannot balloon the cgroup and trip OOM.
      const effectiveArgs = command === "yt-dlp"
        ? [...args, "--concurrent-fragments", "1", "--buffer-size", "4M"]
        : args;
      // Post-process commands may be deprioritized so live captures keep the CPU. nice(1)
      // and ionice(1) exec() into the target binary, so the spawned PID is still the child
      // we signal -- pause/stop/kill semantics are unchanged by the wrapper.
      let spawnCommand = command;
      let spawnArgs = effectiveArgs;
      if (wrapper) {
        spawnCommand = "nice";
        spawnArgs = [...wrapper, command, ...effectiveArgs];
      }
      const child = spawn(spawnCommand, spawnArgs, { stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", env: options?.env });
      control.child = child;
      control.closed = new Promise<void>((resolve) => child.once("close", resolve));
      if (control.paused) this.signal(control, "SIGSTOP");
      if (control.action) this.signal(control, control.action === "stop" ? "SIGINT" : "SIGTERM");
      let output = ""; let progressOutput = ""; let settled = false;
      const remember = (chunk: Buffer) => {
        const text = chunk.toString("utf8"); output = `${output}${text}`.slice(-8_000); progressOutput = `${progressOutput}${text}`.replaceAll("\r", "\n").slice(-2_000);
        onStderr?.(text);
        const matches = [...progressOutput.matchAll(/(?:easyx-progress:\s*)?(\d{1,3}(?:\.\d+)?)%/gi)];
        const percentage = Number(matches.at(-1)?.[1]);
        if (Number.isFinite(percentage)) reportProgress(percentage / 100);
        const byteMatches = [...progressOutput.matchAll(/easyx-bytes:(\d+):(\d+)/gi)];
        const downloadedBytes = Number(byteMatches.at(-1)?.[1]); const expectedBytes = Number(byteMatches.at(-1)?.[2]);
        if (Number.isFinite(downloadedBytes) && downloadedBytes > 0) reportProgress(expectedBytes > 0 ? downloadedBytes / expectedBytes : undefined, downloadedBytes);
      };
      child.stdout.on("data", remember); child.stderr.on("data", remember);
      // Command extractors report progress on stdout; this poll is only a fallback for
      // silent ones, so a 1.5s cadence is plenty and keeps the directory scan cheap (A2).
      // Received bytes, not directory bytes: a segmented capture's folded/remuxed copies
      // live in the same directory as its parts, and counting both inflated the size shown
      // for a live recording (A11).
      const poll = setInterval(() => {
        const downloadedBytes = receivedBytes(outputDirectory);
        if (downloadedBytes > 0) reportProgress(expectedBytes ? downloadedBytes / expectedBytes : undefined, downloadedBytes);
      }, 1500); poll.unref();
      const finish = (error?: Error) => { if (settled) return; settled = true; clearInterval(poll); error ? reject(error) : resolve(); };
      child.once("error", (error) => finish(error));
      child.once("close", (code) => {
        control.child = undefined;
        // Keep the extractor's own words around even on success: a truncated live capture
        // exits 0 with the whole story ("403 Forbidden", "Invalid data") in its stderr.
        control.lastOutput = output.trim();
        if (code === 0 || (!requireSuccessfulExit && control.action === "stop" && receivedBytes(outputDirectory) > 0)) finish();
        else finish(new Error(`${command} exited with code ${code}: ${output.trim() || "no error output"}`));
      });
    });
  }

  // Size of a staging directory, one level deep: command extractors write flat into their
  // output directory, so no walk here ever needs to recurse (A2). This is the FLAT total,
  // derived copies included, because the recovery cap must account for every byte a rescued
  // directory actually occupies -- the progress poll reports `receivedBytes` instead (A11).
  /**
   * End a live recording once it reaches the configured duration or size, saving it and letting
   * the room stay eligible so the next check starts a new video. This is "Stop and save", not cancel.
   */
  private watchSegmentLimits(item: DownloadItem, control: ActiveDownload, directory: string, limits: ReturnType<typeof segmentLimits>) {
    const maxMs = limits.segmentMaxMinutes * 60_000; const maxBytes = limits.segmentMaxMegabytes * 1024 * 1024;
    if (!maxMs && !maxBytes) return undefined;
    const started = Date.now();
    const timer = setInterval(() => {
      if (control.action || control.paused || control.encoding) return;
      const reason = maxMs && Date.now() - started >= maxMs ? "duration" : maxBytes && this.directoryBytes(directory) >= maxBytes ? "size" : undefined;
      if (!reason) return;
      this.writeLog?.("info", "download", "Recording reached its segment limit; saving it and starting a new video", { itemId: item.id, title: item.title, reason });
      try { this.stopRecording(item.id); } catch { /* already finishing */ }
    }, 5000);
    timer.unref();
    return timer;
  }

  private directoryBytes(directory: string): number {
    try {
      return fs.readdirSync(directory, { withFileTypes: true }).reduce((total, entry) => {
        const target = path.join(directory, entry.name);
        if (!entry.isFile()) return total;
        try { return total + fs.statSync(target).size; } catch { return total; }
      }, 0);
    } catch { return 0; }
  }

  private hashFile(file: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = createHash("sha256"); const stream = fs.createReadStream(file);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.once("error", reject); stream.once("end", () => resolve(hash.digest("hex")));
    });
  }

  private async visualFingerprint(file: string, mediaType: string): Promise<{ hash: string; qualityScore: number } | undefined> {
    if (mediaType !== "image") return undefined;
    try {
      const probe = await this.capture("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", file]);
      const stream = (JSON.parse(probe.stdout.toString("utf8")) as { streams?: Array<{ width?: number; height?: number }> }).streams?.[0];
      const width = Number(stream?.width ?? 0); const height = Number(stream?.height ?? 0);
      const pixels = await this.capture("ffmpeg", ["-v", "error", "-i", file, "-vf", "scale=8:8:force_original_aspect_ratio=decrease,pad=8:8:(ow-iw)/2:(oh-ih)/2:black,format=gray", "-frames:v", "1", "-f", "rawvideo", "pipe:1"]);
      if (pixels.stdout.length < 64) return undefined;
      const values = [...pixels.stdout.subarray(0, 64)];
      if (Math.max(...values) - Math.min(...values) < 10) return undefined;
      const average = values.reduce((sum, value) => sum + value, 0) / values.length;
      let hash = "";
      for (let index = 0; index < 64; index += 4) {
        let nibble = 0;
        for (let bit = 0; bit < 4; bit += 1) if (values[index + bit] >= average) nibble |= 1 << (3 - bit);
        hash += nibble.toString(16);
      }
      return { hash, qualityScore: width > 0 && height > 0 ? width * height : 0 };
    } catch { return undefined; }
  }

  private async applyMediaDate(file: string, mediaType: string, publishedAt?: string) {
    const normalized = validMediaDate(publishedAt);
    if (!normalized || !fs.existsSync(file)) return;
    const date = new Date(normalized);
    if (mediaType === "image") {
      // Embed the canonical date in EXIF too; the filesystem mtime below is the fallback.
      const exifDate = date.toISOString().slice(0, 19).replace(/-/g, ":").replace("T", " ");
      try { await this.capture("exiftool", ["-overwrite_original", `-DateTimeOriginal=${exifDate}`, `-CreateDate=${exifDate}`, `-ModifyDate=${exifDate}`, `-XMP:DateCreated=${date.toISOString()}`, file]); } catch { /* Filesystem date still preserves the canonical date. */ }
    }
    // Videos keep their container untouched: a `-c copy` remux of a multi-GB capture is a full
    // read+write that fights live recordings for I/O on small hosts. The on-disk mtime already
    // pins the canonical date the library view sorts by, so the ffmpeg rewrite is unnecessary.
    fs.utimesSync(file, date, date);
  }

  async applyStoredMediaDates(itemIds: string[]) {
    for (const itemId of [...new Set(itemIds)]) {
      const item = this.db.getItem(itemId);
      if (!item?.storagePath || item.status !== "completed") continue;
      await this.withFinalizeLock(`output:${itemId}`, () => this.applyMediaDate(path.join(this.mediaRoot, item.storagePath!), item.mediaType, item.publishedAt));
    }
  }

  private capture(command: string, args: string[]): Promise<{ stdout: Buffer; stderr: Buffer }> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
      const stdout: Buffer[] = []; const stderr: Buffer[] = [];
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`${command} timed out`)); }, 120_000); timer.unref();
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk)); child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code) => { clearTimeout(timer); code === 0 ? resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }) : reject(new Error(`${command} exited with code ${code}: ${Buffer.concat(stderr).toString("utf8").trim()}`)); });
    });
  }

  /**
   * Post-process commands (concat / remux / re-encode) run at the lowest CPU and I/O
   * priority: the capture that just finished must never compete with the live captures
   * still on the air, and an idle machine simply runs the job at full speed anyway. The
   * support probe runs once; a system without nice/ionice falls back to normal priority
   * instead of failing every remux.
   */
  private async lowPrioritySupported(): Promise<boolean> {
    if (this.lowPrioritySupport !== undefined) return this.lowPrioritySupport;
    if (process.platform !== "linux") {
      this.lowPrioritySupport = false;
    } else {
      try {
        await this.capture("nice", ["-n", "19", "true"]);
        this.lowPrioritySupport = true;
      } catch {
        this.writeLog?.("warn", "download", "nice/ionice unavailable; post-processing runs at normal priority");
        this.lowPrioritySupport = false;
      }
    }
    return this.lowPrioritySupport;
  }

  private async runPostProcessCommand(command: string, args: string[], outputDirectory: string, control: ActiveDownload, onStderr?: (text: string) => void): Promise<void> {
    return this.runCommandDownload(command, args, outputDirectory, undefined, () => {}, control, onStderr, false, { priority: "idle" });
  }

  private async withFinalizeLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.finalizers.get(key) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const settled = result.then(() => undefined, () => undefined);
    this.finalizers.set(key, settled);
    try { return await result; }
      finally { if (this.finalizers.get(key) === settled) this.finalizers.delete(key); }
  }

  // --- Residual TS recovery (Recovery page) ---------------------------------

  /** Recovered recordings live here, outside the library, until the user archives them. */
  private get recoveryRoot() { return path.join(this.mediaRoot, ".recording-recovery"); }

  recoveredStreamPath(itemId: string): string | null {
    const file = path.join(this.recoveryRoot, safeSegment(itemId), "recovered.mp4");
    return fs.existsSync(file) && fs.statSync(file).size > 0 ? file : null;
  }
  recoveredPosterPath(itemId: string): string | null {
    const file = path.join(this.recoveryRoot, safeSegment(itemId), "recovered.poster.jpg");
    return fs.existsSync(file) && fs.statSync(file).size > 0 ? file : null;
  }

  /**
   * Run a post-processing step under its own deadline. The download stall timer is suspended
   * while `control.encoding` is set (see `stalledDownload`), so this deadline is what keeps a
   * genuinely hung ffmpeg from blocking the queue forever.
   */
  private async withPostProcessDeadline<T>(control: ActiveDownload, inputBytes: number, label: string, run: () => Promise<T>): Promise<T> {
    const budgetMs = postProcessDeadlineMs(inputBytes);
    let expired = false;
    const deadline = setTimeout(() => { expired = true; this.signal(control, "SIGKILL"); }, budgetMs);
    deadline.unref();
    try {
      return await run();
    } catch (error) {
      // Replace the opaque "exited with code null" (SIGKILL leaves no exit code).
      if (expired) throw new Error(`${label} timed out after ${Math.round(budgetMs / 1000)}s; the capture is preserved for recovery`);
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  }

  /** Remux a live MPEG-TS capture into an MP4, shifting the audio by the measured A/V skew.
   *  `concatList` (A10 segmented-capture rescue) swaps the single-file input for the concat
   *  demuxer, so every part is remuxed in one pass without an intermediate folded capture.ts. */
  private async remuxCaptureToMp4(tsPath: string, mp4Staging: string, control: ActiveDownload, concatList?: string, inputBytes?: number): Promise<number> {
    const sidecarShift = readAvSyncSidecar(tsPath + ".avsync.json");
    let audioShift = sidecarShift ?? 0;
    // A single-input capture never had two live edges, so it never acquired an offset: the two
    // renditions' first samples simply sit where their segments started, which on a 30s capture
    // matched the segments' PROGRAM-DATE-TIME difference to within one frame. The start_time
    // fallback below must not run on one -- there it would shift a track that was already aligned,
    // which is worse than doing nothing.
    const singleInputCapture = fs.existsSync(path.join(path.dirname(tsPath), SINGLE_INPUT_MARKER));
    // `audioCodec` decides whether the audio can be copied instead of re-encoded, so it is read
    // even when a sidecar already settled the offset.
    let audioCodec: string | undefined;
    if (audioShift === 0) {
      try {
        const probe = await this.capture("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,start_time", "-of", "json", tsPath]);
        const parsed = JSON.parse(probe.stdout.toString("utf8")) as { streams?: Array<{ codec_type?: string; codec_name?: string; start_time?: string }> };
        let videoStart: number | undefined;
        let audioStart: number | undefined;
        for (const stream of parsed.streams ?? []) {
          if (stream.codec_type === "video" && videoStart === undefined) videoStart = Number(stream.start_time ?? 0) || 0;
          if (stream.codec_type === "audio" && audioStart === undefined) {
            audioStart = Number(stream.start_time ?? 0) || 0;
            audioCodec = stream.codec_name;
          }
        }
        // The start_time comparison is only a fallback for a capture that was never measured: a
        // sidecar saying "no offset" is a measurement, and second-guessing it here would shift a
        // track that was already aligned.
        if (!singleInputCapture && sidecarShift === undefined && videoStart !== undefined && audioStart !== undefined) {
          // Only correct a clear, sane skew: tiny deltas are measurement noise,
          // and huge deltas would indicate something other than a sync issue.
          const delta = videoStart - audioStart;
          if (Math.abs(delta) > 0.15 && Math.abs(delta) <= 30) audioShift = delta;
        }
      } catch { /* Probe failed: keep the audio unshifted (previous behaviour). */ }
    }
    // `+faststart` rewrites the whole file after the muxer has written it, so this step takes
    // minutes on a multi-GB capture and must not read as a stalled download.
    let captureBytes = 0;
    if (inputBytes !== undefined) captureBytes = inputBytes;
    else { try { captureBytes = fs.statSync(tsPath).size; } catch { /* keep 0 */ } }
    // The gate also covers the recovery path below: a rescue remux must not fight live
    // captures either, and the deadline only starts once a slot is actually granted.
    await this.postProcessGate.run("Remux", () =>
      this.withPostProcessDeadline(control, captureBytes, "Remux", () => this.runPostProcessCommand("ffmpeg",
        remuxCaptureArgs({ tsPath, concatList, output: mp4Staging, audioShift, audioCodec }),
        path.dirname(mp4Staging), control)));
    if (control.action === "cancel" || control.action === "delete") throw new Error("Remux cancelled");
    if (!fs.existsSync(mp4Staging) || !fs.statSync(mp4Staging).size) throw new Error("Remux to MP4 produced no output");
    return audioShift;
  }

  /** Single-file capture candidates only; segmented (A10) captures are folded at remux time. */
  private findNamedCapture(dir: string): string | undefined {
    for (const candidate of ["capture.ts", "capture.mkv", "capture.mp4"]) {
      const candidatePath = path.join(dir, candidate);
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).size > 0) return candidatePath;
    }
    return undefined;
  }

  /** Last-resort capture candidate: any non-empty .ts that is neither named nor a segment part. */
  private findLooseCapture(dir: string): string | undefined {
    try {
      const ts = fs.readdirSync(dir)
        .filter((file) => file.endsWith(".ts") && !CAPTURE_SEGMENT_PATTERN.test(file) && fs.statSync(path.join(dir, file)).size > 0)
        .sort();
      return ts.length ? path.join(dir, ts[0]) : undefined;
    } catch { return undefined; }
  }

  private async isPlayableCapture(tsPath: string): Promise<boolean> {
    try {
      const probe = await this.capture("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", tsPath]);
      const parsed = JSON.parse(probe.stdout.toString("utf8")) as { streams?: Array<{ codec_type?: string }> };
      return (parsed.streams ?? []).some((stream) => stream.codec_type === "video" || stream.codec_type === "audio");
    } catch { return false; }
  }

  private async probeVideo(file: string): Promise<{ duration: number; width: number; height: number }> {
    try {
      const probe = await this.capture("ffprobe", ["-v", "error", "-show_entries", "stream=duration,width,height", "-of", "json", file]);
      const parsed = JSON.parse(probe.stdout.toString("utf8")) as { streams?: Array<{ duration?: string; width?: number; height?: number }> };
      const video = parsed.streams?.find((stream) => stream.width);
      let duration = 0;
      for (const stream of parsed.streams ?? []) if (stream.duration) duration = Number(stream.duration) || duration;
      return { duration, width: video?.width ?? 0, height: video?.height ?? 0 };
    } catch { return { duration: 0, width: 0, height: 0 }; }
  }

  /**
   * Track-level probe. `probeVideo` reports the container duration, and for a live capture that
   * number comes from whichever track is longest -- the audio, in practice. It stays honest even
   * when the picture stopped minutes earlier: ffmpeg keeps encoding silence while the video
   * decoder starves, so the finished MP4 declares the whole session and every duration-based gate
   * above accepts it. Only the video track's own length exposes the fault.
   */
  private async probeTracks(file: string): Promise<{ container: number; video: number; frames: number }> {
    try {
      const probe = await this.capture("ffprobe", ["-v", "error", "-show_entries",
        "format=duration:stream=codec_type,duration,nb_frames,avg_frame_rate", "-of", "json", file]);
      const parsed = JSON.parse(probe.stdout.toString("utf8")) as {
        format?: { duration?: string };
        streams?: Array<{ codec_type?: string; duration?: string; nb_frames?: string; avg_frame_rate?: string }>;
      };
      const video = (parsed.streams ?? []).find((stream) => stream.codec_type === "video");
      const frames = Number(video?.nb_frames ?? 0) || 0;
      let videoSeconds = Number(video?.duration ?? 0) || 0;
      // Some containers omit a stream's own duration, and the frame count over the frame rate says
      // the same thing: a track whose samples never arrived reports neither, which reads as 0.
      if (videoSeconds <= 0 && frames > 0) {
        const [numerator, denominator] = String(video?.avg_frame_rate ?? "").split("/").map(Number);
        if (Number.isFinite(numerator) && Number.isFinite(denominator) && denominator > 0) videoSeconds = frames / (numerator / denominator);
      }
      return { container: Number(parsed.format?.duration ?? 0) || 0, video: videoSeconds, frames };
    } catch { return { container: 0, video: 0, frames: 0 }; }
  }

  /**
   * Decode-depth playability. `isPlayableCapture` only asks whether a stream is *declared*, and a
   * corrupted container answers that question happily, so this one decodes the first frame of each
   * track and reads a decoder error as unplayable. `-xerror` turns the first decoder error into a
   * non-zero exit instead of letting ffmpeg limp to the end and report success. It gates deletions,
   * so it fails closed: an exception anywhere means "unplayable".
   */
  private async isPlayableMedia(file: string): Promise<boolean> {
    try { if (!fs.existsSync(file) || fs.statSync(file).size <= 0) return false; } catch { return false; }
    let hasVideo = false; let hasAudio = false;
    try {
      const probe = await this.capture("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "json", file]);
      for (const stream of (JSON.parse(probe.stdout.toString("utf8")) as { streams?: Array<{ codec_type?: string }> }).streams ?? []) {
        if (stream.codec_type === "video") hasVideo = true;
        if (stream.codec_type === "audio") hasAudio = true;
      }
    } catch { return false; }
    if (!hasVideo && !hasAudio) return false;
    const decodes = async (args: string[]) => {
      try { await this.capture("ffmpeg", ["-v", "error", "-xerror", "-i", file, ...args, "-f", "null", "-"]); return true; }
      catch { return false; }
    };
    // Either track decoding is enough to call the file watchable: a silent recording and a
    // picture-only recording are both legitimate.
    if (hasVideo && await decodes(["-map", "0:v:0", "-frames:v", "1"])) return true;
    if (hasAudio && await decodes(["-map", "0:a:0", "-frames:a", "1"])) return true;
    return false;
  }

  /**
   * Drop a `recovered.mp4` that nothing can open, keeping whatever an earlier salvage left beside
   * it: raw capture parts in the same folder may still be rescuable, and once the broken MP4 is
   * gone the next pass picks them up and folds them. The folder itself only goes when it is empty.
   */
  private discardUnplayableRecovered(directory: string): boolean {
    for (const name of ["recovered.mp4", "recovered.json", "recovered.poster.jpg"]) {
      try { fs.unlinkSync(path.join(directory, name)); } catch { /* already gone, or not ours to remove */ }
    }
    try { if (!fs.readdirSync(directory).length) fs.rmSync(directory, { recursive: true, force: true }); } catch { /* best-effort */ }
    // Report from the filesystem rather than from "the unlink did not throw": a folder the server
    // user cannot write to (wrong owner, read-only volume) must come back as a failure, not as a
    // deletion that never happened.
    return !fs.existsSync(path.join(directory, "recovered.mp4"));
  }

  async ensureRecoveredPoster(itemId: string, mp4?: string): Promise<string | null> {
    const dir = path.join(this.recoveryRoot, safeSegment(itemId));
    const poster = path.join(dir, "recovered.poster.jpg");
    if (fs.existsSync(poster) && fs.statSync(poster).size > 0) return poster;
    const source = mp4 ?? path.join(dir, "recovered.mp4");
    if (!fs.existsSync(source)) return null;
    try {
      await this.capture("ffmpeg", ["-y", "-v", "error", "-ss", "1", "-i", source, "-frames:v", "1", "-vf", "scale=320:-1", poster]);
      if (fs.existsSync(poster) && fs.statSync(poster).size > 0) return poster;
    } catch { /* Poster is optional; the UI falls back to a placeholder. */ }
    return null;
  }

  /** Scan both the active download staging area and the recovery folder for leftover captures. */
  /** Scan both the active download staging area and the recovery folder for leftover captures. */
  async recoverResidualTs(options: { dryRun?: boolean; execute?: boolean; progress?: (update: RecoveryProgress) => void; shouldStop?: () => boolean } = {}): Promise<RecoveryReport> {
    const dryRun = options.dryRun === true || options.execute !== true;
    const execute = options.execute === true;
    const report: RecoveryReport = {
      scanned: 0, rescued: 0, deleted: 0, skipped: 0, failed: 0, leftover: 0, superseded: 0, dryRun,
      items: [],
    };
    const roots = [this.downloadsRoot, this.recoveryRoot];
    const ACTIVE = new Set(["queued", "downloading", "paused", "stopping", "cancelling"]);
    // Enumerate every candidate folder up front: the sweep then reports a real "3 / 12 done" bar
    // to whoever is watching the Activity page, and it can be stopped between items without
    // abandoning a rescue that is already mid-remux.
    const work: Array<{ root: string; name: string }> = [];
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      let names: string[] = [];
      try {
        names = fs.readdirSync(root).filter((name) => { try { return fs.statSync(path.join(root, name)).isDirectory(); } catch { return false; } });
      } catch { continue; }
      for (const name of names) work.push({ root, name });
    }
    let processed = 0;
    options.progress?.({ total: work.length, done: 0 });
    for (const { root, name } of work) {
      if (options.shouldStop?.()) break;
      try {
          const itemId = name;
          const stagingDir = path.join(root, name);
          // A recovery folder that already holds a rescued MP4 is a finished rescue, not a residual
          // capture -- but it is still examined, because a rescue can itself leave an MP4 nothing can
          // open: given no usable input the muxer writes a header-only file that the Recovery page
          // lists as rescuable while no player can start it. This pass is the only place such a file
          // disappears on its own, without the operator hunting for the one entry that will not play.
          const rescued = root === this.recoveryRoot ? path.join(stagingDir, "recovered.mp4") : undefined;
          // Existence only: a zero-byte or non-file `recovered.mp4` is just as unwatchable as a
          // corrupted one, and `listRecovered` hides it anyway, so it is judged rather than skipped.
          if (rescued && fs.existsSync(rescued)) {
            report.scanned++;
            if (await this.isPlayableMedia(rescued)) { report.skipped++; report.items.push({ itemId, action: "skipped" }); continue; }
            if (!execute) { report.deleted++; report.items.push({ itemId, action: "deleted" }); }
            else if (this.discardUnplayableRecovered(stagingDir)) { report.deleted++; report.items.push({ itemId, action: "deleted" }); }
            else {
              report.failed++; report.items.push({ itemId, action: "failed" });
              this.writeLog?.("warn", "download", "Unplayable recovered recording could not be deleted", { itemId });
            }
            if (execute) this.writeLog?.("warn", "download", "Unplayable recovered recording is no longer playable and was removed; any raw parts beside it were kept", { itemId });
            continue;
          }
          report.scanned++;
          const item = this.db.getItem(itemId);
          if (this.active.has(itemId) || (item && ACTIVE.has(item.status))) {
            report.skipped++; report.items.push({ itemId, action: "skipped" }); continue;
          }
          // The item already has its finished file in the library, so `catalogRecovered` will always
          // answer `already-completed` — nothing folded here could ever be filed. Remuxing gigabytes
          // to produce an unfillable file wastes the box and risks the very footage being rescued, so
          // report these and leave the bytes exactly where they are for the operator to decide.
          if (item && item.status === "completed" && item.storagePath && fs.existsSync(path.join(this.mediaRoot, item.storagePath))) {
            report.superseded++; report.items.push({ itemId, action: "superseded" });
            this.writeLog?.("warn", "download", "Residual capture left untouched: the item already has a library file", { itemId, root: path.basename(root), name });
            continue;
          }
          // A10 segmented captures land as capture_partNNN.ts. The remux below folds them via the
          // concat demuxer so a whole recording is rescued in ONE run; the old path saved only the
          // alphabetically-first slice and needed one recovery run per 10-minute part.
          const folded = this.findNamedCapture(stagingDir);
          const parts = captureSegmentFiles(stagingDir, { skipEmpty: true });
          const tsPath = folded ?? parts[0] ?? this.findLooseCapture(stagingDir);
          if (!tsPath) { report.skipped++; report.items.push({ itemId, action: "skipped" }); continue; }
          const recoverable = await this.isPlayableCapture(tsPath);
          if (!recoverable) {
            if (execute) { try { fs.rmSync(path.join(root, name), { recursive: true, force: true }); report.deleted++; } catch { report.failed++; } }
            else report.deleted++;
            report.items.push({ itemId, action: "deleted" });
            continue;
          }
          const recoveryDir = path.join(this.recoveryRoot, safeSegment(itemId));
          const outPath = path.join(recoveryDir, "recovered.mp4");
          // Nothing is written during a dry run, so the recovery folder is only created on execute.
          if (dryRun) { report.rescued++; report.items.push({ itemId, action: "rescued" }); continue; }
          try {
            this.prepareOutputDirectory(recoveryDir);
            // Multi-part captures go through the concat demuxer directly: an intermediate folded
            // capture.ts would double the disk footprint of a multi-GB recording during the rescue.
            let concatList: string | undefined;
            if (!folded && parts.length >= 2) {
              concatList = path.join(stagingDir, "capture.concat.txt");
              fs.writeFileSync(concatList, parts.map((part) => `file '${part.replaceAll("'", "'\\''")}'`).join("\n") + "\n");
            }
            const inputBytes = concatList
              ? parts.reduce((total, part) => { try { return total + fs.statSync(part).size; } catch { return total; } }, 0)
              : undefined;
            await this.remuxCaptureToMp4(tsPath, outPath, { action: undefined, paused: false, encoding: false } as ActiveDownload, concatList, inputBytes);
            // A remux that reported success can still have produced a file nothing can open: handed
            // no usable input the muxer writes a header-only MP4, which would sit in the Recovery list
            // looking rescuable while never being watchable. The capture passed `isPlayableCapture`
            // above, so an unplayable output is not footage worth keeping alive -- drop it together
            // with its capture rather than filing it, and let the summary report the deletion.
            if (!(await this.isPlayableMedia(outPath))) {
              const discarded = this.discardUnplayableRecovered(recoveryDir);
              for (const doomed of new Set([tsPath, ...parts, ...(concatList ? [concatList] : [])])) {
                try { fs.unlinkSync(doomed); }
                catch { report.leftover++; this.writeLog?.("warn", "download", "Unplayable rescue could not be cleaned up", { itemId, path: doomed }); }
              }
              if (discarded) { report.deleted++; report.items.push({ itemId, action: "deleted" }); }
              else { report.failed++; report.items.push({ itemId, action: "failed" }); }
              this.writeLog?.("warn", "download", "Rescue produced an unplayable MP4; it and its capture were dropped instead of filed", { itemId });
              continue;
            }
            const probe = await this.probeVideo(outPath);
            const sidecar = {
              itemId, title: item?.title ?? itemId,
              performer: item?.performerId ? this.db.getPerformer(item.performerId)?.name ?? "" : "",
              source: item?.sourceId ? this.db.getSource(item.sourceId)?.domain ?? "" : "",
              duration: probe.duration, width: probe.width, height: probe.height,
              size: fs.statSync(outPath).size, recoveredAt: new Date().toISOString(), avsyncDelta: 0,
            };
            fs.writeFileSync(path.join(recoveryDir, "recovered.json"), JSON.stringify(sidecar, null, 2));
            await this.ensureRecoveredPoster(itemId, outPath);
            if (path.resolve(tsPath) !== path.resolve(outPath)) {
              // The rescue itself succeeded, so the item is still reported as rescued; only the
              // leftover capture could not be removed (for example a staging folder the server
              // user cannot write to). Count it instead of hiding a failed cleanup. Segmented
              // captures delete every part: otherwise the next run would re-rescue the same
              // recording from the remaining slices.
              for (const leftoverFile of new Set([tsPath, ...parts, ...(concatList ? [concatList] : [])])) {
                if (path.resolve(leftoverFile) === path.resolve(outPath)) continue;
                try { fs.unlinkSync(leftoverFile); }
                catch (error) {
                  report.leftover++;
                  this.writeLog?.("warn", "download", "Rescued capture could not be deleted", { itemId, path: leftoverFile, error: String(error) });
                }
              }
            }
            report.rescued++; report.items.push({ itemId, action: "rescued" });
          } catch (error) {
            report.failed++; report.items.push({ itemId, action: "failed" });
            this.writeLog?.("warn", "download", "Residual TS remux failed", { itemId, error: String(error) });
          }
      } finally {
        options.progress?.({ total: work.length, done: ++processed, detail: name });
      }
    }
    return report;
  }

  /**
   * Run a residual sweep as a background task instead of inside the request. The Recovery page used
   * to hold an HTTP request open for the whole sweep -- minutes on a 1-core box with a multi-GB
   * rescue -- which the Activity page now shows as an ordinary job row with item-level progress.
   *
   * Cancelling stops the sweep between items only: a rescue that is already remuxing is always
   * allowed to finish, because those bytes exist nowhere else.
   */
  startRecovery(tasks: TaskRegistry, options: { execute?: boolean } = {}): { taskId: string; reused?: boolean } {
    // A sweep is exclusive. Two overlapping runs enumerate the same staging folders, remux the same
    // bytes and race each other's cleanup, so a second click joins the job already running. The
    // check and the registration happen in one tick, so no second sweep can slip in between them.
    const running = tasks.list().find((task) => task.kind === "recover" && (task.status === "queued" || task.status === "running"));
    if (running) return { taskId: running.id, reused: true };
    const handle = tasks.create({ kind: "recover", label: "Recovering residual captures", detail: "Scanning staging and the recovery folder" });
    void (async () => {
      try {
        const report = await this.recoverResidualTs({
          execute: options.execute !== false,
          shouldStop: () => handle.isCancelled(),
          progress: (update) => handle.update({
            phase: "merging",
            total: update.total,
            done: update.done,
            detail: update.detail ?? `${update.total} candidate folder${update.total === 1 ? "" : "s"}`,
            progress: update.total ? update.done / update.total : null,
          }),
        });
        handle.finish({ ...report });
        this.writeLog?.("info", "download", "Residual sweep finished", { scanned: report.scanned, rescued: report.rescued, deleted: report.deleted, failed: report.failed });
      } catch (error) {
        handle.fail(error instanceof Error ? error.message : String(error));
        this.writeLog?.("warn", "download", "Residual sweep failed", { error: String(error) });
      }
    })();
    return { taskId: handle.id };
  }

  async listRecovered(): Promise<Array<{
    itemId: string; title: string; performer: string; source: string;
    duration: number; width: number; height: number; size: number; recoveredAt: string; cataloged: boolean;
    /** Salvages from an earlier capture of the same broadcast, kept by `consumeRecovered`. */
    leftovers: Array<{ name: string; size: number }>;
  }>> {
    const entries: Array<{
      itemId: string; title: string; performer: string; source: string;
      duration: number; width: number; height: number; size: number; recoveredAt: string; cataloged: boolean;
      leftovers: Array<{ name: string; size: number }>;
    }> = [];
    if (!fs.existsSync(this.recoveryRoot)) return entries;
    for (const name of fs.readdirSync(this.recoveryRoot)) {
      const dir = path.join(this.recoveryRoot, name);
      if (!fs.statSync(dir).isDirectory()) continue;
      const mp4 = path.join(dir, "recovered.mp4");
      const recoveredSize = fs.existsSync(mp4) ? fs.statSync(mp4).size : 0;
      // A folder outlives its recovered.mp4: archiving consumes that file and deliberately keeps a
      // suffixed `recovered-*.mp4` from an earlier capture. While only `recovered.mp4` was
      // recognised, those folders dropped out of this list entirely -- gigabytes on disk that no
      // screen mentioned and no button could remove.
      let leftovers: Array<{ name: string; size: number }> = [];
      let newestLeftover = 0;
      for (const file of fs.readdirSync(dir)) {
        if (file === "recovered.mp4" || !/^recovered-.*\.mp4$/i.test(file)) continue;
        const stat = fs.statSync(path.join(dir, file));
        leftovers.push({ name: file, size: stat.size });
        newestLeftover = Math.max(newestLeftover, stat.mtimeMs);
      }
      if (!recoveredSize && !leftovers.length) continue;
      const itemId = name;
      const item = this.db.getItem(itemId);
      let sidecar: Record<string, unknown> = {};
      try { sidecar = JSON.parse(fs.readFileSync(path.join(dir, "recovered.json"), "utf8")); } catch { /* sidecar missing */ }
      const performerName = typeof sidecar.performer === "string" ? sidecar.performer
        : (item?.performerId ? this.db.getPerformer(item.performerId)?.name ?? "" : "");
      const sourceDomain = typeof sidecar.source === "string" ? sidecar.source
        : (item?.sourceId ? this.db.getSource(item.sourceId)?.domain ?? "" : "");
      const cataloged = Boolean(item && item.status === "completed" && item.storagePath && fs.existsSync(path.join(this.mediaRoot, item.storagePath)));
      entries.push({
        itemId,
        title: typeof sidecar.title === "string" ? sidecar.title : (item?.title ?? itemId),
        performer: performerName, source: sourceDomain,
        duration: Number(sidecar.duration ?? 0), width: Number(sidecar.width ?? 0), height: Number(sidecar.height ?? 0),
        size: recoveredSize,
        // A leftovers-only folder has no sidecar left to date it, so the files themselves decide.
        recoveredAt: typeof sidecar.recoveredAt === "string" ? sidecar.recoveredAt
          : (item?.updatedAt ?? new Date(newestLeftover || Date.now()).toISOString()),
        cataloged, leftovers,
      });
    }
    return entries.sort((a, b) => (a.recoveredAt < b.recoveredAt ? 1 : -1));
  }

  /** Move a recovered recording into the library at its canonical path (reuses the finalize logic). */
  async catalogRecovered(itemId: string): Promise<{ cataloged: boolean; reason?: string; storagePath?: string; leftovers?: string[] }> {
    const mp4 = path.join(this.recoveryRoot, safeSegment(itemId), "recovered.mp4");
    if (!fs.existsSync(mp4) || !fs.statSync(mp4).size) throw Object.assign(new Error("No recovered file for this item"), { statusCode: 404 });
    // A rescue outlives its row when the queue entry was deleted: the bytes are still here, but
    // there is no owner to file them under, and this action used to answer 404 for every click on
    // an entry the Recovery page keeps listing. The salvage wrote a sidecar naming the performer and
    // the source domain, which is enough to rebuild the owner and file the footage as intended.
    let adopted = false;
    let item = this.db.getItem(itemId);
    if (!item) { item = this.adoptRecovered(itemId); adopted = true; }
    try {
      // Guard: the item is already a completed library entry with its file on disk — never overwrite it.
      // The recovered file is deliberately KEPT: there is no safe place to file it, and deleting
      // footage on the user's behalf is not ours to decide. The explicit delete action removes it.
      if (item.status === "completed" && item.storagePath && fs.existsSync(path.join(this.mediaRoot, item.storagePath))) {
        this.writeLog?.("warn", "download", "Recovered recording left in place: the item already has a library file", { itemId, file: mp4 });
        return { cataloged: false, reason: "already-completed" };
      }
      const performer = this.db.getPerformer(item.performerId);
      const source = this.db.getSource(item.sourceId);
      const settings = outputSettings(this.db.getSettings());
      const filename = safeSegment(item.filename ?? `${item.externalId}.mp4`, `${item.externalId}.mp4`);
      const destination = path.join(this.mediaRoot, downloadOutputPath(settings, item, performer?.name ?? "Unsorted", source?.domain ?? "recovered", filename));
      this.prepareOutputDirectory(path.dirname(destination));
      const finalPath = this.availableDestination(destination, item.id);
      const canonicalDate = this.db.setCanonicalMediaDate(item.id, item.publishedAt);
      return await this.withFinalizeLock(`output:${itemId}`, async () => {
        await this.applyMediaDate(mp4, item.mediaType, canonicalDate);
        fs.renameSync(mp4, finalPath);
        const relativePath = path.relative(this.mediaRoot, finalPath);
        const checksum = await this.hashFile(finalPath);
        const duplicate = this.db.findByChecksum(checksum, item.id, item.performerId);
        // Filing rescued footage is bookkeeping, not broadcasting. The row must keep the moment the
        // capture actually ended: writing the moment the operator clicked "archive" makes the
        // live-session splicer read a multi-hour silence as a continuous broadcast and fold the
        // room's separate appearances into one file. A row rebuilt from the rescue sidecar has no
        // end time of its own, so the rescued file's mtime -- written as the capture stopped -- is
        // the honest stand-in.
        const rescuedAt = (() => {
          if (item.downloadFinishedAt) return item.downloadFinishedAt;
          try { return fs.statSync(mp4).mtime.toISOString(); } catch { return null; }
        })();
        if (duplicate && duplicate.storagePath && fs.existsSync(path.join(this.mediaRoot, duplicate.storagePath))) {
          fs.unlinkSync(finalPath);
          this.db.setItemStatus(item.id, "duplicate", { progress: 1, checksum, duplicateOf: duplicate.id, finishedAt: rescuedAt });
          const leftovers = this.consumeRecovered(itemId);
          return { cataloged: false, reason: "duplicate", leftovers };
        }
        this.db.setItemStatus(item.id, "completed", { progress: 1, checksum, storagePath: relativePath, finishedAt: rescuedAt });
        const leftovers = this.consumeRecovered(itemId);
        return { cataloged: true, storagePath: relativePath, leftovers };
      });
    } catch (error) {
      // Undo the rebuilt row only while the footage is still in the recovery folder: the row exists
      // solely because this call created it, and leaving a completed entry behind would point at a
      // file that never arrived. Once the bytes are in the library the row must stay, even if the
      // bookkeeping after the move failed — hiding a file the operator can see is the worse outcome.
      if (adopted && fs.existsSync(mp4)) { try { this.db.deleteItem(item.id); } catch { /* best-effort rollback */ } }
      throw error;
    }
  }

  /**
   * Rebuild the owner of a rescue whose item row is gone, from the sidecar the salvage wrote. The
   * performer name and source domain are matched against the library first, so an existing owner is
   * reused instead of duplicated; rows are created only for a name the library has never seen.
   */
  private adoptRecovered(itemId: string): DownloadItem {
    const dir = path.join(this.recoveryRoot, safeSegment(itemId));
    let sidecar: Record<string, unknown> = {};
    try { sidecar = JSON.parse(fs.readFileSync(path.join(dir, "recovered.json"), "utf8")); } catch { /* sidecar missing or unreadable */ }
    const performerName = typeof sidecar.performer === "string" && sidecar.performer.trim() ? sidecar.performer.trim() : "Unsorted";
    const domain = typeof sidecar.source === "string" && sidecar.source.trim() ? sidecar.source.trim() : "recovered";
    const performer = this.db.listPerformers().find((entry) => entry.name.toLowerCase() === performerName.toLowerCase())
      ?? this.db.upsertPerformer({ externalId: performerName, name: performerName }, RECOVERED_PLUGIN_ID);
    const source = this.db.listSources(performer.id).find((entry) => entry.domain.toLowerCase() === domain.toLowerCase())
      ?? this.db.addSource(performer.id, RECOVERED_PLUGIN_ID, { externalId: domain, label: domain, profileUrl: `https://${domain}`, domain });
    const duration = Number(sidecar.duration ?? 0);
    const rescuedAt = typeof sidecar.recoveredAt === "string" ? Date.parse(sidecar.recoveredAt) : Number.NaN;
    // A rescue runs seconds after the capture ends, so the broadcast start is the only honest
    // canonical date left once the original row — and the plugin that could re-derive it — is gone.
    const startedAt = new Date(Number.isFinite(rescuedAt) ? (duration > 0 ? rescuedAt - duration * 1000 : rescuedAt) : Date.now());
    const safeName = performerName.replace(/[^a-z0-9_.-]+/gi, "-").replace(/^-+|-+$/g, "") || "recovered";
    const item = this.db.adoptRecoveredItem({
      performerId: performer.id, sourceId: source.id, pluginId: source.pluginId,
      externalId: `recovered:${itemId}`,
      title: typeof sidecar.title === "string" && sidecar.title.trim() ? sidecar.title : undefined,
      filename: `${safeName}-${startedAt.toISOString().replace(/[:.]/g, "-")}.mp4`,
      mediaType: "video", publishedAt: startedAt.toISOString(),
      metadata: { recovered: true, recoveredItemId: itemId },
    });
    this.writeLog?.("warn", "download", "Recovered recording had no library record; rebuilt its owner from the sidecar", { itemId, performer: performer.name, source: domain });
    return item;
  }

  /**
   * Remove only what a successful catalog consumed. A recovery folder can also hold leftovers
   * from an EARLIER salvage (raw capture parts, `recovered.parts.json`, a suffixed
   * `recovered-*.mp4`) covering a different slice of the broadcast, so wiping the folder would
   * discard footage the user never asked to lose.
   */
  private consumeRecovered(itemId: string): string[] {
    const dir = path.join(this.recoveryRoot, safeSegment(itemId));
    for (const name of ["recovered.mp4", "recovered.json", "recovered.poster.jpg"]) {
      try { fs.unlinkSync(path.join(dir, name)); } catch { /* already gone */ }
    }
    let leftovers: string[] = [];
    try { leftovers = fs.readdirSync(dir); } catch { /* the whole folder is gone */ }
    if (!leftovers.length) {
      // Nothing from an earlier salvage is at stake, so the (now empty) folder goes with its file.
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
      return [];
    }
    // An earlier salvage covering a different slice of the broadcast lives here too: keeping
    // it is the whole point, so report it and let the operator decide.
    this.writeLog?.("warn", "download", "Recovery folder still holds earlier captures; they were kept", { itemId, leftovers });
    return leftovers;
  }

  /**
   * A hard delete takes the item row with it. When a salvage folder is still sitting there, say so:
   * the footage now has no owner, and only an explicit Recovery action (archive, or delete) can
   * settle it. Silence here is what leaves an operator with a full recovery folder and no idea why.
   */
  private noteOrphanedRecovery(itemId: string) {
    try {
      const entries = fs.readdirSync(path.join(this.recoveryRoot, safeSegment(itemId)));
      if (entries.length) this.writeLog?.("warn", "download", "Item deleted while a recovery folder still holds captures; they stay in Recovery until archived or deleted", { itemId, entries });
    } catch { /* no recovery folder for this item */ }
  }

  /** Explicit, user-initiated removal (the delete action). Logs what disappears — never silent. */
  private clearRecovery(itemId: string) {
    const dir = path.join(this.recoveryRoot, safeSegment(itemId));
    let entries: string[] = [];
    try { entries = fs.readdirSync(dir); } catch { /* nothing to remove */ }
    if (entries.length) this.writeLog?.("info", "download", "Deleting recovered recordings", { itemId, entries });
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }

  async deleteRecovered(itemIds: string[]): Promise<{ deleted: string[]; failed: Array<{ id: string; error: string }> }> {
    const deleted: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    for (const id of itemIds) {
      try { this.clearRecovery(id); deleted.push(id); }
      catch (error) { failed.push({ id, error: error instanceof Error ? error.message : String(error) }); }
    }
    return { deleted, failed };
  }
}
