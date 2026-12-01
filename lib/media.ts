import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createWriteStream, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import ffmpegStatic from "ffmpeg-static";
import {
  ALLOWED_AUDIO_BITRATES,
  DOWNLOAD_TIMEOUT_MS,
  MAX_DURATION_SEC,
  MAX_FILESIZE_MB,
  sanitizeFilename,
  validateSafeUrl,
  type AudioBitrate,
  type DownloadMode,
} from "./security";

export interface MediaInfo {
  title: string;
  thumbnail: string | null;
  duration: number | null;
  site: string;
  kind: "media" | "direct";
  directUrl?: string;
  directExtension?: string;
  hasVideo: boolean;
  videoQualities: number[];
  audioBitrates: AudioBitrate[];
}

export interface PreparedDownload {
  filePath: string;
  filename: string;
  contentType: string;
  size: number;
  cleanup: () => Promise<void>;
}

interface RuntimeBinaries {
  ytdlpPath: string;
  ffmpegPath: string | null;
  extraPathDir?: string;
}

const DIRECT_MEDIA_EXTS: Record<string, string> = {
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
};

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function spawnEnv(extraDir?: string): NodeJS.ProcessEnv {
  if (process.platform === "win32") return process.env;
  const extra = [extraDir, "/opt/homebrew/bin", "/usr/local/bin"].filter(
    (d): d is string => Boolean(d),
  );
  const parts = (process.env.PATH || "").split(":").filter(Boolean);
  for (const dir of extra) {
    if (!parts.includes(dir)) parts.unshift(dir);
  }
  return { ...process.env, PATH: parts.join(":") };
}

function resolveLocalFfmpegPath(): string | null {
  const candidates = [
    process.env.FFMPEG_PATH?.trim(),
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
    typeof ffmpegStatic === "string" ? ffmpegStatic : undefined,
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore inaccessible path
    }
  }
  return null;
}

function canExecute(binary: string, flag: string, extraDir?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(binary, [flag], {
      shell: false,
      stdio: "ignore",
      env: spawnEnv(extraDir),
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(false);
    }, 4000);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

async function downloadExecutable(url: string, destPath: string): Promise<void> {
  try {
    const stat = await fs.stat(destPath);
    if (stat.size > 1_000_000) {
      await fs.chmod(destPath, 0o755);
      return;
    }
  } catch {
    // Binary not cached yet
  }

  const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(25_000) });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(`Failed to bootstrap yt-dlp binary (HTTP ${res.status}).`);
    }
    const source = Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream);
    await pipeline(source, createWriteStream(tmpPath, { mode: 0o755 }));
    await fs.rename(tmpPath, destPath);
  } finally {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
  }
}

let cachedRuntimeBins: RuntimeBinaries | null = null;
let bootstrapPromise: Promise<RuntimeBinaries> | null = null;

/**
 * Resolves yt-dlp and ffmpeg binaries.
 * - Locally & in Docker: uses installed system binaries immediately.
 * - On Linux serverless (e.g. Vercel): uses bundled `ffmpeg-static` and automatically
 *   downloads standalone `yt-dlp_linux` into `/tmp/linkdrop-bin` once per warm instance.
 */
async function resolveRuntimeBinaries(): Promise<RuntimeBinaries> {
  if (cachedRuntimeBins) return cachedRuntimeBins;
  if (bootstrapPromise) return bootstrapPromise;

  bootstrapPromise = (async () => {
    const configuredYtdlp = process.env.YTDLP_PATH?.trim() || "yt-dlp";
    const ffmpegPath = resolveLocalFfmpegPath();
    const hasYtdlp = await canExecute(configuredYtdlp, "--version");

    if (hasYtdlp) {
      cachedRuntimeBins = { ytdlpPath: configuredYtdlp, ffmpegPath };
      return cachedRuntimeBins;
    }

    if (process.platform === "linux") {
      const binDir = path.join(os.tmpdir(), "linkdrop-bin");
      await fs.mkdir(binDir, { recursive: true });
      const ytdlpDest = path.join(binDir, "yt-dlp");
      const asset = process.arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
      await downloadExecutable(
        `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`,
        ytdlpDest,
      );
      cachedRuntimeBins = {
        ytdlpPath: ytdlpDest,
        ffmpegPath,
        extraPathDir: binDir,
      };
      return cachedRuntimeBins;
    }

    return { ytdlpPath: configuredYtdlp, ffmpegPath };
  })();

  try {
    return await bootstrapPromise;
  } finally {
    bootstrapPromise = null;
  }
}

