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
    "Content-Disposition, Content-Length, Content-Range, Accept-Ranges, X-File-Size",
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function HEAD(request: Request) {
  const jobId = new URL(request.url).searchParams.get("job");
  if (!jobId) {
    return new Response(null, { status: 405, headers: { ...CORS_HEADERS, Allow: "GET, POST, OPTIONS" } });
  }
  return servePreparedFile(jobId, request, true);
}

function isIosClient(request: Request): boolean {
  const ua = request.headers.get("user-agent") ?? "";
  return /iPhone|iPad|iPod/i.test(ua);
}

function parsePlaylistItems(raw: unknown): number[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  if (items.length === 0 || items.length > 5000) return undefined;

  const indices = items.map((item: unknown) => {
    if (typeof item === "number") return item;
    return typeof item === "string" && /^\d+$/.test(item.trim()) ? Number(item) : NaN;
  });
  if (indices.some((index) => !Number.isInteger(index) || index < 1 || index > 5000)) {
    return undefined;
  }
  return [...new Set(indices)].sort((a, b) => a - b);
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
        : Number(input.height);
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
  if (input.playlistItems != null && (!playlist || !playlistItems)) {
    return { ok: false, error: "Invalid playlist item selection." };
  }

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

function streamFileResponse(params: {
  filePath: string;
  filename: string;
  contentType: string;
  size: number;
  rangeHeader?: string | null;
  headOnly?: boolean;
  onFinish?: () => void;
}): Response {
  const { size, rangeHeader, headOnly, onFinish } = params;
  const headers = new Headers({
    ...CORS_HEADERS,
    "Content-Type": params.contentType,
    "Content-Length": String(size),
    "X-File-Size": String(size),
    "Content-Disposition": buildContentDisposition(params.filename),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  let range: { start: number; end: number } | undefined;

  if (rangeHeader !== undefined) {
    headers.set("Accept-Ranges", "bytes");
    const match = !headOnly && rangeHeader?.match(/^bytes=(\d*)-(\d*)$/i);
    if (match && (match[1] || match[2])) {
      const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
      const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
      if (start >= size || end < start || (!match[1] && Number(match[2]) === 0)) {
        headers.set("Content-Range", `bytes */${size}`);
        headers.set("Content-Length", "0");
        onFinish?.();
        return new Response(null, { status: 416, headers });
      }
      range = { start, end };
      headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
      headers.set("Content-Length", String(end - start + 1));
    }
  }

  if (headOnly) {
    onFinish?.();
    return new Response(null, { headers });
  }

  const file = fs.createReadStream(params.filePath, range);
  if (onFinish) file.once("close", onFinish);
  // Node and DOM declare different BYOB overloads for the same runtime Web Stream.
  const stream = Readable.toWeb(file, {
    strategy: { highWaterMark: file.readableHighWaterMark, size: (chunk: Buffer) => chunk.byteLength },
  }) as unknown as ReadableStream<Uint8Array>;
  return new Response(stream, { status: range ? 206 : 200, headers });
}

function servePreparedFile(id: string, request: Request, headOnly = false): Response {
  const prepared = getJobManager().openPreparedFile(id);
  if (!prepared) {
    const headers = { ...CORS_HEADERS, "Cache-Control": "no-store" };
    return headOnly
      ? new Response(null, { status: 410, headers })
      : NextResponse.json(
          { error: "This download link has expired. Please tap Download again." },
          { status: 410, headers },
        );
  }
  return streamFileResponse({
    ...prepared.file,
    rangeHeader: request.headers.get("range"),
    headOnly,
    onFinish: prepared.release,
  });
}

export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    const payload: unknown = await request.json();
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("Expected a JSON object");
    }
    body = payload as Record<string, unknown>;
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

  return handleDownload(request, parsed, true);
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const preparedJobId = searchParams.get("job");
  if (preparedJobId !== null) return servePreparedFile(preparedJobId, request);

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

  return handleDownload(request, parsed, false);
}

async function handleDownload(
  request: Request,
  parsed: ReturnType<typeof parseDownloadParams>,
  prepare: boolean,
): Promise<Response> {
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
  if (!jobs.start(parsed.jobId)) {
    lease.release();
    return NextResponse.json(
      { error: "This download ID is already in use. Please start a new download." },
      { status: 409, headers: CORS_HEADERS },
    );
  }

  let tempDir: string | undefined;

  const finalize = async () => {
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

    if (prepare) {
      jobs.setPreparedFile(parsed.jobId, { ...result, tempDir, filename });
      lease.release();
      return NextResponse.json(
        { downloadUrl: `/api/download?job=${parsed.jobId}`, filename, size: result.size },
        { headers: { ...CORS_HEADERS, "Cache-Control": "no-store" } },
      );
    }

    return streamFileResponse({
      ...result,
      filename,
      onFinish: () => void finalize(),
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
      { error: mapped.message, code: mapped.code },
      { status: mapped.status, headers: CORS_HEADERS },
    );
  }
}
