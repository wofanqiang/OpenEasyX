import { maxConcurrentDownloadsLimit } from "./download-limits.js";
import { firstMediaDate } from "../packages/media-date.js";
import path from "node:path";
import { z } from "zod";
import type { DownloadItem } from "./database.js";
import { highResolutionHeight, outputSettings, presetForHeight, renderOutputPath, validateOutputTemplate, type PresetOverride, type RecordingPreset } from "../packages/output-settings.js";
import { liveCrawlBudgetPresetIds } from "../packages/live-budget.js";

const template = (kind: "path" | "filename") => z.string().superRefine((value, context) => {
  const message = validateOutputTemplate(value, kind); if (message) context.addIssue({ code: "custom", message });
});
export const settingsSchema = z.object({
  retentionDays: z.number().int().min(0).max(36500).optional(), maxConcurrentDownloads: z.number().int().min(1).max(maxConcurrentDownloadsLimit).optional(),
  // Live recordings occupy their own pool, so a long broadcast no longer holds a download slot.
  maxConcurrentRecordings: z.number().int().min(1).max(32).optional(),
  // No upper bound on purpose: an archive volume may legitimately need a large floor.
  minFreeDiskGb: z.number().min(0).optional(),
  autoQueueDiscovered: z.boolean().optional(), legalAccepted: z.boolean().optional(),
  defaultScrapeIntervalMinutes: z.number().int().min(5).max(525600).optional(), defaultLiveIntervalSeconds: z.number().int().min(5).max(3600).optional(),
  autoRecordCheckSeconds: z.number().int().min(30).max(3600).optional(),
  autoRecordCooldownSeconds: z.number().int().min(0).max(3600).optional(),
  autoRecordMinBytes: z.number().int().min(0).max(2_000_000_000).optional(),
  outputPathTemplate: template("path").optional(), outputFilenameTemplate: template("filename").optional(),
  recordingPreset: z.enum(["source", "h264-high", "h264-small", "h265"]).optional(),
  recordingPresetHd: z.enum(["", "source", "h264-high", "h264-small", "h265"]).optional(),
  maxConcurrentEncodes: z.number().int().min(1).max(8).optional(),
  segmentMaxMinutes: z.number().int().min(0).max(1440).optional(),
  segmentMaxMegabytes: z.number().int().min(0).max(1_048_576).optional(),
  // Presets rather than a free number: the ceiling is what keeps a plugin's sweep budget below
  // the provider envelope, and the envelope below the page's own timeouts.
  liveCrawlBudgetPreset: z.enum(liveCrawlBudgetPresetIds).optional(),
  // "split" keeps the two-input capture; "master" feeds ffmpeg one synthesized master playlist
  // so the HLS demuxer aligns the renditions itself; "auto" uses master wherever it is possible.
  liveCaptureInput: z.enum(["split", "master", "auto"]).optional(),
  // A recording follows one rendition for its whole length. Pinning the ceiling keeps every
  // capture of a broadcast on the same layout, which is what lets the session splice fold them
  // into one file when a room changes quality mid-broadcast. 0 = best available.
  recordingMaxHeight: z.number().int().min(0).max(4320).optional(),
});

export function downloadOutputPath(settings: Record<string, unknown>, item: DownloadItem, performer: string, site: string, originalFilename: string, ...overrides: Array<PresetOverride | undefined>): string {
  const options = outputSettings(settings); const original = path.parse(originalFilename);
  const stamp = (item.metadata.live === true
    ? firstMediaDate(item.downloadStartedAt, item.createdAt)
    : firstMediaDate(item.publishedAt, item.createdAt)) ?? "unknown";
  const extension = item.metadata.live === true && item.mediaType === "video" && [undefined, highResolutionHeight].some((height) => presetForHeight(options, height, ...overrides) !== "source") ? ".mp4" : original.ext;
  return renderOutputPath(options, {
    performer, site, filename: original.name, title: item.title || original.name, id: item.id,
    date: stamp.slice(0, 10), time: stamp.slice(11, 19).replaceAll(":", "-"), year: stamp.slice(0, 4), month: stamp.slice(5, 7), day: stamp.slice(8, 10),
  }, extension);
}

export function recordingEncodingArgs(preset: RecordingPreset, input: string, output: string, audioUrl?: string): string[] {
  if (preset === "source") return [];
  const inputs = ["-y", "-nostdin", "-v", "error", "-i", input];
  if (audioUrl) inputs.push("-i", audioUrl);
  return [...inputs, "-map", "0:v:0", "-map", audioUrl ? "1:a:0?" : "0:a:0?",
    "-c:v", preset === "h265" ? "libx265" : "libx264", "-preset", preset === "h264-small" ? "fast" : "medium",
    "-crf", preset === "h264-high" ? "18" : "26", "-pix_fmt", "yuv420p",
    "-vf", preset === "h264-small" ? "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2" : "scale=trunc(iw/2)*2:trunc(ih/2)*2",
    ...(preset === "h265" ? ["-tag:v", "hvc1"] : []), "-c:a", "aac", "-b:a", preset === "h264-high" ? "192k" : "128k",
    "-movflags", "+faststart", output];
}
