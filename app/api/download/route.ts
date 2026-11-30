import crypto from "node:crypto";
import fs from "node:fs";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { validateUrl, validateUrlSyntax } from "@/lib/url-validation";
import { getClientIp, getRateLimiter } from "@/lib/rate-limiter";
import { downloadMedia, type AudioBitrate } from "@/lib/ytdlp";
import { createJobTempDir, cleanupPath } from "@/lib/cleanup";
import { buildContentDisposition, sanitizeFilename } from "@/lib/sanitize";
import { mapError } from "@/lib/error-mapper";
import { getJobManager } from "@/lib/job-manager";
import { logMessage } from "@/lib/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": process.env.CORS_ORIGIN || "*",
  "Access-Control-Allow-Methods": "GET, POST, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Range",
  "Access-Control-Expose-Headers":
    "Content-Disposition, Content-Length, Content-Range, Accept-Ranges",
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function HEAD() {
  return new Response(null, { status: 200, headers: CORS_HEADERS });
}

function isIosClient(request: Request): boolean {
  const ua = request.headers.get("user-agent") ?? "";
  return /iPhone|iPad|iPod/i.test(ua);
}

function parsePlaylistItems(raw: unknown): number[] | undefined {
  if (Array.isArray(raw)) {
    const nums = raw
      .map((v) => (typeof v === "number" ? v : Number.parseInt(String(v), 10)))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 5000);
    return nums.length > 0 ? Array.from(new Set(nums)).sort((a, b) => a - b) : undefined;
  }
  if (typeof raw === "string" && raw.trim()) {
    const nums = raw
      .split(",")
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 5000);
    return nums.length > 0 ? Array.from(new Set(nums)).sort((a, b) => a - b) : undefined;
  }
  return undefined;
}

function parseDownloadParams(input: {
  url: string;
  referer?: string | null;
  type: string;
  height?: string | number | null;
  audioBitrate?: string | null;
  preferH264?: boolean | string | null;
  playlist?: boolean | string | null;
  playlistItems?: unknown;
  id?: string | null;
  title?: string | null;
}):
  | {
      ok: true;
      url: string;
      referer?: string;
      type: "video" | "audio";
      height?: number;
      audioBitrate?: AudioBitrate;
      preferH264: boolean;
      playlist: boolean;
      playlistItems?: number[];
      jobId: string;
      requestedTitle?: string;
    }
  | { ok: false; error: string } {
  const typeParam = input.type || "video";
  if (typeParam !== "video" && typeParam !== "audio") {
    return { ok: false, error: "Invalid download type. Choose 'video' or 'audio'." };
  }

  let audioBitrate: AudioBitrate | undefined;
  if (input.audioBitrate) {
    if (
      input.audioBitrate === "320" ||
      input.audioBitrate === "192" ||
      input.audioBitrate === "128" ||
      input.audioBitrate === "96"
    ) {
      audioBitrate = input.audioBitrate;
    } else {
      return { ok: false, error: "Invalid audio quality selected." };
    }
  }

  let height: number | undefined;
  if (
    input.height !== undefined &&
    input.height !== null &&
    input.height !== "" &&
    input.height !== "best"
  ) {
    const parsedHeight =
      typeof input.height === "number"
        ? input.height
        : Number.parseInt(String(input.height), 10);
    if (!Number.isInteger(parsedHeight) || parsedHeight < 144 || parsedHeight > 4320) {
      return { ok: false, error: "Invalid video quality selected." };
    }
    height = parsedHeight;
  }

  const preferH264 =
    input.preferH264 === true ||
    input.preferH264 === "true" ||
    input.preferH264 === "1";

  const playlist =
    input.playlist === true || input.playlist === "true" || input.playlist === "1";
  const playlistItems = parsePlaylistItems(input.playlistItems);

  const jobId =
    input.id?.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) ||
    crypto.randomUUID();

  let referer: string | undefined;
  if (input.referer) {
    const refCheck = validateUrlSyntax(input.referer);
    if (refCheck.valid && refCheck.normalizedUrl) {
      referer = refCheck.normalizedUrl;
    }
  }

  return {
    ok: true,
    url: input.url,
    referer,
    type: typeParam,
    height,
    audioBitrate,
    preferH264,
    playlist,
    playlistItems,
    jobId,
    requestedTitle: input.title ?? undefined,
  };
}

