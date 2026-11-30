import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getConfig, logMessage } from "./config";

export interface RuntimeBinaries {
  ytdlpPath: string;
  ffmpegPath: string;
  extraPathDir?: string;
}

let cachedBinaries: RuntimeBinaries | null = null;
let bootstrapPromise: Promise<RuntimeBinaries> | null = null;

function buildProbeEnv(extraDir?: string): NodeJS.ProcessEnv {
  if (process.platform === "win32") return process.env;
  const parts = (process.env.PATH ?? "").split(":").filter(Boolean);
  for (const dir of [extraDir, "/opt/homebrew/bin", "/usr/local/bin"]) {
    if (dir && !parts.includes(dir)) {
      parts.unshift(dir);
    }
  }
  return { ...process.env, PATH: parts.join(":") };
}

function canExecute(binary: string, flag: string, extraDir?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(binary, [flag], {
      shell: false,
      stdio: "ignore",
      env: buildProbeEnv(extraDir),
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

async function resolveBundledFfmpegStatic(): Promise<string | null> {
  try {
    const mod = await import("ffmpeg-static");
    const candidate =
      typeof mod.default === "string"
        ? mod.default
        : typeof mod === "string"
          ? mod
          : null;
    if (candidate) {
      await fs.access(candidate);
      return candidate;
    }
  } catch {
    // ffmpeg-static binary not available on this platform or postinstall skipped
  }
  return null;
}

async function downloadExecutable(url: string, destPath: string): Promise<void> {
  try {
    const stat = await fs.stat(destPath);
    if (stat.size > 1_000_000) {
      await fs.chmod(destPath, 0o755);
      return;
    }
  } catch {
    // Not downloaded yet
  }

  const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(`Failed to download runtime binary (${res.status})`);
    }
    const source = Readable.fromWeb(res.body as unknown as NodeReadableStream<Uint8Array>);
    await pipeline(source, createWriteStream(tmpPath, { mode: 0o755 }));
    await fs.rename(tmpPath, destPath);
  } finally {
    await fs.rm(tmpPath, { force: true });
  }
}

/**
 * Resolves yt-dlp and ffmpeg paths.
 * - Locally & in Docker: uses the installed system binaries immediately.
 * - On Vercel / Linux serverless: uses bundled `ffmpeg-static` + bootstraps
 *   standalone `yt-dlp_linux` into `/tmp/linkdrop-bin` once per warm instance.
 */
export async function resolveRuntimeBinaries(): Promise<RuntimeBinaries> {
  if (cachedBinaries) {
    return cachedBinaries;
  }
  if (bootstrapPromise) {
    return bootstrapPromise;
  }

  bootstrapPromise = (async () => {
    const cfg = getConfig();
    const [hasYtdlp, hasSystemFfmpeg] = await Promise.all([
      canExecute(cfg.ytdlpPath, "--version"),
      canExecute(cfg.ffmpegPath, "-version"),
    ]);

    let resolvedFfmpeg = cfg.ffmpegPath;
    let hasFfmpeg = hasSystemFfmpeg;

    if (!hasFfmpeg) {
      const staticPath = await resolveBundledFfmpegStatic();
      if (staticPath && (await canExecute(staticPath, "-version"))) {
        resolvedFfmpeg = staticPath;
        hasFfmpeg = true;
      }
    }

    if (hasYtdlp && hasFfmpeg) {
      cachedBinaries = {
        ytdlpPath: cfg.ytdlpPath,
        ffmpegPath: resolvedFfmpeg,
      };
      return cachedBinaries;
    }

    if (process.platform !== "linux" || hasYtdlp) {
      return {
        ytdlpPath: cfg.ytdlpPath,
        ffmpegPath: resolvedFfmpeg,
      };
    }

    const binDir = path.join(os.tmpdir(), "linkdrop-bin");
    await fs.mkdir(binDir, { recursive: true });

    const ytdlpDest = path.join(binDir, "yt-dlp");
    const ytdlpAsset = process.arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
    const ytdlpUrl = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${ytdlpAsset}`;
    logMessage("info", "Bootstrapping standalone yt-dlp into /tmp for serverless runtime");
    await downloadExecutable(ytdlpUrl, ytdlpDest);

    cachedBinaries = {
      ytdlpPath: ytdlpDest,
      ffmpegPath: resolvedFfmpeg,
      extraPathDir: binDir,
    };
    return cachedBinaries;
  })();

  try {
    return await bootstrapPromise;
  } catch (err) {
    logMessage("error", "Serverless binary bootstrap failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    const cfg = getConfig();
    return {
      ytdlpPath: cfg.ytdlpPath,
      ffmpegPath: cfg.ffmpegPath,
    };
  } finally {
    bootstrapPromise = null;
  }
}