let cachedEnvCookiesPath: string | null = null;

function resolveCookiesArgs(): string[] {
  const explicitFile = process.env.COOKIES_FILE?.trim();
  if (explicitFile && existsSync(explicitFile)) {
    return ["--cookies", path.resolve(explicitFile)];
  }

  const cookiesB64 = process.env.COOKIES_BASE64?.trim();
  const cookiesText = process.env.COOKIES_TEXT?.trim();
  if (cookiesB64 || cookiesText) {
    if (!cachedEnvCookiesPath || !existsSync(cachedEnvCookiesPath)) {
      try {
        const dir = path.join(os.tmpdir(), "linkdrop-auth");
        mkdirSync(dir, { recursive: true });
        const target = path.join(dir, "cookies.txt");
        const decoded = cookiesB64
          ? Buffer.from(cookiesB64, "base64").toString("utf8")
          : cookiesText!;
        writeFileSync(target, decoded, { mode: 0o600 });
        cachedEnvCookiesPath = target;
      } catch {
        // Ignore write error
      }
    }
    if (cachedEnvCookiesPath && existsSync(cachedEnvCookiesPath)) {
      return ["--cookies", cachedEnvCookiesPath];
    }
  }

  const localCookies = path.join(process.cwd(), "cookies.txt");
  try {
    if (existsSync(localCookies) && statSync(localCookies).size > 0) {
      return ["--cookies", localCookies];
    }
  } catch {
    // Ignore
  }

  const fromBrowser = process.env.COOKIES_FROM_BROWSER?.trim();
  if (fromBrowser && !process.env.VERCEL) {
    return ["--cookies-from-browser", fromBrowser];
  }

  return [];
}

function buildPlaylistArgs(url: string): string[] {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const isYoutube = host === "youtu.be" || host.endsWith(".youtube.com") || host === "youtube.com";
    if (isYoutube && !parsed.pathname.startsWith("/playlist")) {
      return ["--no-playlist"];
    }
  } catch {
    // Fall through
  }
  return ["--playlist-items", "1"];
}

function buildCommonYtdlpArgs(url: string, bins: RuntimeBinaries, forceIpv4 = false): string[] {
  const args: string[] = [
    "--no-warnings",
    "--socket-timeout",
    "12",
    "--js-runtimes",
    `node:${process.execPath}`,
    ...buildPlaylistArgs(url),
    ...resolveCookiesArgs(),
  ];

  if (forceIpv4) {
    args.push("--force-ipv4");
  }

  for (const denoCandidate of ["/opt/homebrew/bin/deno", "/usr/local/bin/deno", "/usr/bin/deno"]) {
    if (existsSync(denoCandidate)) {
      args.push("--js-runtimes", `deno:${denoCandidate}`);
      break;
    }
  }

  if (bins.ffmpegPath) {
    args.push("--ffmpeg-location", bins.ffmpegPath);
  }

  const proxyUrl = process.env.PROXY_URL?.trim();
  if (proxyUrl) {
    args.push("--proxy", proxyUrl);
  }

  return args;
}

function shouldAttemptWebpageFallback(url: string, stderr: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    const dedicatedPlatforms = [
      "youtube.com",
      "m.youtube.com",
      "music.youtube.com",
      "youtu.be",
      "tiktok.com",
      "vimeo.com",
      "dailymotion.com",
      "soundcloud.com",
      "twitch.tv",
    ];
    if (dedicatedPlatforms.some((p) => host === p || host.endsWith(`.${p}`))) {
      return false;
    }
  } catch {
    // Ignore URL parse error
  }

  const lower = stderr.toLowerCase();
  if (
    lower.includes("drm") ||
    lower.includes("widevine") ||
    lower.includes("playready") ||
    lower.includes("fairplay") ||
    lower.includes("private video") ||
    lower.includes("sign in to confirm") ||
    lower.includes("confirm you're not a bot") ||
    lower.includes("confirm you’re not a bot")
  ) {
    return false;
  }

  return (
    !stderr.trim() ||
    lower.includes("unsupported url") ||
    lower.includes("no suitable extractor") ||
    lower.includes("no video formats found") ||
    lower.includes("unable to extract")
  );
}

