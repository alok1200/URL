import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { getConfig, logMessage } from "./config";
import { discoverMediaFromWebpage } from "./fallback-extractor";
import { getUpstreamRefusal } from "./error-mapper";
import { getJobManager } from "./job-manager";
import { sanitizeFilename } from "./sanitize";
import { resolveRuntimeBinaries } from "./serverless-bins";
import { createZipFromFiles } from "./zip";

export interface QualityOption {
  height: number;
  displayHeight: number;
  approxSizeBytes: number | null;
}

export interface PlaylistEntryItem {
  index: number;
  id: string;
  title: string;
  duration: number | null;
  uploader: string | null;
  url: string | null;
}

export type AudioBitrate = "320" | "192" | "128" | "96";

export interface MediaInfo {
  title: string;
  playlistTitle?: string;
  thumbnail: string | null;
  duration: number | null;
  uploader: string | null;
  site: string;
  isPlaylist: boolean;
  isStandalonePlaylist?: boolean;
  playlistCount?: number;
  entries?: PlaylistEntryItem[];
  heights: number[];
  qualityOptions: QualityOption[];
  maxFilesizeMb: number;
  hasVideo: boolean;
  serverless?: boolean;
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

const STANDARD_PLAYLIST_HEIGHTS = [2160, 1440, 1080, 720, 480, 360];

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
  return !getUpstreamRefusal(stderr) && !NON_RETRYABLE_PATTERNS.some((pattern) => lower.includes(pattern));
}

function shouldAttemptWebpageFallback(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  if (
    getUpstreamRefusal(stderr) ||
    lower.includes("drm") ||
    lower.includes("widevine") ||
    lower.includes("playready") ||
    lower.includes("fairplay") ||
    lower.includes("private video") ||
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
    lower.includes("unable to extract") ||
    lower.includes("rate-limit reached") ||
    lower.includes("requested content is not available")
  );
}

function buildOptionalArgs(resolvedFfmpegPath?: string): string[] {
  const cfg = getConfig();
  const args: string[] = [
    "--js-runtimes",
    "deno",
    "--js-runtimes",
    `node:${process.execPath}`,
  ];

  if (cfg.cookiesFile) {
    args.push("--cookies", cfg.cookiesFile);
  } else if (cfg.cookiesFromBrowser && !process.env.VERCEL) {
    args.push("--cookies-from-browser", cfg.cookiesFromBrowser);
  }
  if (cfg.proxyUrl) {
    args.push("--proxy", cfg.proxyUrl);
  }
  const ff = resolvedFfmpegPath || cfg.ffmpegPath;
  if (ff && ff !== "ffmpeg") {
    args.push("--ffmpeg-location", ff);
  }

  return args;
}

function buildSpawnEnv(extraDir?: string): NodeJS.ProcessEnv {
  const currentPath = process.env.PATH ?? "";
  if (process.platform === "win32") {
    return process.env;
  }
  const extraDirs = [extraDir, "/opt/homebrew/bin", "/usr/local/bin"].filter(
    (d): d is string => Boolean(d),
  );
  const parts = currentPath.split(":").filter(Boolean);
  for (const dir of extraDirs) {
    if (!parts.includes(dir)) {
      parts.unshift(dir);
    }
  }
  return {
    ...process.env,
    PATH: parts.join(":"),
  };
}

/**
 * Runs a binary using spawn with an argument array (never a shell string).
 * Uses an inactivity timer that resets whenever stdout/stderr output arrives,
 * so multi-hour videos and huge playlists never time out while actively downloading.
 */
