import fs from "node:fs";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import {
  acquireDownloadSlot,
  buildContentDisposition,
  checkRateLimit,
  getClientIp,
  validateQuality,
  validateSafeUrl,
  verifyCaptchaToken,
  type DownloadMode,
} from "@/lib/security";
import { prepareMediaDownload } from "@/lib/media";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const ip = getClientIp(request);
  if (!checkRateLimit(ip)) {
    return NextResponse.json(
      { error: "Too many requests. Please wait a minute and try again." },
      { status: 429 },
    );
  }

  const { searchParams } = new URL(request.url);
  const rawUrl = searchParams.get("url") || "";
  const modeParam = (searchParams.get("mode") || "video").toLowerCase();
  const qualityParam = searchParams.get("quality");
  const titleHint = searchParams.get("title") || undefined;
  const captchaToken = searchParams.get("captcha");

  if (modeParam !== "video" && modeParam !== "audio" && modeParam !== "direct") {
    return NextResponse.json({ error: "Invalid mode. Choose video, audio, or direct." }, { status: 400 });
  }
  const mode = modeParam as DownloadMode;

  const captchaOk = await verifyCaptchaToken(captchaToken);
  if (!captchaOk) {
    return NextResponse.json({ error: "CAPTCHA verification failed." }, { status: 403 });
  }

  const urlCheck = await validateSafeUrl(rawUrl);
  if (!urlCheck.valid || !urlCheck.url) {
    return NextResponse.json({ error: urlCheck.error || "Invalid link." }, { status: 400 });
  }

  const qualityCheck = validateQuality(mode, qualityParam);
  if (!qualityCheck.valid) {
    return NextResponse.json({ error: qualityCheck.error || "Invalid quality." }, { status: 400 });
  }

  const releaseSlot = acquireDownloadSlot();
  if (!releaseSlot) {
    return NextResponse.json(
      { error: "Server is busy with other downloads. Please try again in a moment." },
      { status: 503 },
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
      titleHint,
      signal: request.signal,
    });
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
      },
    });
  } catch (err) {
    finish();
    const message = err instanceof Error ? err.message : "Download failed.";
    return NextResponse.json({ error: message }, { status: 422 });
  }
}