function isNonRetryableError(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return (
    lower.includes("drm") ||
    lower.includes("widevine") ||
    lower.includes("private video") ||
    lower.includes("video unavailable") ||
    lower.includes("has been removed") ||
    lower.includes("sign in to confirm your age") ||
    lower.includes("unsupported url") ||
    lower.includes("larger than max-filesize")
  );
}

export function mapYtdlpError(stderr: string): string {
  const lower = stderr.toLowerCase();
  if (lower.includes("drm") || lower.includes("widevine") || lower.includes("playready") || lower.includes("fairplay")) {
    return "DRM-protected content cannot be downloaded.";
  }
  if (lower.includes("confirm you’re not a bot") || lower.includes("confirm you're not a bot")) {
    return "YouTube blocked this cloud server's IP (datacenter bot check). Open LinkDrop on your local computer/VPS or configure COOKIES_BASE64 / PROXY_URL.";
  }
  if (
    lower.includes("private video") ||
    lower.includes("sign in to confirm your age") ||
    lower.includes("login required") ||
    lower.includes("members-only") ||
    lower.includes("requires authentication")
  ) {
    return "This content is private, age-restricted, or requires signing in.";
  }
  if (lower.includes("not available in your country") || lower.includes("geo-restricted")) {
    return "This media is geo-restricted in the server's region.";
  }
  if (lower.includes("video unavailable") || lower.includes("http error 404") || lower.includes("has been removed")) {
    return "This media is unavailable or has been removed.";
  }
  if (lower.includes("larger than max-filesize") || lower.includes("file is larger than max")) {
    return `File exceeds maximum allowed size (${MAX_FILESIZE_MB} MB).`;
  }
  if (lower.includes("does not pass filter") && lower.includes("duration")) {
    return `Media exceeds maximum allowed duration (${Math.round(MAX_DURATION_SEC / 60)} minutes).`;
  }
  return "Could not extract media from this link. Make sure the link is public and supported.";
}

export function runBinary(
  binary: string,
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal; extraPathDir?: string },
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();
    const child = spawn(binary, args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: spawnEnv(options.extraPathDir),
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, options.timeoutMs);

    const onAbort = () => child.kill("SIGTERM");
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-16384);
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (timedOut) {
        reject(new Error("Timed out while contacting the media source."));
        return;
      }
      if (options.signal?.aborted) {
        reject(new Error("Download cancelled."));
        return;
      }
      resolve({ stdout, stderr, code });
    });
  });
}

async function safeFetch(url: string, signal?: AbortSignal): Promise<{ res: Response; finalUrl: string }> {
  let current = url;
  for (let i = 0; i < 5; i += 1) {
    const check = await validateSafeUrl(current);
    if (!check.valid || !check.url) throw new Error(check.error || "Blocked URL.");
    const origin = new URL(check.url).origin;
    const res = await fetch(check.url, {
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
      headers: {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,image/avif,image/webp,image/apng,video/*,audio/*,*/*;q=0.8",
        Referer: `${origin}/`,
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error("Invalid redirect.");
      current = new URL(loc, check.url).toString();
      continue;
    }
    return { res, finalUrl: check.url };
  }
  throw new Error("Too many redirects.");
}

function getExtensionFromUrl(urlStr: string): string | null {
  try {
    const pathname = new URL(urlStr).pathname;
    const match = pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (!match) return null;
    const ext = match[1].toLowerCase();
    return ext in DIRECT_MEDIA_EXTS ? ext : null;
  } catch {
    return null;
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function extractMeta(html: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, "i"),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]) return decodeHtmlEntities(m[1].trim());
  }
  return null;
}