function runBinary(
  binary: string,
  args: string[],
  options: {
    inactivityTimeoutMs: number;
    signal?: AbortSignal;
    onLine?: (line: string) => void;
    collectStdout?: boolean;
    extraPathDir?: string;
  },
): Promise<SpawnOutput> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();
    const detached = process.platform !== "win32";
    const child = spawn(binary, args, {
      detached,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSpawnEnv(options.extraPathDir),
    });

    const collectStdout = options.collectStdout ?? true;
    let stdout = "";
    let stderr = "";
    let lineBuffer = "";
    let timedOut = false;
    let aborted = false;

    let forceKill: ReturnType<typeof setTimeout> | undefined;
    const sendSignal = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      if (detached) {
        try {
          process.kill(-child.pid, signal);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ESRCH") child.kill(signal);
        }
      } else {
        child.kill(signal);
      }
    };
    const killChild = () => {
      if (forceKill) return;
      sendSignal("SIGTERM");
      forceKill = setTimeout(() => sendSignal("SIGKILL"), 3000);
      forceKill.unref();
    };

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const resetInactivityTimer = () => {
      if (timeout) clearTimeout(timeout);
      if (options.inactivityTimeoutMs > 0) {
        timeout = setTimeout(() => {
          timedOut = true;
          killChild();
        }, options.inactivityTimeoutMs);
      }
    };
    resetInactivityTimer();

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

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (text: string) => {
      resetInactivityTimer();
      if (collectStdout) {
        stdout += text;
      }

      if (options.onLine) {
        lineBuffer += text;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? "";
        for (const line of lines) {
          options.onLine(line);
        }
      }
    });

    child.stderr.on("data", (text: string) => {
      resetInactivityTimer();
      // Keep last 64KB of stderr so long playlists don't bloat memory
      stderr = (stderr + text).slice(-65536);

      if (options.onLine) {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) options.onLine(line);
        }
      }
    });

    child.on("error", (err) => {
      if (timeout) clearTimeout(timeout);
      clearTimeout(forceKill);
      options.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      if (timeout) clearTimeout(timeout);
      clearTimeout(forceKill);
      options.signal?.removeEventListener("abort", onAbort);

      if (options.onLine && lineBuffer.trim()) {
        options.onLine(lineBuffer);
      }

      if (timedOut) {
        reject(new Error("Process timed out due to inactivity"));
        return;
      }
      if (aborted) {
        reject(options.signal?.reason ?? new Error("Download cancelled"));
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

function analyzeUrlPlaylistShape(rawUrl: string): {
  isStandalonePlaylist: boolean;
  embeddedPlaylistUrl: string | null;
  singleVideoUrl: string | null;
  isInfiniteRadioMix: boolean;
} {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    const isShortLink = host === "youtu.be";
    const isYoutube = isShortLink || host === "youtube.com" || host.endsWith(".youtube.com");
    const videoId = isShortLink ? parsed.pathname.split("/")[1] : parsed.searchParams.get("v");
    const list = parsed.searchParams.get("list");
    const isInfiniteRadioMix = Boolean(isYoutube && list?.startsWith("RD"));

    if (isYoutube && videoId && list) {
      const singleVideoUrl = new URL(parsed);
      for (const param of ["list", "index", "start_radio"]) {
        singleVideoUrl.searchParams.delete(param);
      }
      return {
        isStandalonePlaylist: false,
        embeddedPlaylistUrl: isInfiniteRadioMix
          ? rawUrl
          : `https://www.youtube.com/playlist?list=${encodeURIComponent(list)}`,
        singleVideoUrl: singleVideoUrl.toString(),
        isInfiniteRadioMix,
      };
    }

    if (
      !videoId &&
      (parsed.pathname.includes("/playlist") ||
        parsed.pathname.includes("/sets/") ||
        parsed.pathname.includes("/album/") ||
        parsed.pathname.includes("/albums/"))
    ) {
      return {
        isStandalonePlaylist: true,
        embeddedPlaylistUrl: null,
        singleVideoUrl: null,
        isInfiniteRadioMix,
      };
    }
  } catch {
    // ignore
  }

  return {
    isStandalonePlaylist: false,
    embeddedPlaylistUrl: null,
    singleVideoUrl: null,
    isInfiniteRadioMix: false,
  };
}

function extractPlaylistEntries(
  rawEntries: unknown,
  parentUrl?: string,
): PlaylistEntryItem[] {
  if (!Array.isArray(rawEntries)) return [];
  const items: PlaylistEntryItem[] = [];
  let isYoutubeParent = false;
  try {
    if (parentUrl) {
      const h = new URL(parentUrl).hostname.toLowerCase();
      isYoutubeParent = h.includes("youtube.com") || h.includes("youtu.be");
    }
  } catch {
    // ignore
  }

  rawEntries.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object") return;
    const entry = raw as Record<string, unknown>;
    const title =
      typeof entry.title === "string" && entry.title.trim()
        ? entry.title.trim()
        : `Item ${idx + 1}`;
    if (title === "[Deleted video]" || title === "[Private video]") {
      return;
    }
    const id =
      typeof entry.id === "string" && entry.id
        ? entry.id
        : String(idx + 1);
    const duration =
      typeof entry.duration === "number" && Number.isFinite(entry.duration)
        ? entry.duration
        : null;
    const uploader =
      (typeof entry.uploader === "string" && entry.uploader) ||
      (typeof entry.channel === "string" && entry.channel) ||
      null;

    let itemUrl: string | null = null;
    if (typeof entry.webpage_url === "string" && /^https?:\/\//i.test(entry.webpage_url)) {
      itemUrl = entry.webpage_url;
    } else if (typeof entry.url === "string" && /^https?:\/\//i.test(entry.url)) {
      itemUrl = entry.url;
    } else if (isYoutubeParent && typeof entry.id === "string" && /^[a-zA-Z0-9_-]{11}$/.test(entry.id)) {
      itemUrl = `https://www.youtube.com/watch?v=${entry.id}`;
    }

    items.push({
      index: idx + 1,
      id,
      title,
      duration,
      uploader,
      url: itemUrl,
    });
  });

  return items;
}

function getFfprobePath(): string {
  const ffmpeg = getConfig().ffmpegPath;
  const probe = ffmpeg.replace(/(^|[/\\])ffmpeg(\.exe)?$/i, "$1ffprobe$2");
  return probe === ffmpeg ? "ffprobe" : probe;
}

