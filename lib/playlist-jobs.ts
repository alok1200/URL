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
        // Example: [download] Downloading item 14 of 230
        const itemMatch = line.match(/Downloading\s+(?:item|video)\s+(\d+)\s+of\s+(\d+)/i);
        if (itemMatch) {
          job.currentItem = Number(itemMatch[1]);
          job.totalItems = Math.max(job.totalItems, Number(itemMatch[2]));
          job.itemPercent = 0;
          job.completedFiles = Math.max(job.completedFiles, job.currentItem - 1);
          return;
        }

        // Example: [download] Destination: .../0014 - Track Name [id].webm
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

        // Example: [download]  47.8% of   32.10MiB at ...
        const pctMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (pctMatch) {
          const pct = Number(pctMatch[1]);
          if (Number.isFinite(pct)) {
            job.itemPercent = Math.min(100, Math.max(0, pct));
          }
        }
      };

      const buildPlaylistDownloadArgs = (forceIpv4: boolean): string[] => [
        ...buildBaseYtdlpArgs(bins, forceIpv4, customCookiesPath),
        "--yes-playlist",
        "--ignore-errors",
        "--newline",
        "--progress",
        ...(params.playlistItems ? ["--playlist-items", params.playlistItems] : []),
        ...(MAX_FILESIZE_MB > 0 ? ["--max-filesize", `${MAX_FILESIZE_MB}M`] : []),
        ...(MAX_DURATION_SEC > 0 ? ["--match-filters", `duration <=? ${MAX_DURATION_SEC}`] : []),
        "-o",
        outTemplate,
        ...buildFormatSelectionArgs(params.mode, params.height, params.audioBitrate),
        "--",
        params.url,
      ];

      let lastStderr = "";
      for (const forceIpv4 of [false, true]) {
        const run = await runBinary(bins.ytdlpPath, buildPlaylistDownloadArgs(forceIpv4), {
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          signal: abortController.signal,
          extraPathDir: bins.extraPathDir,
          captureStdout: false,
          onLine: parseProgressLine,
        });
        lastStderr = run.stderr;

        const existing = (await fs.readdir(tracksDir)).filter(isCompletedMediaFile);
        if (existing.length > 0 || run.code === 0) {
          break;
        }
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
