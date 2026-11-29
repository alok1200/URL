import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { getConfig, logMessage } from "./config";
import { discoverMediaFromWebpage } from "./fallback-extractor";
import { getJobManager } from "./job-manager";

export interface QualityOption {
  height: number;
  displayHeight: number;
  approxSizeBytes: number | null;
}

export type AudioBitrate = "320" | "192" | "128" | "96";

export interface MediaInfo {
  title: string;
  thumbnail: string | null;
  duration: number | null;
  uploader: string | null;
  site: string;
  isPlaylist: boolean;
  playlistCount?: number;
  heights: number[];
  qualityOptions: QualityOption[];
  maxFilesizeMb: number;
  hasVideo: boolean;
}

export interface DownloadResult {
  filePath: string;
  size: number;
  contentType: string;
  extension: string;
  title: string;
}

interface SpawnOutput {
  stdout: string;
  stderr: string;
  code: number | null;
}

const NON_RETRYABLE_PATTERNS = [
  "drm",
  "widevine",
  "playready",
  "fairplay",
  "private video",
  "video unavailable",
  "has been removed",
  "not available in your country",
  "sign in to confirm your age",
  "file is larger than max-filesize",
  "exceeds the maximum",
];

function isRetryableError(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return !NON_RETRYABLE_PATTERNS.some((pattern) => lower.includes(pattern));
}

function shouldAttemptWebpageFallback(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  if (
    lower.includes("drm") ||
    lower.includes("widevine") ||
    lower.includes("playready") ||
    lower.includes("fairplay") ||
    lower.includes("file is larger than max-filesize") ||
    lower.includes("exceeds the maximum")
  ) {
    return false;
  }
  return (
    lower.includes("unsupported url") ||
    lower.includes("no video formats found") ||
    lower.includes("no suitable extractor") ||
    lower.includes("there is no video") ||
    lower.includes("unable to extract")
  );
}

function buildOptionalArgs(): string[] {
  const cfg = getConfig();
  const args: string[] = [];

  if (cfg.cookiesFile) {
    args.push("--cookies", cfg.cookiesFile);
  }
  if (cfg.proxyUrl) {
    args.push("--proxy", cfg.proxyUrl);
  }
  if (cfg.ffmpegPath && cfg.ffmpegPath !== "ffmpeg") {
    args.push("--ffmpeg-location", cfg.ffmpegPath);
  }

  return args;
}

function buildSpawnEnv(): NodeJS.ProcessEnv {
  const currentPath = process.env.PATH ?? "";
  if (process.platform === "win32") {
    return process.env;
  }
  const extraDirs = ["/opt/homebrew/bin", "/usr/local/bin"];
  const parts = currentPath.split(":").filter(Boolean);
  for (const dir of extraDirs) {
    if (!parts.includes(dir)) {
      parts.push(dir);
    }
  }
  return {
    ...process.env,
    PATH: parts.join(":"),
  };
}

/**
 * Runs a binary using spawn with an argument array (never a shell string).
 */
