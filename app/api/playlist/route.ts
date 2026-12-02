import { NextResponse } from "next/server";
import {
  buildCorsHeaders,
  checkRateLimit,
  getClientIp,
  validateCookiesText,
  validatePlaylistItems,
  validateQuality,
  validateSafeUrl,
  verifyCaptchaToken,
} from "@/lib/security";
import {
  cancelPlaylistJob,
  getPlaylistJobSnapshot,
  startPlaylistJob,
} from "@/lib/playlist-jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: buildCorsHeaders(request) });
}

export async function POST(request: Request) {
  const cors = buildCorsHeaders(request);
  const ip = getClientIp(request);
  if (!checkRateLimit(ip)) {
    return NextResponse.json(
      { error: "Too many requests. Please wait a minute and try again." },
      { status: 429, headers: cors },
    );
  }

  let body: {
    url?: string;
    mode?: string;
    quality?: string;
    title?: string;
    expectedTotal?: number;
    playlistItems?: string;
    cookiesText?: string;
    captcha?: string;
  };

  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400, headers: cors });
  }

  const mode = (body.mode || "video").toLowerCase();
  if (mode !== "video" && mode !== "audio") {
    return NextResponse.json(
      { error: "Invalid playlist mode. Choose video or audio." },
      { status: 400, headers: cors },
    );
  }

  const captchaOk = await verifyCaptchaToken(body.captcha);
  if (!captchaOk) {
    return NextResponse.json({ error: "CAPTCHA verification failed." }, { status: 403, headers: cors });
  }

  const urlCheck = await validateSafeUrl(body.url || "");
  if (!urlCheck.valid || !urlCheck.url) {
    return NextResponse.json(
      { error: urlCheck.error || "Invalid playlist link." },
      { status: 400, headers: cors },
    );
  }

  const qualityCheck = validateQuality(mode, body.quality);
  if (!qualityCheck.valid) {
    return NextResponse.json(
      { error: qualityCheck.error || "Invalid quality." },
      { status: 400, headers: cors },
    );
  }

  const itemsCheck = validatePlaylistItems(body.playlistItems);
  if (!itemsCheck.valid) {
    return NextResponse.json(
      { error: itemsCheck.error || "Invalid playlist selection." },
      { status: 400, headers: cors },
    );
  }

  const cookieCheck = validateCookiesText(body.cookiesText);
  if (!cookieCheck.valid) {
    return NextResponse.json(
      { error: cookieCheck.error || "Invalid cookies.txt." },
      { status: 400, headers: cors },
    );
  }

  const started = await startPlaylistJob({
    url: urlCheck.url,
    mode,
    height: qualityCheck.height,
    audioBitrate: qualityCheck.audioBitrate,
    titleHint: body.title,
    expectedTotal:
      itemsCheck.count ?? (typeof body.expectedTotal === "number" ? body.expectedTotal : undefined),
    playlistItems: itemsCheck.items,
    cookiesText: cookieCheck.cookiesText,
  });

  if ("error" in started) {
    return NextResponse.json({ error: started.error }, { status: started.status, headers: cors });
  }

  return NextResponse.json({ jobId: started.jobId }, { status: 202, headers: cors });
}

export async function GET(request: Request) {
  const cors = buildCorsHeaders(request);
  const jobId = new URL(request.url).searchParams.get("jobId") || "";
  if (!jobId) {
    return NextResponse.json({ error: "Missing jobId." }, { status: 400, headers: cors });
  }

  const snapshot = getPlaylistJobSnapshot(jobId);
  if (!snapshot) {
    return NextResponse.json({ error: "Playlist job not found or expired." }, { status: 404, headers: cors });
  }

  return NextResponse.json(snapshot, {
    status: 200,
    headers: { "Cache-Control": "no-store", ...cors },
  });
}

export async function DELETE(request: Request) {
  const cors = buildCorsHeaders(request);
  const jobId = new URL(request.url).searchParams.get("jobId") || "";
  if (!jobId) {
    return NextResponse.json({ error: "Missing jobId." }, { status: 400, headers: cors });
  }

  await cancelPlaylistJob(jobId);
  return NextResponse.json({ cancelled: true }, { status: 200, headers: cors });
}
