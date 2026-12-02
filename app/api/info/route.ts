import { NextResponse } from "next/server";
import {
  buildCorsHeaders,
  checkRateLimit,
  getClientIp,
  validateCookiesText,
  validateSafeUrl,
} from "@/lib/security";
import { fetchMediaInfo } from "@/lib/media";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: buildCorsHeaders(request) });
}

async function handleInfoRequest(
  request: Request,
  rawUrl: string,
  playlistParam?: string | boolean | null,
  rawCookiesText?: string | null,
) {
  const cors = buildCorsHeaders(request);
  const ip = getClientIp(request);
  if (!checkRateLimit(ip)) {
    return NextResponse.json(
      { error: "Too many requests. Please wait a minute and try again." },
      { status: 429, headers: cors },
    );
  }

  const playlistOption =
    playlistParam === true || playlistParam === "1"
      ? true
      : playlistParam === false || playlistParam === "0"
        ? false
        : undefined;

  const check = await validateSafeUrl(rawUrl);
  if (!check.valid || !check.url) {
    return NextResponse.json({ error: check.error || "Invalid link." }, { status: 400, headers: cors });
  }

  const cookieCheck = validateCookiesText(rawCookiesText);
  if (!cookieCheck.valid) {
    return NextResponse.json(
      { error: cookieCheck.error || "Invalid cookies.txt." },
      { status: 400, headers: cors },
    );
  }

  try {
    const info = await fetchMediaInfo(check.url, {
      playlist: playlistOption,
      cookiesText: cookieCheck.cookiesText,
    });
    return NextResponse.json(info, {
      status: 200,
      headers: { "Cache-Control": "no-store", ...cors },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not fetch media info.";
    return NextResponse.json({ error: message }, { status: 422, headers: cors });
  }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  return handleInfoRequest(request, searchParams.get("url") || "", searchParams.get("playlist"));
}

export async function POST(request: Request) {
  const cors = buildCorsHeaders(request);
  let body: { url?: string; playlist?: boolean | string; cookiesText?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400, headers: cors });
  }
  return handleInfoRequest(request, body.url || "", body.playlist, body.cookiesText);
}
