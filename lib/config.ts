import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type LogLevel = "silent" | "error" | "info" | "debug";

const LOG_PRIORITY: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  info: 2,
  debug: 3,
};

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Parses a non-negative integer where `0` means unlimited.
 */
function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseLogLevel(value: string | undefined): LogLevel {
  if (
    value === "silent" ||
    value === "error" ||
    value === "info" ||
    value === "debug"
  ) {
    return value;
  }
  return "error";
}

let cachedEnvCookiesPath: string | null = null;

/**
 * Resolves user-provided cookies from:
 * 1. Explicit `COOKIES_FILE` path
 * 2. `COOKIES_BASE64` or `COOKIES_TEXT` env var (written with 0600 permissions to temp dir for Vercel/Docker)
 * 3. `./cookies.txt` in the project working directory if present
 */
function resolveCookiesFile(tempBase: string): string {
  const explicitFile = process.env.COOKIES_FILE?.trim();
  if (explicitFile) {
    return path.resolve(explicitFile);
  }

  const cookiesB64 = process.env.COOKIES_BASE64?.trim();
  const cookiesText = process.env.COOKIES_TEXT?.trim();
  if (cookiesB64 || cookiesText) {
    if (cachedEnvCookiesPath && fs.existsSync(cachedEnvCookiesPath)) {
      return cachedEnvCookiesPath;
    }
    try {
      fs.mkdirSync(tempBase, { recursive: true });
      const target = path.join(tempBase, "env-cookies.txt");
      const content = cookiesB64
        ? Buffer.from(cookiesB64, "base64").toString("utf8")
        : cookiesText!;
      fs.writeFileSync(target, content, { mode: 0o600 });
      cachedEnvCookiesPath = target;
      return target;
    } catch {
      // Ignore write failure and fall through
    }
  }

  const localCookies = path.join(process.cwd(), "cookies.txt");
  try {
    if (fs.existsSync(localCookies) && fs.statSync(localCookies).isFile()) {
      return localCookies;
    }
  } catch {
    // Ignore fs errors
  }

  return "";
}

export function getConfig() {
  const tempBase = process.env.TEMP_DIR?.trim()
    ? path.resolve(process.env.TEMP_DIR.trim())
    : path.join(os.tmpdir(), "universal-media-downloader");

  return {
    // 0 = unlimited file size by default (set MAX_FILESIZE_MB > 0 to enforce a cap)
    maxFilesizeMb: parseNonNegativeInt(process.env.MAX_FILESIZE_MB, 0),
    // 0 = unlimited duration by default (set MAX_DURATION_MIN > 0 to enforce a cap)
    maxDurationMin: parseNonNegativeInt(process.env.MAX_DURATION_MIN, 0),
    rateLimitPerMin: parsePositiveInt(process.env.RATE_LIMIT_PER_MIN, 15),
    maxConcurrentPerIp: parsePositiveInt(process.env.MAX_CONCURRENT_PER_IP, 3),
    maxConcurrentJobs: parsePositiveInt(process.env.MAX_CONCURRENT_JOBS, 3),
    // Inactivity timeout in seconds (resets whenever progress output arrives)
    downloadTimeoutSec: parsePositiveInt(process.env.DOWNLOAD_TIMEOUT_SEC, 900),
    cookiesFile: resolveCookiesFile(tempBase),
    cookiesFromBrowser: process.env.COOKIES_FROM_BROWSER?.trim() || "",
    proxyUrl: process.env.PROXY_URL?.trim() || "",
    tempDir: tempBase,
    logLevel: parseLogLevel(process.env.LOG_LEVEL?.trim().toLowerCase()),
    ytdlpPath: process.env.YTDLP_PATH?.trim() || "yt-dlp",
    ffmpegPath: process.env.FFMPEG_PATH?.trim() || "ffmpeg",
  };
}

export function logMessage(
  level: Exclude<LogLevel, "silent">,
  message: string,
  meta?: Record<string, unknown>,
): void {
  const current = getConfig().logLevel;
  if (LOG_PRIORITY[level] > LOG_PRIORITY[current]) {
    return;
  }
  const timestamp = new Date().toISOString();
  const line = meta
    ? `[${timestamp}] [${level.toUpperCase()}] ${message} ${JSON.stringify(meta)}`
    : `[${timestamp}] [${level.toUpperCase()}] ${message}`;

  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}
