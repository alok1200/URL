import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  acquireDownloadSlot,
  DOWNLOAD_TIMEOUT_MS,
  MAX_DURATION_SEC,
  MAX_FILESIZE_MB,
  sanitizeFilename,
  type AudioBitrate,
} from "./security";
import {
  buildBaseYtdlpArgs,
  buildFormatSelectionArgs,
  mapYtdlpError,
  resolveRuntimeBinaries,
  runBinary,
} from "./media";
import { createZipFromFiles } from "./zip";

export type PlaylistJobState = "downloading" | "zipping" | "ready" | "error" | "cancelled";

export interface PlaylistJobSnapshot {
  jobId: string;
  state: PlaylistJobState;
  currentItem: number;
  totalItems: number;
  itemPercent: number;
  currentTitle: string;
  completedFiles: number;
  filename: string;
  size: number;
  error?: string;
}

interface InternalPlaylistJob extends PlaylistJobSnapshot {
  tempDir: string;
  zipPath: string;
  createdAt: number;
  finishedAt: number | null;
  abortController: AbortController;
  cleanup: () => Promise<void>;
}

const JOB_RETENTION_MS = 20 * 60 * 1000; // Keep finished ZIP available for 20 min for Save Again

const globalJobs = globalThis as unknown as {
  __linkdropPlaylistJobs?: Map<string, InternalPlaylistJob>;
};

if (!globalJobs.__linkdropPlaylistJobs) {
  globalJobs.__linkdropPlaylistJobs = new Map<string, InternalPlaylistJob>();
}

function getStore(): Map<string, InternalPlaylistJob> {
  return globalJobs.__linkdropPlaylistJobs!;
}

function sweepExpiredJobs(): void {
  const now = Date.now();
  const store = getStore();
  for (const [id, job] of store.entries()) {
    if (job.finishedAt && now - job.finishedAt > JOB_RETENTION_MS) {
      store.delete(id);
      void job.cleanup();
    }
  }
}

const IGNORED_TEMP_SUFFIXES = [
  ".part",
  ".ytdl",
  ".temp",
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".json",
];

function isCompletedMediaFile(filename: string): boolean {
  const lower = filename.toLowerCase();
  return !IGNORED_TEMP_SUFFIXES.some((s) => lower.endsWith(s));
}