async function fallbackWebpageInfo(url: string): Promise<MediaInfo> {
  const { res, finalUrl } = await safeFetch(url);
  if (!res.ok) throw new Error(`Could not access link (HTTP ${res.status}).`);

  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const urlExt = getExtensionFromUrl(finalUrl);
  const host = new URL(finalUrl).hostname.replace(/^www\./, "");

  if (
    urlExt ||
    ct.startsWith("image/") ||
    ct.startsWith("video/") ||
    ct.startsWith("audio/") ||
    ct === "application/pdf"
  ) {
    const ext =
      urlExt ||
      (ct.includes("jpeg")
        ? "jpg"
        : ct.includes("png")
          ? "png"
          : ct.includes("webp")
            ? "webp"
            : ct.includes("gif")
              ? "gif"
              : ct.includes("mp4")
                ? "mp4"
                : ct.includes("webm")
                  ? "webm"
                  : ct.includes("mpeg")
                    ? "mp3"
                    : "bin");
    const rawBase = path.posix.basename(new URL(finalUrl).pathname);
    let baseName = host;
    try {
      baseName = decodeURIComponent(rawBase).replace(/\.[a-z0-9]{2,5}$/i, "") || host;
    } catch {
      baseName = rawBase.replace(/\.[a-z0-9]{2,5}$/i, "") || host;
    }
    return {
      title: baseName,
      thumbnail:
        ct.startsWith("image/") || ["jpg", "jpeg", "png", "webp", "gif", "svg"].includes(ext)
          ? finalUrl
          : null,
      duration: null,
      site: host,
      kind: "direct",
      directUrl: finalUrl,
      directExtension: ext,
      hasVideo: ct.startsWith("video/") || ["mp4", "webm", "mov"].includes(ext),
      videoQualities: [],
      audioBitrates: [...ALLOWED_AUDIO_BITRATES],
    };
  }

  const html = (await res.text()).slice(0, 1_500_000);
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const title =
    extractMeta(html, "og:title") || (titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1].trim()) : host);

  const ogVideo = extractMeta(html, "og:video:secure_url") || extractMeta(html, "og:video");
  const ogImage = extractMeta(html, "og:image:secure_url") || extractMeta(html, "og:image");
  const videoTag =
    html.match(/<video[^>]+src=["']([^"']+)["']/i)?.[1] ||
    html.match(/<source[^>]+src=["']([^"']+\.(?:mp4|webm|mov)(?:\?[^"']*)?)["']/i)?.[1];
  const imgTag = html.match(/<img[^>]+src=["'](https?:\/\/[^"']+)["']/i)?.[1];

  const foundMedia = ogVideo || videoTag || ogImage || imgTag;
  if (!foundMedia) {
    throw new Error("No downloadable video, audio, or image was found on this page.");
  }

  const resolvedMedia = new URL(decodeHtmlEntities(foundMedia), finalUrl).toString();
  const safeMedia = await validateSafeUrl(resolvedMedia);
  if (!safeMedia.valid || !safeMedia.url) {
    throw new Error(safeMedia.error || "Blocked embedded media URL.");
  }

  const isVid = Boolean(ogVideo || videoTag);
  const ext = getExtensionFromUrl(safeMedia.url) || (isVid ? "mp4" : "jpg");

  return {
    title,
    thumbnail: ogImage ? new URL(ogImage, finalUrl).toString() : isVid ? null : safeMedia.url,
    duration: null,
    site: host,
    kind: "direct",
    directUrl: safeMedia.url,
    directExtension: ext,
    hasVideo: isVid,
    videoQualities: [],
    audioBitrates: [...ALLOWED_AUDIO_BITRATES],
  };
}

interface YtdlpInfoJson {
  title?: string;
  thumbnail?: string;
  duration?: number;
  extractor_key?: string;
  formats?: Array<{ width?: number; height?: number; vcodec?: string }>;
  entries?: YtdlpInfoJson[];
}

