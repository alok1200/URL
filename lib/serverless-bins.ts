import { spawn } from "node:child_process";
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
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download runtime binary (${res.status})`);
  }

  const arrayBuffer = await res.arrayBuffer();
  await fs.writeFile(tmpPath, Buffer.from(arrayBuffer));
  await fs.chmod(tmpPath, 0o755);
  await fs.rename(tmpPath, destPath);
}

/**
 * Resolves yt-dlp and ffmpeg paths.
 * - Locally & in Docker: uses the installed system binaries immediately.
 * - On Linux serverless environments (e.g. Vercel) where yt-dlp/ffmpeg are absent:
 *   bootstraps standalone Linux binaries into `/tmp/bin` once per warm instance.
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
    const [hasYtdlp, hasFfmpeg] = await Promise.all([
      canExecute(cfg.ytdlpPath, "--version"),
      canExecute(cfg.ffmpegPath, "-version"),
    ]);

    if (hasYtdlp && hasFfmpeg) {
      cachedBinaries = {
        ytdlpPath: cfg.ytdlpPath,
        ffmpegPath: cfg.ffmpegPath,
      };
      return cachedBinaries;
    }

    // Only auto-bootstrap standalone binaries on Linux (Vercel / AWS Lambda)
    if (process.platform !== "linux") {
      return {
        ytdlpPath: cfg.ytdlpPath,
        ffmpegPath: cfg.ffmpegPath,
      };
    }

    const binDir = path.join(os.tmpdir(), "linkdrop-bin");
    await fs.mkdir(binDir, { recursive: true });

    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const ytdlpDest = hasYtdlp ? cfg.ytdlpPath : path.join(binDir, "yt-dlp");
    const ffmpegDest = hasFfmpeg ? cfg.ffmpegPath : path.join(binDir, "ffmpeg");

    const tasks: Promise<void>[] = [];

    if (!hasYtdlp) {
      const ytdlpAsset = arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
      const ytdlpUrl = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${ytdlpAsset}`;
      logMessage("info", "Bootstrapping standalone yt-dlp into /tmp for serverless runtime");
      tasks.push(downloadExecutable(ytdlpUrl, ytdlpDest));
    }

    if (!hasFfmpeg) {
      const ffmpegUrl = `https://github.com/eugeneware/ffmpeg-static/releases/latest/download/ffmpeg-linux-${arch}`;
      logMessage("info", "Bootstrapping standalone ffmpeg into /tmp for serverless runtime");
      tasks.push(downloadExecutable(ffmpegUrl, ffmpegDest));
    }

    await Promise.all(tasks);

    cachedBinaries = {
      ytdlpPath: ytdlpDest,
      ffmpegPath: ffmpegDest,
      extraPathDir: binDir,
    };
    return cachedBinaries;
  })();

  try {
    return await bootstrapPromise;
  } catch (err) {
    bootstrapPromise = null;
    logMessage("error", "Serverless binary bootstrap failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    const cfg = getConfig();
    return {
      ytdlpPath: cfg.ytdlpPath,
      ffmpegPath: cfg.ffmpegPath,
    };
  }
}