export async function startPlaylistJob(params: {
  url: string;
  mode: "video" | "audio";
  height?: number;
  audioBitrate?: AudioBitrate;
  titleHint?: string;
  expectedTotal?: number;
  playlistItems?: string;
  cookiesText?: string;
}): Promise<{ jobId: string } | { error: string; status: number }> {
  sweepExpiredJobs();

  const releaseSlot = acquireDownloadSlot();
  if (!releaseSlot) {
    return {
      error: "Server is busy with other downloads. Please try again in a moment.",
      status: 503,
    };
  }

  const jobId = crypto.randomUUID();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "linkdrop-playlist-"));
  const tracksDir = path.join(tempDir, "tracks");
  await fs.mkdir(tracksDir, { recursive: true });

  const zipFilename = sanitizeFilename(
    `${params.titleHint || "Playlist"} (${params.mode === "audio" ? `${params.audioBitrate || "320"}k MP3` : params.height ? `${params.height}p MP4` : "Max MP4"})`,
    "zip",
  );
  const zipPath = path.join(tempDir, "playlist.zip");
  const abortController = new AbortController();

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  };

  const job: InternalPlaylistJob = {
    jobId,
    state: "downloading",
    currentItem: 1,
    totalItems: params.expectedTotal && params.expectedTotal > 0 ? params.expectedTotal : 0,
    itemPercent: 0,
    currentTitle: "Starting playlist download…",
    completedFiles: 0,
    filename: zipFilename,
    size: 0,
    tempDir,
    zipPath,
    createdAt: Date.now(),
    finishedAt: null,
    abortController,
    cleanup,
  };

  getStore().set(jobId, job);

  // Run the unlimited playlist download + ZIP64 packaging asynchronously
  void (async () => {
    try {
      let customCookiesPath: string | undefined;
      if (params.cookiesText) {
        customCookiesPath = path.join(tempDir, "req-cookies.txt");
        await fs.writeFile(customCookiesPath, params.cookiesText, { mode: 0o600 });
      }

      const bins = await resolveRuntimeBinaries();
      const outTemplate = path.join(
        tracksDir,
        "%(playlist_index)04d - %(title).90B [%(id)s].%(ext)s",
      );

      const parseProgressLine = (line: string) => {
        const destMatch = line.match(/\[download\]\s+Destination:\s+(.+)$/i);
        if (destMatch?.[1]) {
          const base = path.basename(destMatch[1].trim());
          const cleanName = base
            .replace(/^\d+\s*-\s*/, "")
            .replace(/\s*\[[^\]]+\]\.[a-z0-9]+$/i, "")
            .replace(/\.[a-z0-9]+$/i, "")
            .trim();
          if (cleanName) {
            job.currentTitle = cleanName;
          }
          return;
        }

        const pctMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (pctMatch) {
          const pct = Number(pctMatch[1]);
          if (Number.isFinite(pct)) {
            job.itemPercent = Math.min(100, Math.max(0, pct));
          }
        }
      };

      const buildWorkerArgs = (forceIpv4: boolean, itemsCsv?: string): string[] => [
        ...buildBaseYtdlpArgs(bins, forceIpv4, customCookiesPath),
        "--yes-playlist",
        "--ignore-errors",
        "--newline",
        "--progress",
        ...(itemsCsv ? ["--playlist-items", itemsCsv] : []),
        ...(MAX_FILESIZE_MB > 0 ? ["--max-filesize", `${MAX_FILESIZE_MB}M`] : []),
        ...(MAX_DURATION_SEC > 0 ? ["--match-filters", `duration <=? ${MAX_DURATION_SEC}`] : []),
        "-o",
        outTemplate,
        ...buildFormatSelectionArgs(params.mode, params.height, params.audioBitrate),
        "--",
        params.url,
      ];

      // Poll completed files in tracksDir every 700ms so parallel workers report accurate progress
      const dirWatcher = setInterval(() => {
        fs.readdir(tracksDir)
          .then((files) => {
            const doneCount = files.filter(isCompletedMediaFile).length;
            job.completedFiles = doneCount;
            if (job.totalItems > 0) {
              job.currentItem = Math.min(job.totalItems, doneCount + 1);
            } else {
              job.currentItem = doneCount + 1;
            }
          })
          .catch(() => {});
      }, 700);

      let lastStderr = "";
      try {
        const parsedIndices = params.playlistItems
          ? params.playlistItems.split(",").filter(Boolean)
          : [];

        // Partition tracks across up to 3 parallel yt-dlp workers for 3x faster playlist downloads
        if (parsedIndices.length >= 2) {
          const workerCount = Math.min(3, parsedIndices.length);
          const buckets: string[][] = Array.from({ length: workerCount }, () => []);
          parsedIndices.forEach((idx, pos) => {
            buckets[pos % workerCount].push(idx);
          });

          const results = await Promise.all(
            buckets.map((bucket) =>
              runBinary(bins.ytdlpPath, buildWorkerArgs(true, bucket.join(",")), {
                timeoutMs: DOWNLOAD_TIMEOUT_MS,
                signal: abortController.signal,
                extraPathDir: bins.extraPathDir,
                captureStdout: false,
                onLine: parseProgressLine,
              }),
            ),
          );
          lastStderr = results.map((r) => r.stderr).join("\n");
        } else {
          for (const forceIpv4 of [true, false]) {
            const run = await runBinary(
              bins.ytdlpPath,
              buildWorkerArgs(forceIpv4, params.playlistItems),
              {
                timeoutMs: DOWNLOAD_TIMEOUT_MS,
                signal: abortController.signal,
                extraPathDir: bins.extraPathDir,
                captureStdout: false,
                onLine: parseProgressLine,
              },
            );
            lastStderr = run.stderr;

            const existing = (await fs.readdir(tracksDir)).filter(isCompletedMediaFile);
            if (existing.length > 0 || run.code === 0) {
              break;
            }
          }
        }
      } finally {
        clearInterval(dirWatcher);
      }

      if (customCookiesPath) {
        await fs.rm(customCookiesPath, { force: true }).catch(() => {});
      }

      const rawFiles = (await fs.readdir(tracksDir)).filter(isCompletedMediaFile).sort();
      if (rawFiles.length === 0) {
        throw new Error(mapYtdlpError(lastStderr));
      }

      job.completedFiles = rawFiles.length;
      job.state = "zipping";
      job.currentTitle = `Packaging ${rawFiles.length} ${rawFiles.length === 1 ? "track" : "tracks"} into ZIP archive…`;
      job.itemPercent = 100;

      const zipInputs = rawFiles.map((fname) => {
        const ext = path.extname(fname).slice(1).toLowerCase() || (params.mode === "audio" ? "mp3" : "mp4");
        // Strip trailing [videoId].ext for clean human-readable filenames inside the ZIP
        const stem = fname
          .replace(/\.[a-z0-9]+$/i, "")
          .replace(/\s*\[[A-Za-z0-9_-]{6,20}\]$/, "");
        return {
          diskPath: path.join(tracksDir, fname),
          archiveName: sanitizeFilename(stem, ext),
        };
      });

      const zipBytes = await createZipFromFiles(zipInputs, zipPath, abortController.signal);
      // Remove loose track files immediately once packaged into playlist.zip to save disk space
      await fs.rm(tracksDir, { recursive: true, force: true }).catch(() => {});

      job.size = zipBytes;
      job.state = "ready";
      job.currentTitle = `Ready (${rawFiles.length} ${rawFiles.length === 1 ? "file" : "files"})`;
      job.finishedAt = Date.now();
    } catch (err) {
      if (abortController.signal.aborted) {
        job.state = "cancelled";
        job.error = "Playlist download cancelled.";
      } else {
        job.state = "error";
        job.error = err instanceof Error ? err.message : "Playlist download failed.";
      }
      job.finishedAt = Date.now();
      await cleanup();
    } finally {
      releaseSlot();
    }
  })();

  return { jobId };
}