function runBinary(
  binary: string,
  args: string[],
  options: {
    timeoutMs: number;
    signal?: AbortSignal;
    onLine?: (line: string) => void;
  },
): Promise<SpawnOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSpawnEnv(),
    });

    let stdout = "";
    let stderr = "";
    let lineBuffer = "";
    let timedOut = false;
    let aborted = false;

    const killChild = () => {
      if (!child.killed) {
        child.kill("SIGTERM");
        setTimeout(() => {
          if (!child.killed) {
            child.kill("SIGKILL");
          }
        }, 3000).unref();
      }
    };

    const timeout = setTimeout(() => {
      timedOut = true;
      killChild();
    }, options.timeoutMs);

    const onAbort = () => {
      aborted = true;
      killChild();
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;

      if (options.onLine) {
        lineBuffer += text;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? "";
        for (const line of lines) {
          options.onLine(line);
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderr += text;

      if (options.onLine) {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) options.onLine(line);
        }
      }
    });

    child.on("error", (err) => {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);

      if (options.onLine && lineBuffer.trim()) {
        options.onLine(lineBuffer);
      }

      if (timedOut) {
        reject(new Error("Process timed out"));
        return;
      }
      if (aborted) {
        reject(new Error("Download cancelled"));
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

function extractQualityOptions(formats: unknown): {
  heights: number[];
  qualityOptions: QualityOption[];
  hasVideo: boolean;
} {
  if (!Array.isArray(formats)) {
    return { heights: [], qualityOptions: [], hasVideo: false };
  }

  let hasAnyVideo = false;
  const byHeight = new Map<
    number,
    { displayHeight: number; approxSizeBytes: number | null }
  >();

  for (const fmt of formats) {
    if (!fmt || typeof fmt !== "object") continue;
    const record = fmt as Record<string, unknown>;
    const vcodec = typeof record.vcodec === "string" ? record.vcodec : "";
    const ext = typeof record.ext === "string" ? record.ext.toLowerCase() : "";
    const height = typeof record.height === "number" ? record.height : 0;
    const width = typeof record.width === "number" ? record.width : 0;

    if (vcodec && vcodec !== "none") {
      hasAnyVideo = true;
    } else if (
      !vcodec &&
      (ext === "mp4" || ext === "webm" || ext === "mov" || ext === "mkv")
    ) {
      hasAnyVideo = true;
    }

    // Only include actual video formats with known height (exclude audio-only & storyboards)
    if (vcodec !== "none" && height >= 144 && height <= 4320 && ext !== "mhtml") {
      hasAnyVideo = true;
      const displayHeight = width > 0 ? Math.min(width, height) : height;
      const rawSize =
        typeof record.filesize === "number"
          ? record.filesize
          : typeof record.filesize_approx === "number"
            ? record.filesize_approx
            : null;
      const prev = byHeight.get(height);
      if (
        !prev ||
        (rawSize !== null &&
          (prev.approxSizeBytes === null || rawSize < prev.approxSizeBytes))
      ) {
        byHeight.set(height, {
          displayHeight,
          approxSizeBytes: rawSize,
        });
      }
    }
  }

  const heights = Array.from(byHeight.keys()).sort((a, b) => b - a);
  const qualityOptions = heights.map((height) => {
    const entry = byHeight.get(height)!;
    return {
      height,
      displayHeight: entry.displayHeight,
      approxSizeBytes: entry.approxSizeBytes,
    };
  });

  return { heights, qualityOptions, hasVideo: hasAnyVideo };
}

/**
 * Chooses playlist flags so:
 * - Single videos carrying a `&list=` param (e.g. YouTube Mix) extract the video (`--no-playlist`)
 * - Standalone `/playlist` URLs inspect playlist metadata quickly (`--flat-playlist`)
 * - Multi-media posts & generic embedded video pages (Instagram carousels, X posts,
 *   Reddit galleries, HTML5 embeds) extract the first media item cleanly (`--playlist-items 1`)
 */
function buildPlaylistArgs(rawUrl: string, mode: "info" | "download"): string[] {
  try {
    const parsed = new URL(rawUrl);
    const hasVideoId = parsed.searchParams.has("v");
    const hasListId = parsed.searchParams.has("list");

    if (hasVideoId && hasListId) {
      return ["--no-playlist"];
    }

    if (
      mode === "info" &&
      !hasVideoId &&
      (parsed.pathname.includes("/playlist") || parsed.pathname.includes("/sets/"))
    ) {
      return ["--flat-playlist", "--playlist-items", "1:25"];
    }
  } catch {
    // ignore URL parse error
  }

  return ["--playlist-items", "1"];
}

function getFfprobePath(): string {
  const ffmpegPath = getConfig().ffmpegPath;
  if (ffmpegPath === "ffmpeg") return "ffprobe";
  if (ffmpegPath.endsWith("ffmpeg")) {
    return `${ffmpegPath.slice(0, -6)}ffprobe`;
  }
  return "ffprobe";
}

/**
 * Probes a direct stream URL with ffprobe (restricted to HTTP/HTTPS protocols)
 * to extract duration and resolution when yt-dlp doesn't handle the page.
 */
async function probeDirectStream(streamUrl: string): Promise<{
  duration: number | null;
  width: number | null;
  height: number | null;
  hasVideo: boolean;
}> {
  try {
    const res = await runBinary(
      getFfprobePath(),
      [
        "-v",
        "error",
        "-protocol_whitelist",
        "http,https,tcp,tls,crypto",
        "-show_entries",
        "format=duration:stream=codec_type,width,height",
        "-of",
        "json",
        "--",
        streamUrl,
      ],
      { timeoutMs: 8_000 },
    );

    if (res.code !== 0) {
      return { duration: null, width: null, height: null, hasVideo: true };
    }

    const parsed = JSON.parse(res.stdout) as {
      format?: { duration?: string };
      streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
    };

    const durNum = parsed.format?.duration ? Number.parseFloat(parsed.format.duration) : NaN;
    const duration = Number.isFinite(durNum) && durNum > 0 ? Math.round(durNum) : null;

    const videoStream = parsed.streams?.find((s) => s.codec_type === "video");
    const hasAudio = parsed.streams?.some((s) => s.codec_type === "audio") ?? false;
    const hasVideo = Boolean(videoStream) || !hasAudio;

    return {
      duration,
      width: videoStream?.width ?? null,
      height: videoStream?.height ?? null,
      hasVideo,
    };
  } catch {
    return { duration: null, width: null, height: null, hasVideo: true };
  }
}

function parseYtDlpInfoJson(
  parsed: Record<string, unknown>,
  fallbackUrl: string,
): MediaInfo {
  const cfg = getConfig();
  const entries = Array.isArray(parsed.entries)
    ? parsed.entries.filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
    : [];

  const isPlaylist = parsed._type === "playlist" && entries.length > 1;
  const primary =
    parsed._type === "playlist" && entries.length > 0 && !Array.isArray(parsed.formats)
      ? entries[0]
      : parsed;

  const durationRaw =
    typeof primary.duration === "number"
      ? primary.duration
      : typeof parsed.duration === "number"
        ? parsed.duration
        : null;

  if (durationRaw !== null && durationRaw > cfg.maxDurationMin * 60) {
    throw new Error("This video exceeds the maximum allowed duration");
  }

  let thumbnail: string | null =
    (typeof primary.thumbnail === "string" && primary.thumbnail) ||
    (typeof parsed.thumbnail === "string" && parsed.thumbnail) ||
    null;

  const thumbs = Array.isArray(primary.thumbnails)
    ? primary.thumbnails
    : Array.isArray(parsed.thumbnails)
      ? parsed.thumbnails
      : [];
  if (!thumbnail && thumbs.length > 0) {
    const lastThumb = thumbs[thumbs.length - 1] as Record<string, unknown>;
    if (typeof lastThumb?.url === "string") {
      thumbnail = lastThumb.url;
    }
  }

  const uploader =
    (typeof primary.uploader === "string" && primary.uploader) ||
    (typeof primary.channel === "string" && primary.channel) ||
    (typeof primary.creator === "string" && primary.creator) ||
    (typeof parsed.uploader === "string" && parsed.uploader) ||
    null;

  const site =
    (typeof primary.extractor_key === "string" && primary.extractor_key) ||
    (typeof parsed.extractor_key === "string" && parsed.extractor_key) ||
    (typeof primary.extractor === "string" && primary.extractor) ||
    new URL(fallbackUrl).hostname.replace(/^www\./i, "");

  const title =
    (typeof parsed.title === "string" && parsed.title.trim()) ||
    (typeof primary.title === "string" && primary.title.trim()) ||
    "Untitled Media";

  const formatsSource = Array.isArray(primary.formats)
    ? primary.formats
    : parsed.formats;

  const { heights, qualityOptions, hasVideo: formatsHaveVideo } =
    extractQualityOptions(formatsSource);

  // Determine whether video is available even when formats array is omitted (e.g. direct single stream or flat playlist)
  const vcodec = typeof primary.vcodec === "string" ? primary.vcodec : "";
  const ext = typeof primary.ext === "string" ? primary.ext.toLowerCase() : "";
  const audioOnlyExts = new Set(["mp3", "m4a", "aac", "wav", "ogg", "opus", "flac"]);
  const hasVideo =
    formatsHaveVideo ||
    isPlaylist ||
    (vcodec !== "none" && !audioOnlyExts.has(ext));

  return {
    title,
    thumbnail,
    duration: durationRaw,
    uploader,
    site,
    isPlaylist,
    playlistCount: isPlaylist ? entries.length : undefined,
    heights,
    qualityOptions,
    maxFilesizeMb: cfg.maxFilesizeMb,
    hasVideo,
  };
}

async function runYtDlpInfoOnce(targetUrl: string): Promise<SpawnOutput> {
  const cfg = getConfig();
  const playlistArgs = buildPlaylistArgs(targetUrl, "info");
  const baseArgs = [
    "--dump-single-json",
    ...playlistArgs,
    "--no-warnings",
    "--no-exec",
    "--skip-download",
    ...buildOptionalArgs(),
  ];

  let result = await runBinary(cfg.ytdlpPath, [...baseArgs, "--", targetUrl], {
    timeoutMs: 45_000,
  });

  if (result.code !== 0 && isRetryableError(result.stderr)) {
    logMessage("info", "Retrying yt-dlp info extraction with alternate options");
    result = await runBinary(
      cfg.ytdlpPath,
      [...baseArgs, "--force-ipv4", "--no-cache-dir", "--", targetUrl],
      { timeoutMs: 45_000 },
    );
  }

  return result;
}

/**
 * Fetches metadata and available video qualities for a validated URL.
 * Falls back to HTML/OpenGraph/iframe/direct-stream media discovery when yt-dlp
 * does not natively recognize the webpage.
 */
export async function getMediaInfo(url: string): Promise<MediaInfo> {
  const cfg = getConfig();
  const result = await runYtDlpInfoOnce(url);

  if (result.code === 0) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    } catch {
      throw new Error("Could not parse metadata returned by yt-dlp");
    }
    return parseYtDlpInfoJson(parsed, url);
  }

  // Fallback: inspect webpage for embedded players, <video>/<audio> tags, OpenGraph streams, or direct media
  if (shouldAttemptWebpageFallback(result.stderr)) {
    logMessage("info", "Attempting fallback webpage media discovery");
    const discovered = await discoverMediaFromWebpage(url).catch(() => null);

    if (discovered) {
      // Try yt-dlp on the discovered embedded/stream URL first (e.g. Vimeo/YouTube iframe or HLS manifest)
      const subResult = await runYtDlpInfoOnce(discovered.mediaUrl);
      if (subResult.code === 0) {
        try {
          const parsed = JSON.parse(subResult.stdout) as Record<string, unknown>;
          const info = parseYtDlpInfoJson(parsed, discovered.mediaUrl);
          return {
            ...info,
            title:
              info.title && info.title !== "Untitled Media"
                ? info.title
                : discovered.title,
            thumbnail: info.thumbnail || discovered.thumbnail,
          };
        } catch {
          // Continue to direct stream probe below
        }
      }

      // Direct stream fallback via ffprobe
      const probe = await probeDirectStream(discovered.mediaUrl);
      if (probe.duration !== null && probe.duration > cfg.maxDurationMin * 60) {
        throw new Error("This video exceeds the maximum allowed duration");
      }

      const hasVideo = !discovered.isAudioOnly && probe.hasVideo;
      const heights: number[] = [];
      const qualityOptions: QualityOption[] = [];

      if (hasVideo && probe.height && probe.height >= 144 && probe.height <= 4320) {
        const displayHeight =
          probe.width && probe.width > 0
            ? Math.min(probe.width, probe.height)
            : probe.height;
        heights.push(probe.height);
        qualityOptions.push({
          height: probe.height,
          displayHeight,
          approxSizeBytes: discovered.approxSizeBytes,
        });
      }

      return {
        title: discovered.title,
        thumbnail: discovered.thumbnail,
        duration: probe.duration,
        uploader: null,
        site: discovered.site,
        isPlaylist: false,
        heights,
        qualityOptions,
        maxFilesizeMb: cfg.maxFilesizeMb,
        hasVideo,
      };
    }
  }

  throw new Error(result.stderr || "yt-dlp failed to fetch media info");
}

