import crypto from "node:crypto";
import fs from "node:fs";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import {
  acquireDownloadSlot,
  buildContentDisposition,
  buildCorsHeaders,
  checkRateLimit,
  getClientIp,
  validateClipSection,
  validateCookiesText,
  validateQuality,
  validateSafeUrl,
  verifyCaptchaToken,
  type DownloadMode,
} from "@/lib/security";
import { prepareMediaDownload, type PreparedDownload } from "@/lib/media";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

interface StoredReadyFile extends PreparedDownload {
  expiresAt: number;
}

const globalDownloads = globalThis as unknown as {
  __linkdropReadyDownloads?: Map<string, StoredReadyFile>;
};
if (!globalDownloads.__linkdropReadyDownloads) {
  globalDownloads.__linkdropReadyDownloads = new Map<string, StoredReadyFile>();
}

function getReadyStore(): Map<string, StoredReadyFile> {
  const store = globalDownloads.__linkdropReadyDownloads!;
  const now = Date.now();
  for (const [token, item] of store.entries()) {
    if (now > item.expiresAt) {
      store.delete(token);
      void item.cleanup();
    }
  }
  return store;
}

export function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: buildCorsHeaders(request) });
}

async function handleDownloadRequest(
  request: Request,
  params: {
    rawUrl: string;
    modeParam: string;
    qualityParam?: string | null;
    titleHint?: string;
    captchaToken?: string | null;
    rawCookiesText?: string | null;
    clipStart?: string | null;
    clipEnd?: string | null;
    prepareOnly?: boolean;
  },
) {
  const cors = buildCorsHeaders(request);
  const ip = getClientIp(request);
  if (!checkRateLimit(ip)) {
    return NextResponse.json(
      { error: "Too many requests. Please wait a minute and try again." },
      { status: 429, headers: cors },
    );
  }

  const modeNorm = (params.modeParam || "video").toLowerCase();
  if (modeNorm !== "video" && modeNorm !== "audio" && modeNorm !== "direct") {
    return NextResponse.json(
      { error: "Invalid mode. Choose video, audio, or direct." },
      { status: 400, headers: cors },
    );
  }
  const mode = modeNorm as DownloadMode;

  const captchaOk = await verifyCaptchaToken(params.captchaToken);
  if (!captchaOk) {
    return NextResponse.json({ error: "CAPTCHA verification failed." }, { status: 403, headers: cors });
  }

  const urlCheck = await validateSafeUrl(params.rawUrl);
  if (!urlCheck.valid || !urlCheck.url) {
    return NextResponse.json({ error: urlCheck.error || "Invalid link." }, { status: 400, headers: cors });
  }

  const qualityCheck = validateQuality(mode, params.qualityParam);
  if (!qualityCheck.valid) {
    return NextResponse.json(
      { error: qualityCheck.error || "Invalid quality." },
      { status: 400, headers: cors },
    );
  }

  const cookieCheck = validateCookiesText(params.rawCookiesText);
  if (!cookieCheck.valid) {
    return NextResponse.json(
      { error: cookieCheck.error || "Invalid cookies.txt." },
      { status: 400, headers: cors },
    );
  }

  const sectionCheck = validateClipSection(params.clipStart, params.clipEnd);
  if (!sectionCheck.valid) {
    return NextResponse.json(
      { error: sectionCheck.error || "Invalid clip range." },
      { status: 400, headers: cors },
    );
  }

  const releaseSlot = acquireDownloadSlot();
  if (!releaseSlot) {
    return NextResponse.json(
      { error: "Server is busy with other downloads. Please try again in a moment." },
      { status: 503, headers: cors },
    );
  }

  let cleaned = false;
  let cleanupFile: (() => Promise<void>) | undefined;
  const finish = () => {
    if (cleaned) return;
    cleaned = true;
    releaseSlot();
    if (cleanupFile) void cleanupFile();
  };

  try {
    const prepared = await prepareMediaDownload({
      url: urlCheck.url,
      mode,
      height: qualityCheck.height,
      audioBitrate: qualityCheck.audioBitrate,
      titleHint: params.titleHint,
      cookiesText: cookieCheck.cookiesText,
      sectionArg: sectionCheck.sectionArg,
      signal: request.signal,
    });

    // Fast zero-buffering path: return a lightweight download token so the browser streams
    // the file directly to disk without buffering it in JavaScript `res.blob()` memory.
    if (params.prepareOnly) {
      releaseSlot();
      const token = crypto.randomUUID();
      getReadyStore().set(token, {
        ...prepared,
        expiresAt: Date.now() + 5 * 60 * 1000,
      });
      return NextResponse.json(
        {
          token,
          filename: prepared.filename,
          size: prepared.size,
        },
        { status: 200, headers: { "Cache-Control": "no-store", ...cors } },
      );
    }

    cleanupFile = prepared.cleanup;

    const fileStream = fs.createReadStream(prepared.filePath);
    fileStream.once("close", finish);
    fileStream.once("error", finish);
    request.signal.addEventListener("abort", () => {
      fileStream.destroy();
      finish();
    });

    const webStream = Readable.toWeb(fileStream) as unknown as ReadableStream<Uint8Array>;

    return new Response(webStream, {
      status: 200,
      headers: {
        "Content-Type": prepared.contentType,
        "Content-Length": String(prepared.size),
        "Content-Disposition": buildContentDisposition(prepared.filename),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...cors,
      },
    });
  } catch (err) {
    finish();
    const message = err instanceof Error ? err.message : "Download failed.";
    return NextResponse.json({ error: message }, { status: 422, headers: cors });
  }
}