export async function fetchMediaInfo(url: string): Promise<MediaInfo> {
  if (getExtensionFromUrl(url)) {
    return fallbackWebpageInfo(url);
  }

  const bins = await resolveRuntimeBinaries();

  let lastErr: Error | null = null;
  let res: { stdout: string; stderr: string; code: number | null } | null = null;

  // Attempt 1: default dual-stack; Attempt 2: force IPv4 if dual-stack timed out or failed transiently
  for (const forceIpv4 of [false, true]) {
    try {
      res = await runBinary(
        bins.ytdlpPath,
        ["--dump-single-json", ...buildCommonYtdlpArgs(url, bins, forceIpv4), "--", url],
        { timeoutMs: 25_000, extraPathDir: bins.extraPathDir },
      );
      if (res.code === 0 && res.stdout.trim()) {
        break;
      }
      if (isNonRetryableError(res.stderr)) {
        break;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      res = null;
      // Retry with --force-ipv4 on timeout; break immediately if binary is missing (ENOENT)
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        break;
      }
    }
  }

  if (res && res.code === 0 && res.stdout.trim()) {
    const parsed = JSON.parse(res.stdout) as YtdlpInfoJson;
    const entry =
      Array.isArray(parsed.entries) && parsed.entries.length > 0 ? parsed.entries[0] : parsed;

    const qualitySet = new Set<number>();
    let hasVideo = false;
    if (Array.isArray(entry.formats)) {
      for (const f of entry.formats) {
        if (f.vcodec && f.vcodec !== "none") {
          hasVideo = true;
          // Use short-edge dimension (min(width, height)) so vertical 9:16 Shorts/Reels/TikToks
          // (e.g. 1080x1920) report standard 1080p / 720p / 480p qualities accurately.
          const dim =
            typeof f.width === "number" && typeof f.height === "number" && f.width > 0 && f.height > 0
              ? Math.min(f.width, f.height)
              : f.height;
          if (typeof dim === "number" && dim >= 144) {
            qualitySet.add(dim);
          }
        }
      }
    }

    const videoQualities = Array.from(qualitySet).sort((a, b) => b - a);
    return {
      title: entry.title || parsed.title || "Untitled Media",
      thumbnail: entry.thumbnail || parsed.thumbnail || null,
      duration:
        typeof entry.duration === "number"
          ? entry.duration
          : typeof parsed.duration === "number"
            ? parsed.duration
            : null,
      site: entry.extractor_key || parsed.extractor_key || new URL(url).hostname.replace(/^www\./, ""),
      kind: "media",
      hasVideo,
      videoQualities,
      audioBitrates: [...ALLOWED_AUDIO_BITRATES],
    };
  }

  const stderr = res?.stderr || "";
  if (shouldAttemptWebpageFallback(url, stderr) && !lastErr) {
    return fallbackWebpageInfo(url);
  }

  if (lastErr && !stderr) {
    if ((lastErr as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(
        "Media extractor binary (yt-dlp) is not installed on this server. Deploy via Docker/VPS or run locally.",
      );
    }
    throw lastErr;
  }

  throw new Error(mapYtdlpError(stderr));
}

async function downloadDirectToTemp(
  targetUrl: string,
  tempDir: string,
  titleHint: string | undefined,
  cleanup: () => Promise<void>,
  signal?: AbortSignal,
): Promise<PreparedDownload> {
  const { res, finalUrl } = await safeFetch(targetUrl, signal);
  if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}).`);
  const maxBytes = MAX_FILESIZE_MB * 1024 * 1024;
  const contentLength = Number(res.headers.get("content-length") || 0);
  if (MAX_FILESIZE_MB > 0 && contentLength > maxBytes) {
    throw new Error(`File exceeds maximum allowed size (${MAX_FILESIZE_MB} MB).`);
  }

  const ct = (res.headers.get("content-type") || "application/octet-stream").split(";")[0].trim();
  const ext =
    getExtensionFromUrl(finalUrl) ||
    (ct.includes("png")
      ? "png"
      : ct.includes("jpeg")
        ? "jpg"
        : ct.includes("webp")
          ? "webp"
          : ct.includes("gif")
            ? "gif"
            : ct.includes("mp4")
              ? "mp4"
              : ct.includes("mpeg")
                ? "mp3"
                : "bin");
  const outPath = path.join(tempDir, `direct.${ext}`);
  const nodeStream = Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream);

  let written = 0;
  nodeStream.on("data", (chunk: Buffer) => {
    written += chunk.length;
    if (MAX_FILESIZE_MB > 0 && written > maxBytes) {
      nodeStream.destroy(new Error(`File exceeds maximum allowed size (${MAX_FILESIZE_MB} MB).`));
    }
  });

  await pipeline(nodeStream, createWriteStream(outPath));
  const stat = await fs.stat(outPath);
  return {
    filePath: outPath,
    filename: sanitizeFilename(titleHint || "media", ext),
    contentType: DIRECT_MEDIA_EXTS[ext] || ct,
    size: stat.size,
    cleanup,
  };
}

export async function prepareMediaDownload(params: {
  url: string;
  mode: DownloadMode;
  height?: number;
  audioBitrate?: AudioBitrate;
  titleHint?: string;
  signal?: AbortSignal;
}): Promise<PreparedDownload> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "linkdrop-"));
  const cleanup = async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    if (params.mode === "direct" || getExtensionFromUrl(params.url)) {
      return await downloadDirectToTemp(
        params.url,
        tempDir,
        params.titleHint,
        cleanup,
        params.signal,
      );
    }

    const bins = await resolveRuntimeBinaries();
    const outTemplate = path.join(tempDir, "output.%(ext)s");

    const buildModeArgs = (forceIpv4: boolean): string[] => {
      const args: string[] = [
        ...buildCommonYtdlpArgs(params.url, bins, forceIpv4),
        ...(MAX_FILESIZE_MB > 0 ? ["--max-filesize", `${MAX_FILESIZE_MB}M`] : []),
        ...(MAX_DURATION_SEC > 0 ? ["--match-filters", `duration <=? ${MAX_DURATION_SEC}`] : []),
        "-o",
        outTemplate,
      ];

      if (params.mode === "audio") {
        const bitrate = params.audioBitrate || "320";
        args.push(
          "-f",
          "bestaudio/best",
          "-S",
          "abr,asr",
          "-x",
          "--audio-format",
          "mp3",
          "--audio-quality",
          `${bitrate}K`,
          "--convert-thumbnails",
          "jpg",
          "--embed-thumbnail",
          "--add-metadata",
        );
      } else {
        // yt-dlp's native `res:<N>` sort key uses min(width, height), cleanly capping both
        // landscape (1920x1080) and vertical 9:16 Shorts/Reels (1080x1920) at Np.
        const h = params.height;
        const sortOrder = h
          ? h <= 1080
            ? `res:${h},vcodec:h264,fps,br,acodec:m4a,ext:mp4:m4a`
            : `res:${h},fps,hdr,br,vcodec:h264,acodec:m4a,ext:mp4:m4a`
          : "res,fps,hdr,br,vcodec:h264,acodec:m4a,ext:mp4:m4a";
        args.push(
          "-f",
          "bestvideo+bestaudio/best",
          "-S",
          sortOrder,
          "--merge-output-format",
          "mp4",
          "--postprocessor-args",
          "Merger+ffmpeg:-c:a aac -b:a 320k -movflags +faststart",
        );
      }

      args.push("--", params.url);
      return args;
    };

    let run: { stdout: string; stderr: string; code: number | null } | null = null;
    let lastErr: Error | null = null;

    for (const forceIpv4 of [false, true]) {
      try {
        run = await runBinary(bins.ytdlpPath, buildModeArgs(forceIpv4), {
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          signal: params.signal,
          extraPathDir: bins.extraPathDir,
        });
        if (run.code === 0 || isNonRetryableError(run.stderr)) {
          break;
        }
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (params.signal?.aborted || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
          throw lastErr;
        }
      }
    }

    if (!run || run.code !== 0) {
      if (lastErr && !run?.stderr) throw lastErr;
      throw new Error(mapYtdlpError(run?.stderr || ""));
    }

    const files = await fs.readdir(tempDir);
    const ignoredSuffixes = [".part", ".ytdl", ".temp", ".jpg", ".jpeg", ".png", ".webp", ".json"];
    const candidates = files.filter(
      (f) => f.startsWith("output.") && !ignoredSuffixes.some((s) => f.toLowerCase().endsWith(s)),
    );

    const preferredExt = params.mode === "audio" ? ".mp3" : ".mp4";
    const targetFile =
      candidates.find((f) => f.toLowerCase().endsWith(preferredExt)) || candidates[0];

    if (!targetFile) throw new Error("Prepared media file was not generated.");

    const filePath = path.join(tempDir, targetFile);
    const stat = await fs.stat(filePath);
    const ext =
      path.extname(targetFile).slice(1).toLowerCase() || (params.mode === "audio" ? "mp3" : "mp4");

    return {
      filePath,
      filename: sanitizeFilename(params.titleHint || "download", ext),
      contentType: DIRECT_MEDIA_EXTS[ext] || (params.mode === "audio" ? "audio/mpeg" : "video/mp4"),
      size: stat.size,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export async function checkBinaries(): Promise<{
  ytdlp: boolean;
  ffmpeg: boolean;
  cookiesConfigured: boolean;
  proxyConfigured: boolean;
  serverless: boolean;
}> {
  const bins = await resolveRuntimeBinaries();
  const [yt, ff] = await Promise.all([
    canExecute(bins.ytdlpPath, "--version", bins.extraPathDir),
    bins.ffmpegPath
      ? canExecute(bins.ffmpegPath, "-version", bins.extraPathDir)
      : canExecute("ffmpeg", "-version", bins.extraPathDir),
  ]);
  return {
    ytdlp: yt,
    ffmpeg: ff,
    cookiesConfigured: resolveCookiesArgs().length > 0,
    proxyConfigured: Boolean(process.env.PROXY_URL?.trim()),
    serverless: Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME),
  };
}