function parseFfmpegBannerProbe(stderr: string): {
  duration: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  hasVideo: boolean;
  hasAudio: boolean;
} {
  let duration: number | null = null;
  const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
  if (durMatch) {
    const secs =
      Number(durMatch[1]) * 3600 +
      Number(durMatch[2]) * 60 +
      Number.parseFloat(durMatch[3]);
    if (Number.isFinite(secs) && secs > 0) {
      duration = Math.round(secs);
    }
  }

  const videoMatch = stderr.match(/Stream #\d+:\d+[^\r\n]*Video:\s*([a-z0-9_]+)[^\r\n]*/i);
  const audioMatch = stderr.match(/Stream #\d+:\d+[^\r\n]*Audio:\s*([a-z0-9_]+)/i);
  let width: number | null = null;
  let height: number | null = null;
  if (videoMatch) {
    const dimMatch = videoMatch[0].match(/,\s*(\d{2,5})x(\d{2,5})(?:[\s,\[])/);
    if (dimMatch) {
      width = Number.parseInt(dimMatch[1], 10);
      height = Number.parseInt(dimMatch[2], 10);
    }
  }

  return {
    duration,
    width,
    height,
    videoCodec: videoMatch?.[1]?.toLowerCase() ?? null,
    hasVideo: Boolean(videoMatch),
    hasAudio: Boolean(audioMatch),
  };
}

async function getLocalDuration(filePath: string, signal?: AbortSignal): Promise<number | undefined> {
  const bins = await resolveRuntimeBinaries();
  const result = await runBinary(
    getFfprobePath(),
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", filePath],
    { inactivityTimeoutMs: 8000, signal, extraPathDir: bins.extraPathDir },
  ).catch(() => null);
  signal?.throwIfAborted();
  const duration = Number(result?.stdout.trim());
  if (result?.code === 0 && Number.isFinite(duration)) {
    return duration;
  }

  // Fallback to `ffmpeg -hide_banner -i` when ffprobe is absent (e.g. serverless ffmpeg-static)
  const ffRes = await runBinary(
    bins.ffmpegPath,
    ["-hide_banner", "-i", filePath],
    { inactivityTimeoutMs: 8000, signal, extraPathDir: bins.extraPathDir },
  ).catch(() => null);
  signal?.throwIfAborted();
  const parsed = ffRes ? parseFfmpegBannerProbe(ffRes.stderr) : null;
  return parsed?.duration ?? undefined;
}

function buildRefererHeadersForFfmpeg(refererUrl?: string): string[] {
  if (!refererUrl) return [];
  try {
    const cleanRef = refererUrl.replace(/[\r\n]/g, "");
    const origin = new URL(cleanRef).origin;
    return [
      "-headers",
      `Referer: ${cleanRef}\r\nOrigin: ${origin}\r\n`,
    ];
  } catch {
    return [];
  }
}

function buildRefererArgsForYtDlp(refererUrl?: string): string[] {
  if (!refererUrl) return [];
  try {
    const cleanRef = refererUrl.replace(/[\r\n]/g, "");
    const origin = new URL(cleanRef).origin;
    return [
      "--referer",
      cleanRef,
      "--add-header",
      `Origin:${origin}`,
    ];
  } catch {
    return [];
  }
}

async function probeDirectStream(
  streamUrl: string,
  refererUrl?: string,
  signal?: AbortSignal,
): Promise<{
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
        ...buildRefererHeadersForFfmpeg(refererUrl),
        "-show_entries",
        "format=duration:stream=codec_type,width,height",
        "-of",
        "json",
        "--",
        streamUrl,
      ],
      { inactivityTimeoutMs: 10_000, signal },
    );

    if (res.code !== 0) {
      // Fallback to `ffmpeg -hide_banner -i` when ffprobe is absent
      const bins = await resolveRuntimeBinaries();
      const ffRes = await runBinary(
        bins.ffmpegPath,
        [
          "-hide_banner",
          "-protocol_whitelist",
          "http,https,tcp,tls,crypto",
          ...buildRefererHeadersForFfmpeg(refererUrl),
          "-i",
          streamUrl,
        ],
        { inactivityTimeoutMs: 10_000, signal, extraPathDir: bins.extraPathDir },
      ).catch(() => null);
      signal?.throwIfAborted();
      if (ffRes?.stderr) {
        const info = parseFfmpegBannerProbe(ffRes.stderr);
        if (info.hasVideo || info.hasAudio) {
          return {
            duration: info.duration,
            width: info.width,
            height: info.height,
            hasVideo: info.hasVideo || !info.hasAudio,
          };
        }
      }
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
    signal?.throwIfAborted();
    return { duration: null, width: null, height: null, hasVideo: true };
  }
}

function parseYtDlpInfoJson(
  parsed: Record<string, unknown>,
  fallbackUrl: string,
  isStandalonePlaylist: boolean,
): MediaInfo {
  const cfg = getConfig();
  const rawEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
  const validEntries = rawEntries.filter(
    (e): e is Record<string, unknown> => Boolean(e && typeof e === "object"),
  );

  const playlistItems = extractPlaylistEntries(rawEntries, fallbackUrl);
  const isPlaylist = parsed._type === "playlist" && playlistItems.length > 1;

  const primary =
    parsed._type === "playlist" && validEntries.length > 0 && !Array.isArray(parsed.formats)
      ? validEntries[0]
      : parsed;

  const durationRaw = isPlaylist
    ? playlistItems.reduce((acc, item) => acc + (item.duration ?? 0), 0) || null
    : typeof primary.duration === "number"
      ? primary.duration
      : typeof parsed.duration === "number"
        ? parsed.duration
        : null;

  if (
    !isPlaylist &&
    cfg.maxDurationMin > 0 &&
    durationRaw !== null &&
    durationRaw > cfg.maxDurationMin * 60
  ) {
    throw new Error("This video exceeds the maximum allowed duration");
  }

  let thumbnail: string | null =
    (typeof parsed.thumbnail === "string" && parsed.thumbnail) ||
    (typeof primary.thumbnail === "string" && primary.thumbnail) ||
    null;

  const thumbs = Array.isArray(parsed.thumbnails) && parsed.thumbnails.length > 0
    ? parsed.thumbnails
    : Array.isArray(primary.thumbnails)
      ? primary.thumbnails
      : [];
  if (!thumbnail && thumbs.length > 0) {
    const lastThumb = thumbs[thumbs.length - 1] as Record<string, unknown>;
    if (typeof lastThumb?.url === "string") {
      thumbnail = lastThumb.url;
    }
  }

  const uploader =
    (typeof parsed.uploader === "string" && parsed.uploader) ||
    (typeof parsed.channel === "string" && parsed.channel) ||
    (typeof primary.uploader === "string" && primary.uploader) ||
    (typeof primary.channel === "string" && primary.channel) ||
    (typeof primary.creator === "string" && primary.creator) ||
    null;

  const site =
    (typeof parsed.extractor_key === "string" && parsed.extractor_key) ||
    (typeof primary.extractor_key === "string" && primary.extractor_key) ||
    (typeof primary.extractor === "string" && primary.extractor) ||
    new URL(fallbackUrl).hostname.replace(/^www\./i, "");

  const title =
    (typeof parsed.title === "string" && parsed.title.trim()) ||
    (typeof primary.title === "string" && primary.title.trim()) ||
    "Untitled Media";

  const formatsSource = Array.isArray(primary.formats)
    ? primary.formats
    : parsed.formats;

  let { heights, qualityOptions, hasVideo: formatsHaveVideo } =
    extractQualityOptions(formatsSource);

  const vcodec = typeof primary.vcodec === "string" ? primary.vcodec : "";
  const ext = typeof primary.ext === "string" ? primary.ext.toLowerCase() : "";
  const audioOnlyExts = new Set(["mp3", "m4a", "aac", "wav", "ogg", "opus", "flac"]);
  const isSoundCloudOrAudioSite = /soundcloud|bandcamp|mixcloud/i.test(site);

  const hasVideo = isSoundCloudOrAudioSite
    ? false
    : formatsHaveVideo ||
      isPlaylist ||
      (vcodec !== "none" && !audioOnlyExts.has(ext));

  // For flat playlists where per-item formats weren't fetched upfront, expose standard resolution stages
  if (isPlaylist && hasVideo && heights.length === 0) {
    heights = [...STANDARD_PLAYLIST_HEIGHTS];
    qualityOptions = heights.map((h) => ({
      height: h,
      displayHeight: h,
      approxSizeBytes: null,
    }));
  }

  return {
    title,
    playlistTitle: isPlaylist ? title : undefined,
    thumbnail,
    duration: durationRaw,
    uploader,
    site,
    isPlaylist,
    isStandalonePlaylist: isPlaylist ? isStandalonePlaylist : false,
    playlistCount: isPlaylist ? playlistItems.length : undefined,
    entries: isPlaylist ? playlistItems : undefined,
    heights,
    qualityOptions,
    maxFilesizeMb: cfg.maxFilesizeMb,
    hasVideo,
    serverless: Boolean(process.env.VERCEL),
  };
}

function hasInfoJson(stdout: string): boolean {
  return stdout.trimStart().startsWith("{");
}

async function runYtDlpInfoWithArgs(
  targetUrl: string,
  playlistArgs: string[],
  extraArgs: string[] = [],
  signal?: AbortSignal,
): Promise<SpawnOutput> {
  const bins = await resolveRuntimeBinaries();
  const baseArgs = [
    "--ignore-config",
    "--dump-single-json",
    "--ignore-errors",
    ...playlistArgs,
    ...extraArgs,
    "--no-exec",
    "--skip-download",
    ...buildOptionalArgs(bins.ffmpegPath),
  ];

  let result = await runBinary(bins.ytdlpPath, [...baseArgs, "--", targetUrl], {
    inactivityTimeoutMs: 20_000,
    signal,
    extraPathDir: bins.extraPathDir,
  });

  if (result.code !== 0 && !hasInfoJson(result.stdout) && isRetryableError(result.stderr)) {
    logMessage("info", "Retrying yt-dlp info extraction with alternate options");
    result = await runBinary(
      bins.ytdlpPath,
      [...baseArgs, "--force-ipv4", "--no-cache-dir", "--", targetUrl],
      { inactivityTimeoutMs: 20_000, signal, extraPathDir: bins.extraPathDir },
    );
  }

  return result;
}

/**
 * Fetches metadata, available video qualities, and full playlist items (if applicable).
 */
export async function getMediaInfo(url: string, requestSignal?: AbortSignal): Promise<MediaInfo> {
  const deadline = AbortSignal.timeout(50_000);
  const signal = requestSignal ? AbortSignal.any([requestSignal, deadline]) : deadline;
  const inspect = (target: string, playlistArgs: string[], extraArgs?: string[]) =>
    runYtDlpInfoWithArgs(target, playlistArgs, extraArgs, signal);
  const cfg = getConfig();
  const shape = analyzeUrlPlaylistShape(url);

  // Case 1: Standalone playlist URL (e.g. /playlist?list=..., /sets/..., /album/...)
  if (shape.isStandalonePlaylist) {
    const flatArgs = shape.isInfiniteRadioMix
      ? ["--flat-playlist", "--playlist-items", "1:200"]
      : ["--flat-playlist"];
    const plResult = await inspect(url, flatArgs);
    if (getUpstreamRefusal(plResult.stderr) && !hasInfoJson(plResult.stdout)) {
      throw new Error(plResult.stderr);
    }
    if (hasInfoJson(plResult.stdout)) {
      const parsed = JSON.parse(plResult.stdout) as Record<string, unknown>;
      return parseYtDlpInfoJson(parsed, url, true);
    }
  }

  // Case 2: Video URL that ALSO carries a playlist parameter (e.g. watch?v=...&list=PL... or RD...)
  if (shape.singleVideoUrl && shape.embeddedPlaylistUrl) {
    const flatArgs = shape.isInfiniteRadioMix
      ? ["--yes-playlist", "--flat-playlist", "--playlist-items", "1:200"]
      : ["--yes-playlist", "--flat-playlist"];

    const playlistAbort = new AbortController();
    const playlistSignal = AbortSignal.any([signal, playlistAbort.signal, AbortSignal.timeout(15_000)]);
    const playlistResult = runYtDlpInfoWithArgs(shape.embeddedPlaylistUrl, flatArgs, [], playlistSignal)
      .catch(() => null);

    try {
      const videoRes = await inspect(shape.singleVideoUrl, ["--no-playlist"]);
      if (!hasInfoJson(videoRes.stdout) && getUpstreamRefusal(videoRes.stderr)) {
        throw new Error(videoRes.stderr);
      }

      const plRes = await playlistResult;
      let parsedPlaylist: Record<string, unknown> | null = null;
      if (plRes && hasInfoJson(plRes.stdout)) {
        try {
          parsedPlaylist = JSON.parse(plRes.stdout) as Record<string, unknown>;
        } catch {
          // An invalid mix response should not prevent the video from loading.
        }
      }
      const entries = extractPlaylistEntries(parsedPlaylist?.entries, shape.embeddedPlaylistUrl);

      if (!hasInfoJson(videoRes.stdout)) {
        if (parsedPlaylist && entries.length > 1) {
          return parseYtDlpInfoJson(parsedPlaylist, shape.embeddedPlaylistUrl, true);
        }
        throw new Error(videoRes.stderr || "yt-dlp failed to fetch media info");
      }

      const parsedVideo = JSON.parse(videoRes.stdout) as Record<string, unknown>;
      const videoInfo = parseYtDlpInfoJson(parsedVideo, url, false);
      if (entries.length > 1) {
        return {
          ...videoInfo,
          isPlaylist: true,
          isStandalonePlaylist: false,
          playlistTitle:
            typeof parsedPlaylist?.title === "string" && parsedPlaylist.title.trim()
              ? parsedPlaylist.title.trim()
              : "Playlist",
          playlistCount: entries.length,
          entries,
        };
      }

      return videoInfo;
    } finally {
      playlistAbort.abort();
    }
  }

  // Case 3: Any other URL — inspect with --flat-playlist first to see if it's a multi-item playlist/carousel/set,
  // and if it's a single video, fetch full format details!
  const initialRes = await inspect(url, ["--flat-playlist"]);

  if (hasInfoJson(initialRes.stdout)) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(initialRes.stdout) as Record<string, unknown>;
    } catch {
      throw new Error("Could not parse metadata returned by yt-dlp");
    }

    if (parsed._type === "playlist" && Array.isArray(parsed.entries) && parsed.entries.length > 1) {
      return parseYtDlpInfoJson(parsed, url, true);
    }

    // If flat-playlist returned a 1-item wrapper without formats, fetch full formats for item 1
    if (parsed._type === "playlist" && !Array.isArray(parsed.formats)) {
      const fullSingle = await inspect(url, ["--playlist-items", "1"]);
      if (hasInfoJson(fullSingle.stdout)) {
        try {
          const fullParsed = JSON.parse(fullSingle.stdout) as Record<string, unknown>;
          return parseYtDlpInfoJson(fullParsed, url, false);
        } catch {
          // fall through
        }
      }
    }

    return parseYtDlpInfoJson(parsed, url, false);
  }

  // Fallback: inspect webpage for embedded players, <video>/<audio> tags, HLS/DASH streams, or direct media
  if (shouldAttemptWebpageFallback(initialRes.stderr)) {
    logMessage("info", "Attempting fallback webpage media discovery");
    const discovered = await discoverMediaFromWebpage(url, signal).catch(() => null);
    signal.throwIfAborted();

    if (discovered) {
      const multiEntries: PlaylistEntryItem[] | undefined =
        discovered.additionalStreams && discovered.additionalStreams.length > 1
          ? discovered.additionalStreams.map((s, idx) => ({
              index: idx + 1,
              id: String(idx + 1),
              title: s.title,
              duration: null,
              uploader: null,
              url: s.mediaUrl,
            }))
          : undefined;

      const refArgs = buildRefererArgsForYtDlp(discovered.refererUrl);
      const subResult = await inspect(
        discovered.mediaUrl,
        ["--playlist-items", "1"],
        refArgs,
      );
      if (hasInfoJson(subResult.stdout)) {
        try {
          const parsed = JSON.parse(subResult.stdout) as Record<string, unknown>;
          const info = parseYtDlpInfoJson(parsed, discovered.mediaUrl, false);
          return {
            ...info,
            title:
              info.title && info.title !== "Untitled Media"
                ? info.title
                : discovered.title,
            thumbnail: info.thumbnail || discovered.thumbnail,
            ...(multiEntries
              ? {
                  isPlaylist: true,
                  isStandalonePlaylist: false,
                  playlistTitle: discovered.title,
                  playlistCount: multiEntries.length,
                  entries: multiEntries,
                }
              : {}),
          };
        } catch {
          // Continue to direct stream probe below
        }
      }

      const probe = await probeDirectStream(discovered.mediaUrl, discovered.refererUrl, signal);
      if (
        cfg.maxDurationMin > 0 &&
        probe.duration !== null &&
        probe.duration > cfg.maxDurationMin * 60
      ) {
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
        playlistTitle: multiEntries ? discovered.title : undefined,
        thumbnail: discovered.thumbnail,
        duration: probe.duration,
        uploader: null,
        site: discovered.site,
        isPlaylist: Boolean(multiEntries),
        isStandalonePlaylist: false,
        playlistCount: multiEntries?.length,
        entries: multiEntries,
        heights,
        qualityOptions,
        maxFilesizeMb: cfg.maxFilesizeMb,
        hasVideo,
        serverless: Boolean(process.env.VERCEL),
      };
    }
  }

  throw new Error(initialRes.stderr || "yt-dlp failed to fetch media info");
}