/**
 * Downloads and converts a direct stream URL into MP4 or MP3 using ffmpeg safely
 * (restricted to HTTP/HTTPS network protocols only).
 */
async function downloadDirectWithFfmpeg(params: {
  streamUrl: string;
  type: "video" | "audio";
  height?: number;
  audioBitrate?: AudioBitrate;
  isAudioOnlySource: boolean;
  tempDir: string;
  title: string;
  jobId: string;
  signal?: AbortSignal;
}): Promise<DownloadResult> {
  const cfg = getConfig();
  const jobs = getJobManager();
  const maxBytes = cfg.maxFilesizeMb * 1024 * 1024;
  const ext = params.type === "audio" ? "mp3" : "mp4";
  const outPath = path.join(params.tempDir, `media.${ext}`);

  jobs.update(params.jobId, {
    stage: params.type === "audio" ? "converting" : "downloading",
    percent: 50,
    speed: null,
    eta: null,
  });

  const args: string[] = [
    "-y",
    "-protocol_whitelist",
    "http,https,tcp,tls,crypto",
  ];

  if (params.type === "audio") {
    const bitrate = params.audioBitrate ? `${params.audioBitrate}k` : "320k";
    args.push(
      "-i",
      params.streamUrl,
      "-vn",
      "-c:a",
      "libmp3lame",
      "-b:a",
      bitrate,
      "-fs",
      String(maxBytes),
      outPath,
    );
  } else if (params.isAudioOnlySource) {
    // Wrap an audio-only stream in a clean 1280x720 H.264 + AAC MP4 container
    args.push(
      "-f",
      "lavfi",
      "-i",
      "color=c=0x11111b:s=1280x720:r=15",
      "-i",
      params.streamUrl,
      "-shortest",
      "-c:v",
      "libx264",
      "-tune",
      "stillimage",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-movflags",
      "+faststart",
      "-fs",
      String(maxBytes),
      outPath,
    );
  } else {
    args.push("-i", params.streamUrl);
    if (params.height && params.height > 0) {
      // Scale down only if larger than requested height, preserving aspect ratio (even dimensions)
      args.push(
        "-vf",
        `scale=-2:'min(${params.height},ih)'`,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "22",
      );
    } else {
      args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "21");
    }
    args.push(
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-movflags",
      "+faststart",
      "-fs",
      String(maxBytes),
      outPath,
    );
  }

  const res = await runBinary(cfg.ffmpegPath, args, {
    timeoutMs: cfg.downloadTimeoutSec * 1000,
    signal: params.signal,
  });

  if (res.code !== 0) {
    throw new Error(res.stderr || "FFmpeg failed to download or convert stream");
  }

  const stat = await fs.stat(outPath);
  if (stat.size >= maxBytes - 1024) {
    throw new Error("File exceeds the maximum file size");
  }

  jobs.update(params.jobId, {
    stage: "ready",
    percent: 100,
    speed: null,
    eta: null,
  });

  return {
    filePath: outPath,
    size: stat.size,
    contentType: ext === "mp3" ? "audio/mpeg" : "video/mp4",
    extension: ext,
    title: params.title || "download",
  };
}