export function getPlaylistJobSnapshot(jobId: string): PlaylistJobSnapshot | null {
  sweepExpiredJobs();
  const job = getStore().get(jobId);
  if (!job) return null;
  return {
    jobId: job.jobId,
    state: job.state,
    currentItem: job.currentItem,
    totalItems: job.totalItems,
    itemPercent: job.itemPercent,
    currentTitle: job.currentTitle,
    completedFiles: job.completedFiles,
    filename: job.filename,
    size: job.size,
    error: job.error,
  };
}

export function getReadyPlaylistFile(jobId: string): {
  zipPath: string;
  filename: string;
  size: number;
  scheduleCleanup: () => void;
} | null {
  const job = getStore().get(jobId);
  if (!job || job.state !== "ready") return null;
  return {
    zipPath: job.zipPath,
    filename: job.filename,
    size: job.size,
    scheduleCleanup: () => {
      // Keep ZIP for 3 minutes after transfer finishes so Save Again works, then remove
      setTimeout(() => {
        getStore().delete(jobId);
        void job.cleanup();
      }, 3 * 60 * 1000).unref();
    },
  };
}

export async function cancelPlaylistJob(jobId: string): Promise<boolean> {
  const store = getStore();
  const job = store.get(jobId);
  if (!job) return false;
  job.abortController.abort();
  job.state = "cancelled";
  job.finishedAt = Date.now();
  store.delete(jobId);
  await job.cleanup();
  return true;
}