export async function GET(request: Request) {
  const cors = buildCorsHeaders(request);
  const { searchParams } = new URL(request.url);
  const token = searchParams.get("token");

  if (token) {
    const store = getReadyStore();
    const item = store.get(token);
    if (!item || !fs.existsSync(item.filePath)) {
      return NextResponse.json(
        { error: "Prepared file expired or was already cleaned up." },
        { status: 404, headers: cors },
      );
    }

    const fileStream = fs.createReadStream(item.filePath);
    fileStream.once("close", () => {
      // Keep file for 2 minutes after transfer so Save Again works instantly, then delete
      setTimeout(() => {
        store.delete(token);
        void item.cleanup();
      }, 2 * 60 * 1000).unref();
    });
    request.signal.addEventListener("abort", () => {
      fileStream.destroy();
    });

    const webStream = Readable.toWeb(fileStream) as unknown as ReadableStream<Uint8Array>;
    return new Response(webStream, {
      status: 200,
      headers: {
        "Content-Type": item.contentType,
        "Content-Length": String(item.size),
        "Content-Disposition": buildContentDisposition(item.filename),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...cors,
      },
    });
  }

  return handleDownloadRequest(request, {
    rawUrl: searchParams.get("url") || "",
    modeParam: searchParams.get("mode") || "video",
    qualityParam: searchParams.get("quality"),
    titleHint: searchParams.get("title") || undefined,
    captchaToken: searchParams.get("captcha"),
    clipStart: searchParams.get("clipStart"),
    clipEnd: searchParams.get("clipEnd"),
  });
}

export async function POST(request: Request) {
  const cors = buildCorsHeaders(request);
  let body: {
    url?: string;
    mode?: string;
    quality?: string;
    title?: string;
    captcha?: string;
    cookiesText?: string;
    clipStart?: string;
    clipEnd?: string;
    prepareOnly?: boolean;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400, headers: cors });
  }

  return handleDownloadRequest(request, {
    rawUrl: body.url || "",
    modeParam: body.mode || "video",
    qualityParam: body.quality,
    titleHint: body.title,
    captchaToken: body.captcha,
    rawCookiesText: body.cookiesText,
    clipStart: body.clipStart,
    clipEnd: body.clipEnd,
    prepareOnly: Boolean(body.prepareOnly),
  });
}