/**
 * Streams a media file with HTTP Range (206 Partial Content) support,
 * which iOS Safari / WebKit requires when inspecting & downloading MP4 videos.
 */
function streamFileResponse(params: {
  filePath: string;
  filename: string;
  contentType: string;
  size: number;
  rangeHeader?: string | null;
  onFinish?: () => Promise<void>;
}): Response {
  const total = params.size;
  const range = params.rangeHeader;

  if (range && range.startsWith("bytes=") && total > 0) {
    const [startStr, endStr] = range.replace(/bytes=/, "").split("-");
    const start = Number.parseInt(startStr, 10);
    const end = endStr ? Number.parseInt(endStr, 10) : total - 1;

    if (
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      start >= 0 &&
      end >= start &&
      end < total
    ) {
      const chunkSize = end - start + 1;
      const rangeStream = fs.createReadStream(params.filePath, { start, end });
      if (params.onFinish) {
        const cb = params.onFinish;
        rangeStream.once("close", () => void cb());
        rangeStream.once("error", () => void cb());
      }
      const webStream = Readable.toWeb(rangeStream) as ReadableStream<Uint8Array>;

      return new Response(webStream, {
        status: 206,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": params.contentType,
          "Content-Length": String(chunkSize),
          "Content-Range": `bytes ${start}-${end}/${total}`,
          "Accept-Ranges": "bytes",
          "Content-Disposition": buildContentDisposition(params.filename),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
  }

  const fileStream = fs.createReadStream(params.filePath);

  if (params.onFinish) {
    const cb = params.onFinish;
    fileStream.once("close", () => void cb());
    fileStream.once("error", () => void cb());
  }

  const webStream = Readable.toWeb(fileStream) as ReadableStream<Uint8Array>;

  return new Response(webStream, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": params.contentType,
      "Content-Length": String(total),
      "Accept-Ranges": "bytes",
      "Content-Disposition": buildContentDisposition(params.filename),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { error: "Invalid request payload." },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  const ios = isIosClient(request);

  const parsed = parseDownloadParams({
    url: typeof body.url === "string" ? body.url : "",
    referer: typeof body.referer === "string" ? body.referer : null,
    type: typeof body.type === "string" ? body.type : "video",
    height:
      typeof body.height === "string" || typeof body.height === "number"
        ? body.height
        : null,
    audioBitrate: typeof body.audioBitrate === "string" ? body.audioBitrate : null,
    preferH264: typeof body.preferH264 === "boolean" ? body.preferH264 : ios,
    playlist: typeof body.playlist === "boolean" ? body.playlist : null,
    playlistItems: body.playlistItems,
    id: typeof body.id === "string" ? body.id : null,
    title: typeof body.title === "string" ? body.title : null,
  });

  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  const validation = await validateUrl(parsed.url);
  if (!validation.valid || !validation.normalizedUrl) {
    return NextResponse.json(
      { error: validation.error ?? "Please enter a valid video or audio link." },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  const ip = getClientIp(request);
  const limiter = getRateLimiter();
  const lease = limiter.acquireDownloadSlot(ip);

  if (!lease.allowed) {
    const message =
      lease.reason === "IP_LIMIT"
        ? "You have reached the maximum number of simultaneous downloads. Please wait for one to finish."
        : "The server is currently busy processing other downloads. Please try again in a moment.";
    return NextResponse.json(
      { error: message },
      { status: 429, headers: CORS_HEADERS },
    );
  }

  const jobs = getJobManager();
  let tempDir: string | undefined;

  try {
    tempDir = await createJobTempDir(parsed.jobId);

    const result = await downloadMedia({
      url: validation.normalizedUrl,
      referer: parsed.referer,
      type: parsed.type,
      height: parsed.height,
      audioBitrate: parsed.audioBitrate,
      preferH264: parsed.preferH264,
      playlist: parsed.playlist,
      playlistItems: parsed.playlistItems,
      jobId: parsed.jobId,
      tempDir,
      signal: request.signal,
    });

    const filename = sanitizeFilename(
      parsed.requestedTitle || result.title,
      result.extension,
    );

    jobs.setPreparedFile(parsed.jobId, {
      filePath: result.filePath,
      tempDir,
      filename,
      contentType: result.contentType,
      size: result.size,
    });

    lease.release();

    return NextResponse.json(
      {
        downloadUrl: `/api/download?job=${encodeURIComponent(parsed.jobId)}`,
        filename,
        size: result.size,
      },
      { status: 200, headers: CORS_HEADERS },
    );
  } catch (err) {
    const mapped = mapError(err);
    jobs.update(parsed.jobId, {
      stage: "error",
      error: mapped.message,
    });
    logMessage("error", "Download preparation failed", {
      code: mapped.code,
      status: mapped.status,
    });
    lease.release();
    await cleanupPath(tempDir);
    return NextResponse.json(
      { error: mapped.message },
      { status: mapped.status, headers: CORS_HEADERS },
    );
  }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const preparedJobId = searchParams
    .get("job")
    ?.replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 64);

  if (preparedJobId) {
    const jobs = getJobManager();
    const prepared = jobs.getPreparedFile(preparedJobId);
    if (!prepared) {
      return NextResponse.json(
        {
          error:
            "This download link has expired. Please tap Download again.",
        },
        { status: 410, headers: CORS_HEADERS },
      );
    }

    // Do NOT delete tempDir on the first stream close, because iOS Safari sends
    // a 2-byte Range preflight before downloading the full file. JobManager's TTL
    // timer + background sweep clean up tempDir automatically.
    return streamFileResponse({
      filePath: prepared.filePath,
      filename: prepared.filename,
      contentType: prepared.contentType,
      size: prepared.size,
      rangeHeader: request.headers.get("range"),
    });
  }

  const ios = isIosClient(request);

  const parsed = parseDownloadParams({
    url: searchParams.get("url") ?? "",
    referer: searchParams.get("referer"),
    type: searchParams.get("type") ?? "video",
    height: searchParams.get("height"),
    audioBitrate: searchParams.get("audioBitrate"),
    preferH264: searchParams.get("preferH264") ?? (ios ? "1" : null),
    playlist: searchParams.get("playlist"),
    playlistItems: searchParams.get("playlistItems"),
    id: searchParams.get("id"),
    title: searchParams.get("title"),
  });

  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  const validation = await validateUrl(parsed.url);
  if (!validation.valid || !validation.normalizedUrl) {
    return NextResponse.json(
      { error: validation.error ?? "Please enter a valid video or audio link." },
      { status: 400, headers: CORS_HEADERS },
    );
  }

  const ip = getClientIp(request);
  const limiter = getRateLimiter();
  const lease = limiter.acquireDownloadSlot(ip);

  if (!lease.allowed) {
    const message =
      lease.reason === "IP_LIMIT"
        ? "You have reached the maximum number of simultaneous downloads. Please wait for one to finish."
        : "The server is currently busy processing other downloads. Please try again in a moment.";
    return NextResponse.json(
      { error: message },
      { status: 429, headers: CORS_HEADERS },
    );
  }

  const jobs = getJobManager();
  let tempDir: string | undefined;
  let cleanedUp = false;

  const finalize = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    lease.release();
    await cleanupPath(tempDir);
  };

  try {
    tempDir = await createJobTempDir(parsed.jobId);

    const result = await downloadMedia({
      url: validation.normalizedUrl,
      referer: parsed.referer,
      type: parsed.type,
      height: parsed.height,
      audioBitrate: parsed.audioBitrate,
      preferH264: parsed.preferH264,
      playlist: parsed.playlist,
      playlistItems: parsed.playlistItems,
      jobId: parsed.jobId,
      tempDir,
      signal: request.signal,
    });

    const filename = sanitizeFilename(
      parsed.requestedTitle || result.title,
      result.extension,
    );

    return streamFileResponse({
      filePath: result.filePath,
      filename,
      contentType: result.contentType,
      size: result.size,
      onFinish: finalize,
    });
  } catch (err) {
    const mapped = mapError(err);
    jobs.update(parsed.jobId, {
      stage: "error",
      error: mapped.message,
    });
    logMessage("error", "Download failed", {
      code: mapped.code,
      status: mapped.status,
    });
    await finalize();
    return NextResponse.json(
      { error: mapped.message },
      { status: mapped.status, headers: CORS_HEADERS },
    );
  }
}