async function downloadDirectWithFfmpeg(params: {
  streamUrl: string;
  refererUrl?: string;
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
  if (cfg.maxDurationMin > 0) {
    const probe = await probeDirectStream(params.streamUrl, params.refererUrl, params.signal);
    if (probe.duration !== null && probe.duration > cfg.maxDurationMin * 60) {
      throw new Error("This video exceeds the maximum allowed duration");
    }
  }
  const maxBytes = cfg.maxFilesizeMb > 0 ? cfg.maxFilesizeMb * 1024 * 1024 : 0;
  const ext = params.type === "audio" ? "mp3" : "mp4";
  const outPath = path.join(params.tempDir, `direct.${ext}`);

  jobs.update(params.jobId, {
    stage: params.type === "audio" ? "converting" : "downloading",
    percent: 50,
    speed: null,
    eta: null,
  });

  const args: string[] = [
    "-y",
  ];

  const inputArgs = [
    "-protocol_whitelist", "http,https,tcp,tls,crypto",
    ...buildRefererHeadersForFfmpeg(params.refererUrl),
    "-i", params.streamUrl,
  ];
  const fsLimitArgs = maxBytes > 0 ? ["-fs", String(maxBytes)] : [];

  if (params.type === "audio") {
    const bitrate = params.audioBitrate ? `${params.audioBitrate}k` : "320k";
    args.push(
      ...inputArgs,
      "-vn",
      "-c:a",
      "libmp3lame",
      "-b:a",
      bitrate,
      ...fsLimitArgs,
      outPath,
    );
  } else if (params.isAudioOnlySource) {
    args.push(
      "-f",
      "lavfi",
      "-i",
      "color=c=0x11111b:s=1280x720:r=15",
      ...inputArgs,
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
      ...fsLimitArgs,
      outPath,
    );
  } else {
    args.push(...inputArgs);
    if (params.height && params.height > 0) {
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
      ...fsLimitArgs,
      outPath,
    );
  }

  const bins = await resolveRuntimeBinaries();
  const res = await runBinary(bins.ffmpegPath, args, {
    inactivityTimeoutMs: cfg.downloadTimeoutSec * 1000,
    signal: params.signal,
    collectStdout: false,
    extraPathDir: bins.extraPathDir,
  });

  if (res.code !== 0) {
    throw new Error(res.stderr || "FFmpeg failed to download or convert stream");
  }

  const stat = await fs.stat(outPath);
  if (!stat.size) throw new Error("FFmpeg produced an empty file");
  if (cfg.maxDurationMin > 0) {
    const duration = await getLocalDuration(outPath, params.signal);
    if (duration !== undefined && duration > cfg.maxDurationMin * 60) {
      throw new Error("This video exceeds the maximum allowed duration");
    }
  }
  if (maxBytes > 0 && stat.size >= maxBytes - 1024) {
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

async function wrapLocalAudioIntoMp4(
  audioPath: string,
  tempDir: string,
  signal?: AbortSignal,
): Promise<string> {
  const cfg = getConfig();
  const bins = await resolveRuntimeBinaries();
  const outMp4 = path.join(tempDir, `${path.parse(audioPath).name}_video.mp4`);
  const res = await runBinary(
    bins.ffmpegPath,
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
      inactivityTimeoutMs: cfg.downloadTimeoutSec * 1000,
      signal,
      collectStdout: false,
      extraPathDir: bins.extraPathDir,
    },
  );
  if (res.code !== 0) {
    throw new Error(res.stderr || "Failed to wrap audio into MP4");
  }
  await fs.rm(audioPath, { force: true }).catch(() => {});
  return outMp4;
}

/**
 * Downloads single media or an entire playlist (all items or selected indices),
 * merging/converting with no duration/length restrictions by default and packaging
 * multi-item playlist downloads into a single streaming ZIP archive.
 */
export async function downloadMedia(params: {
  url: string;
  referer?: string;
  type: "video" | "audio";
  height?: number;
  audioBitrate?: AudioBitrate;
  preferH264?: boolean;
  playlist?: boolean;
  playlistItems?: number[];
  jobId: string;
  tempDir: string;
  signal?: AbortSignal;
}): Promise<DownloadResult> {
  const {
    url,
    referer,
    type,
    height,
    audioBitrate,
    preferH264 = false,
    playlist = false,
    playlistItems,
    jobId,
    tempDir,
    signal,
  } = params;
  const cfg = getConfig();
  const jobs = getJobManager();

  jobs.update(jobId, {
    stage: "fetching",
    percent: 0,
    speed: null,
    eta: null,
  });

  const shape = analyzeUrlPlaylistShape(url);
  const effectiveUrl =
    (playlist ? shape.embeddedPlaylistUrl : shape.singleVideoUrl) ?? url;

  const expectedExt = type === "audio" ? "mp3" : "mp4";
  const outputTemplate = playlist
    ? path.join(tempDir, "item_%(playlist_index)04d_%(title).80B.%(ext)s")
    : path.join(tempDir, "media.%(ext)s");

  const formatArgs: string[] = [];
  if (type === "audio") {
    // Embed ID3 metadata (title, artist, album) + JPEG cover art so mobile & desktop
    // Music / Songs apps index every downloaded MP3 properly.
    formatArgs.push(
      "-f",
      "bestaudio/best",
      "-x",
      "--audio-format",
      "mp3",
      "--audio-quality",
      audioBitrate ? `${audioBitrate}K` : "0",
      "--embed-metadata",
      "--embed-thumbnail",
      "--convert-thumbnails",
      "jpg",
    );
  } else {
    // On iOS (preferH264) or <=1080p, prioritize H.264 (avc1) + AAC (m4a) so iPhone/iPad
    // Photos & Safari and Android Galleries play natively; for >1080p on desktop, keep
    // highest resolution (4K/2K/8K) first while ensuring AAC audio and +faststart.
    const videoFormat = preferH264
      ? height && Number.isFinite(height) && height > 0
        ? `bestvideo[height<=${height}][vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo[height<=${height}][vcodec^=avc1]+bestaudio/best[height<=${height}][ext=mp4]/bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/best`
        : "bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]/bestvideo[vcodec^=avc1]+bestaudio/best[ext=mp4]/bestvideo+bestaudio/best"
      : height && Number.isFinite(height) && height > 0
        ? `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/bestvideo+bestaudio/best`
        : "bestvideo+bestaudio/best";
    const sortOrder =
      preferH264 || (height && height <= 1080)
        ? "vcodec:h264,res,fps,acodec:m4a,ext:mp4:m4a"
        : "res,fps,vcodec:h264,acodec:m4a,ext:mp4:m4a";
    formatArgs.push(
      "-f",
      videoFormat,
      "-S",
      sortOrder,
      "--merge-output-format",
      "mp4",
      "--embed-metadata",
      "--postprocessor-args",
      "Merger+ffmpeg:-c:a aac -b:a 192k -movflags +faststart",
    );
  }

  let detectedTitle = "download";
  let sawDownloadProgress = false;
  let filesizeRejected = false;
  let durationRejected = false;
  const completedFiles = new Set<string>();
  let currentItem: number | undefined;
  let totalItems: number | undefined =
    playlistItems && playlistItems.length > 0 ? playlistItems.length : undefined;

  const handleLine = (line: string) => {
    if (line.startsWith("FILE|")) {
      try {
        const file: unknown = JSON.parse(line.slice(5));
        if (typeof file === "string" && path.dirname(file) === tempDir) {
          completedFiles.add(path.basename(file));
        }
      } catch {
        // Only accept completed paths printed by yt-dlp.
      }
      return;
    }
    if (line.includes("is larger than max-filesize")) filesizeRejected = true;
    if (line.includes("does not pass filter") && line.includes("duration")) {
      durationRejected = true;
    }

    if (line.startsWith("TITLE|")) {
      const t = line.slice("TITLE|".length).trim();
      if (t && t !== "NA" && detectedTitle === "download") {
        detectedTitle = t;
      }
      return;
    }

    if (line.startsWith("PLTITLE|")) {
      const pt = line.slice("PLTITLE|".length).trim();
      if (pt && pt !== "NA") {
        detectedTitle = pt;
      }
      return;
    }

    const itemMatch = line.match(/Downloading (?:item|video)\s+(\d+)\s+of\s+(\d+)/i);
    if (itemMatch) {
      currentItem = Number.parseInt(itemMatch[1], 10);
      totalItems = Number.parseInt(itemMatch[2], 10);
      jobs.update(jobId, {
        stage: "downloading",
        percent: 0,
        speed: null,
        eta: null,
        currentItem,
        totalItems,
      });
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
        currentItem,
        totalItems,
      });
      return;
    }

    if (line.includes("[Merger]") || line.includes("Merging formats")) {
      jobs.update(jobId, {
        stage: "merging",
        percent: 99,
        speed: null,
        eta: null,
        currentItem,
        totalItems,
      });
      return;
    }

    if (line.includes("[ExtractAudio]") || (line.includes("Destination:") && type === "audio")) {
      jobs.update(jobId, {
        stage: "converting",
        percent: 99,
        speed: null,
        eta: null,
        currentItem,
        totalItems,
      });
    }
  };

  const buildDownloadPlaylistArgs = (targetUrl: string): string[] => {
    if (playlist) {
      const args = ["--yes-playlist", "--ignore-errors"];
      if (playlistItems && playlistItems.length > 0) {
        args.push("--playlist-items", playlistItems.join(","));
      } else if (shape.isInfiniteRadioMix) {
        args.push("--playlist-items", "1:200");
      }
      return args;
    }

    // Single item download
    const targetShape = analyzeUrlPlaylistShape(targetUrl);
    if (targetShape.embeddedPlaylistUrl) {
      return ["--no-playlist"];
    }
    return ["--playlist-items", "1"];
  };

  const bins = await resolveRuntimeBinaries();

  const runYtDlpDownload = async (
    targetUrl: string,
    extraDownloadArgs: string[] = [],
  ): Promise<SpawnOutput> => {
    const plArgs = buildDownloadPlaylistArgs(targetUrl);
    const maxSizeArgs =
      cfg.maxFilesizeMb > 0 ? ["--max-filesize", `${cfg.maxFilesizeMb}M`] : [];

    const durationArgs = cfg.maxDurationMin > 0
      ? ["--match-filters", `duration <=? ${cfg.maxDurationMin * 60}`]
      : [];
    const baseArgs = [
      "--ignore-config",
      ...plArgs,
      ...extraDownloadArgs,
      "--no-quiet",
      "--no-exec",
      "--no-mtime",
      "--newline",
      "--progress",
      "--no-simulate",
      ...maxSizeArgs,
      ...durationArgs,
      "--print",
      "after_move:FILE|%(filepath)j",
      "--progress-template",
      "download:PROGRESS|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s",
      "--print",
      playlist ? "before_dl:PLTITLE|%(playlist_title)s" : "before_dl:TITLE|%(title)s",
      "-o",
      outputTemplate,
      ...formatArgs,
      ...(playlist && type === "video" ? ["--recode-video", "mp4"] : []),
      ...buildOptionalArgs(bins.ffmpegPath),
    ];

    sawDownloadProgress = false;
    let res = await runBinary(bins.ytdlpPath, [...baseArgs, "--", targetUrl], {
      inactivityTimeoutMs: cfg.downloadTimeoutSec * 1000,
      signal,
      onLine: handleLine,
      collectStdout: false,
      extraPathDir: bins.extraPathDir,
    });

    if (res.code !== 0 && !sawDownloadProgress && !completedFiles.size && isRetryableError(res.stderr)) {
      logMessage("info", "Retrying yt-dlp download with alternate options");
      res = await runBinary(
        bins.ytdlpPath,
        [...baseArgs, "--force-ipv4", "--no-cache-dir", "--", targetUrl],
        {
          inactivityTimeoutMs: cfg.downloadTimeoutSec * 1000,
          signal,
          onLine: handleLine,
          collectStdout: false,
          extraPathDir: bins.extraPathDir,
        },
      );
    }

    return res;
  };

  const initialRefArgs = referer ? buildRefererArgsForYtDlp(referer) : [];
  let result = await runYtDlpDownload(effectiveUrl, initialRefArgs);

  if (!playlist && result.code !== 0 && shouldAttemptWebpageFallback(result.stderr)) {
    logMessage("info", "Attempting fallback media discovery for download");
    const discovered = await discoverMediaFromWebpage(effectiveUrl, signal).catch(() => null);

    signal?.throwIfAborted();
    if (discovered) {
      detectedTitle = discovered.title || detectedTitle;
      const refArgs = buildRefererArgsForYtDlp(discovered.refererUrl);

      // Always try yt-dlp on the discovered stream/embed URL first (with Referer/Origin headers)
      // so HLS (.m3u8), DASH (.mpd), Vimeo, Mux, Cloudflare Stream, etc. merge at chosen quality!
      result = await runYtDlpDownload(discovered.mediaUrl, refArgs);

      if (!filesizeRejected && !durationRejected && result.code !== 0) {
        return downloadDirectWithFfmpeg({
          streamUrl: discovered.mediaUrl,
          refererUrl: discovered.refererUrl,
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

  // Playlist extraction can fail for some entries while still producing finished files.
  const candidates: string[] = [];
  for (const file of completedFiles) {
    if (cfg.maxDurationMin > 0) {
      const duration = await getLocalDuration(path.join(tempDir, file), signal);
      if (duration !== undefined && duration > cfg.maxDurationMin * 60) {
        durationRejected = true;
        continue;
      }
    }
    candidates.push(file);
  }
  if (candidates.length === 0) {
    if (filesizeRejected) throw new Error("File is larger than max-filesize");
    if (durationRejected) throw new Error("This video exceeds the maximum allowed duration");
    throw new Error(result.stderr || "yt-dlp failed to download media");
  }

  // Multi-file playlist packaging into ZIP
  if (playlist && candidates.length > 1) {
    jobs.update(jobId, {
      stage: "zipping",
      percent: 99,
      speed: null,
      eta: null,
      currentItem: candidates.length,
      totalItems: candidates.length,
    });

    const zipEntries = candidates.map((fileName, idx) => {
      const diskPath = path.join(tempDir, fileName);
      const ext = path.extname(fileName).replace(/^\./, "").toLowerCase() || expectedExt;
      // Clean readable archive name: "01 - Track Title.mp4"
      const cleanedBase = fileName
        .replace(/^item_0*(\d+)_/, (_, num: string) => `${num.padStart(2, "0")} - `)
        .replace(/\.[^.]+$/, "");
      const archiveName = sanitizeFilename(cleanedBase || `Item ${idx + 1}`, ext);
      return { diskPath, archiveName };
    });

    const zipPath = path.join(tempDir, "playlist_bundle.zip");
    const zipSize = await createZipFromFiles(zipEntries, zipPath, signal);
    if (cfg.maxFilesizeMb > 0 && zipSize > cfg.maxFilesizeMb * 1024 * 1024) {
      throw new Error("File exceeds the maximum file size");
    }

    // Delete loose individual files after packing into ZIP to save disk space
    await Promise.all(
      zipEntries.map((entry) => fs.rm(entry.diskPath, { force: true }).catch(() => {})),
    );

    jobs.update(jobId, {
      stage: "ready",
      percent: 100,
      speed: null,
      eta: null,
      currentItem: candidates.length,
      totalItems: candidates.length,
    });

    return {
      filePath: zipPath,
      size: zipSize,
      contentType: "application/zip",
      extension: "zip",
      title: detectedTitle,
    };
  }

  // Single file path (or 1-item playlist selection)
  const chosenName =
    candidates.find((f) => f.toLowerCase().endsWith(`.${expectedExt}`)) ||
    candidates[0];

  let filePath = path.join(tempDir, chosenName);
  let actualExt = path.extname(chosenName).replace(/^\./, "").toLowerCase() || expectedExt;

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
      const remuxedPath = path.join(tempDir, "remuxed.mp4");
      const remux = await runBinary(
        bins.ffmpegPath,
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
          inactivityTimeoutMs: cfg.downloadTimeoutSec * 1000,
          signal,
          collectStdout: false,
          extraPathDir: bins.extraPathDir,
        },
      );
      if (remux.code !== 0) throw new Error(remux.stderr || "FFmpeg failed to convert video");
      await fs.rm(filePath, { force: true }).catch(() => {});
      filePath = remuxedPath;
    }
    actualExt = "mp4";
  } else if (type === "video" && preferH264 && actualExt === "mp4") {
    // Verify video codec for iOS compatibility (iOS Photos rejects VP9 inside .mp4).
    // Uses ffmpeg -hide_banner -i so it works even on serverless runtimes without ffprobe.
    const probeRes = await runBinary(
      bins.ffmpegPath,
      ["-hide_banner", "-i", filePath],
      { inactivityTimeoutMs: 8000, extraPathDir: bins.extraPathDir, signal },
    ).catch(() => null);

    signal?.throwIfAborted();
    const vCodec = probeRes ? parseFfmpegBannerProbe(probeRes.stderr).videoCodec ?? "" : "";
    if (vCodec && vCodec !== "h264" && vCodec !== "hevc") {
      jobs.update(jobId, {
        stage: "merging",
        percent: 99,
        speed: null,
        eta: null,
      });
      const iosMp4Path = path.join(tempDir, "ios_compatible.mp4");
      const conv = await runBinary(
        bins.ffmpegPath,
        [
          "-y",
          "-i",
          filePath,
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-crf",
          "22",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-movflags",
          "+faststart",
          iosMp4Path,
        ],
        {
          inactivityTimeoutMs: cfg.downloadTimeoutSec * 1000,
          signal,
          collectStdout: false,
          extraPathDir: bins.extraPathDir,
        },
      );
      if (conv.code !== 0) throw new Error(conv.stderr || "FFmpeg failed to convert video");
      await fs.rm(filePath, { force: true }).catch(() => {});
      filePath = iosMp4Path;
    }
  }

  signal?.throwIfAborted();
  const stat = await fs.stat(filePath);
  if (!stat.size) throw new Error("yt-dlp produced an empty file");
  if (cfg.maxFilesizeMb > 0 && stat.size > cfg.maxFilesizeMb * 1024 * 1024) {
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

export async function checkHealth(): Promise<{
  ok: boolean;
  ytdlp: { available: boolean; version: string | null };
  ffmpeg: { available: boolean; version: string | null };
}> {
  const bins = await resolveRuntimeBinaries();

  const [ytdlpCheck, ffmpegCheck] = await Promise.all([
    runBinary(bins.ytdlpPath, ["--version"], {
      inactivityTimeoutMs: 5000,
      extraPathDir: bins.extraPathDir,
    })
      .then((res) => ({
        available: res.code === 0,
        version: res.code === 0 ? res.stdout.trim() : null,
      }))
      .catch(() => ({ available: false, version: null })),
    runBinary(bins.ffmpegPath, ["-version"], {
      inactivityTimeoutMs: 5000,
      extraPathDir: bins.extraPathDir,
    })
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