/**
 * Converts a local audio-only file into a playable MP4 video (dark canvas + AAC)
 * when a user requests MP4 from an audio-only source (e.g. SoundCloud).
 */
async function wrapLocalAudioIntoMp4(
  audioPath: string,
  tempDir: string,
  signal?: AbortSignal,
): Promise<string> {
  const cfg = getConfig();
  const outMp4 = path.join(tempDir, "wrapped_video.mp4");
  const res = await runBinary(
    cfg.ffmpegPath,
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x11111b:s=1280x720:r=15",
      "-i",
      audioPath,
      "-shortest",
      "-c:v",
      "libx264",
      "-tune",
      "stillimage",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-movflags",
      "+faststart",
      outMp4,
    ],
    {
      timeoutMs: cfg.downloadTimeoutSec * 1000,
      signal,
    },
  );
  if (res.code !== 0) {
    throw new Error(res.stderr || "Failed to wrap audio into MP4");
  }
  await fs.rm(audioPath, { force: true }).catch(() => {});
  return outMp4;
}

/**
 * Downloads and merges/converts media into tempDir, emitting SSE progress updates.
 */
export async function downloadMedia(params: {
  url: string;
  type: "video" | "audio";
  height?: number;
  audioBitrate?: AudioBitrate;
  jobId: string;
  tempDir: string;
  signal?: AbortSignal;
}): Promise<DownloadResult> {
  const { url, type, height, audioBitrate, jobId, tempDir, signal } = params;
  const cfg = getConfig();
  const jobs = getJobManager();

  jobs.update(jobId, {
    stage: "fetching",
    percent: 0,
    speed: null,
    eta: null,
  });

  const outputTemplate = path.join(tempDir, "media.%(ext)s");
  const expectedExt = type === "audio" ? "mp3" : "mp4";

  const formatArgs: string[] = [];
  if (type === "audio") {
    formatArgs.push(
      "-f",
      "bestaudio/best",
      "-x",
      "--audio-format",
      "mp3",
      "--audio-quality",
      audioBitrate ? `${audioBitrate}K` : "0",
    );
  } else {
    // Prioritize highest available resolution first (4K/2K/8K supported),
    // with fallback to `bestaudio/best` so audio-only sources (like SoundCloud) also succeed.
    const videoFormat =
      height && Number.isFinite(height) && height > 0
        ? `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/bestvideo+bestaudio/best`
        : "bestvideo+bestaudio/best";
    formatArgs.push(
      "-f",
      videoFormat,
      "-S",
      "res,fps,ext:mp4:m4a,vcodec:h264,acodec:m4a",
      "--merge-output-format",
      "mp4",
      "--postprocessor-args",
      "Merger+ffmpeg:-movflags +faststart",
    );
  }

  let detectedTitle = "download";
  let sawDownloadProgress = false;

  const handleLine = (line: string) => {
    if (line.startsWith("TITLE|")) {
      const t = line.slice("TITLE|".length).trim();
      if (t && t !== "NA") {
        detectedTitle = t;
      }
      return;
    }

    if (line.startsWith("PROGRESS|")) {
      sawDownloadProgress = true;
      const [, rawPct, rawSpeed, rawEta] = line.split("|");
      const pctNum = Number.parseFloat((rawPct || "0").replace("%", "").trim());
      const percent = Number.isFinite(pctNum)
        ? Math.min(99, Math.max(0, Math.round(pctNum)))
        : 0;
      const speed =
        rawSpeed && rawSpeed.trim() !== "NA" && rawSpeed.trim() !== "Unknown"
          ? rawSpeed.trim()
          : null;
      const eta =
        rawEta && rawEta.trim() !== "NA" && rawEta.trim() !== "Unknown"
          ? rawEta.trim()
          : null;

      jobs.update(jobId, {
        stage: "downloading",
        percent,
        speed,
        eta,
      });
      return;
    }

    if (line.includes("[Merger]") || line.includes("Merging formats")) {
      jobs.update(jobId, {
        stage: "merging",
        percent: 99,
        speed: null,
        eta: null,
      });
      return;
    }

    if (line.includes("[ExtractAudio]") || (line.includes("Destination:") && type === "audio")) {
      jobs.update(jobId, {
        stage: "converting",
        percent: 99,
        speed: null,
        eta: null,
      });
    }
  };

  const runYtDlpDownload = async (targetUrl: string): Promise<SpawnOutput> => {
    const playlistArgs = buildPlaylistArgs(targetUrl, "download");
    const baseArgs = [
      ...playlistArgs,
      "--no-warnings",
      "--no-exec",
      "--no-mtime",
      "--newline",
      "--max-filesize",
      `${cfg.maxFilesizeMb}M`,
      "--progress-template",
      "download:PROGRESS|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s",
      "--print",
      "before_dl:TITLE|%(title)s",
      "-o",
      outputTemplate,
      ...formatArgs,
      ...buildOptionalArgs(),
    ];

    sawDownloadProgress = false;
    let res = await runBinary(cfg.ytdlpPath, [...baseArgs, "--", targetUrl], {
      timeoutMs: cfg.downloadTimeoutSec * 1000,
      signal,
      onLine: handleLine,
    });

    if (res.code !== 0 && !sawDownloadProgress && isRetryableError(res.stderr)) {
      logMessage("info", "Retrying yt-dlp download with alternate options");
      res = await runBinary(
        cfg.ytdlpPath,
        [...baseArgs, "--force-ipv4", "--no-cache-dir", "--", targetUrl],
        {
          timeoutMs: cfg.downloadTimeoutSec * 1000,
          signal,
          onLine: handleLine,
        },
      );
    }

    return res;
  };

  let result = await runYtDlpDownload(url);

  const checkMaxFilesizeHit = (out: SpawnOutput) => {
    const combined = `${out.stdout}\n${out.stderr}`.toLowerCase();
    if (combined.includes("file is larger than max-filesize")) {
      throw new Error("File is larger than max-filesize");
    }
  };

  checkMaxFilesizeHit(result);

  // If yt-dlp didn't support the webpage directly, try discovering embedded/direct media
  if (result.code !== 0 && shouldAttemptWebpageFallback(result.stderr)) {
    logMessage("info", "Attempting fallback media discovery for download");
    const discovered = await discoverMediaFromWebpage(url).catch(() => null);

    if (discovered) {
      detectedTitle = discovered.title || detectedTitle;

      if (discovered.kind === "embed") {
        result = await runYtDlpDownload(discovered.mediaUrl);
        checkMaxFilesizeHit(result);
      }

      if (result.code !== 0) {
        return downloadDirectWithFfmpeg({
          streamUrl: discovered.mediaUrl,
          type,
          height,
          audioBitrate,
          isAudioOnlySource: discovered.isAudioOnly,
          tempDir,
          title: detectedTitle,
          jobId,
          signal,
        });
      }
    }
  }

  if (result.code !== 0) {
    throw new Error(result.stderr || "yt-dlp failed to download media");
  }

  // Locate the produced output file in tempDir
  const files = await fs.readdir(tempDir);
  const candidates = files.filter(
    (f) => !f.endsWith(".part") && !f.endsWith(".ytdl") && !f.endsWith(".temp"),
  );

  const chosenName =
    candidates.find((f) => f.toLowerCase().endsWith(`.${expectedExt}`)) ||
    candidates[0];

  if (!chosenName) {
    throw new Error("File is larger than max-filesize or no output file was created");
  }

  let filePath = path.join(tempDir, chosenName);
  let actualExt = path.extname(chosenName).replace(/^\./, "").toLowerCase() || expectedExt;

  // If the user asked for MP4 video, ensure the output is an actual playable .mp4
  if (type === "video" && actualExt !== "mp4") {
    jobs.update(jobId, {
      stage: "merging",
      percent: 99,
      speed: null,
      eta: null,
    });
    const audioExts = new Set(["mp3", "m4a", "aac", "wav", "ogg", "opus", "flac"]);
    if (audioExts.has(actualExt)) {
      filePath = await wrapLocalAudioIntoMp4(filePath, tempDir, signal);
    } else {
      // Remux/transcode non-mp4 video container (e.g. webm/mkv/ts) into MP4
      const remuxedPath = path.join(tempDir, "remuxed.mp4");
      const remux = await runBinary(
        cfg.ffmpegPath,
        [
          "-y",
          "-i",
          filePath,
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-crf",
          "21",
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-movflags",
          "+faststart",
          remuxedPath,
        ],
        {
          timeoutMs: cfg.downloadTimeoutSec * 1000,
          signal,
        },
      );
      if (remux.code === 0) {
        await fs.rm(filePath, { force: true }).catch(() => {});
        filePath = remuxedPath;
      }
    }
    actualExt = "mp4";
  }

  const stat = await fs.stat(filePath);
  const maxBytes = cfg.maxFilesizeMb * 1024 * 1024;

  if (stat.size > maxBytes) {
    throw new Error("File exceeds the maximum file size");
  }

  const contentType =
    actualExt === "mp3"
      ? "audio/mpeg"
      : actualExt === "mp4"
        ? "video/mp4"
        : "application/octet-stream";

  jobs.update(jobId, {
    stage: "ready",
    percent: 100,
    speed: null,
    eta: null,
  });

  return {
    filePath,
    size: stat.size,
    contentType,
    extension: actualExt,
    title: detectedTitle,
  };
}

/**
 * Checks yt-dlp version and ffmpeg availability for /api/health.
 */
export async function checkHealth(): Promise<{
  ok: boolean;
  ytdlp: { available: boolean; version: string | null };
  ffmpeg: { available: boolean; version: string | null };
}> {
  const cfg = getConfig();

  const [ytdlpCheck, ffmpegCheck] = await Promise.all([
    runBinary(cfg.ytdlpPath, ["--version"], { timeoutMs: 5000 })
      .then((res) => ({
        available: res.code === 0,
        version: res.code === 0 ? res.stdout.trim() : null,
      }))
      .catch(() => ({ available: false, version: null })),
    runBinary(cfg.ffmpegPath, ["-version"], { timeoutMs: 5000 })
      .then((res) => ({
        available: res.code === 0,
        version: res.code === 0 ? res.stdout.split("\n")[0]?.trim() || "available" : null,
      }))
      .catch(() => ({ available: false, version: null })),
  ]);

  return {
    ok: ytdlpCheck.available && ffmpegCheck.available,
    ytdlp: ytdlpCheck,
    ffmpeg: ffmpegCheck,
  };
}
