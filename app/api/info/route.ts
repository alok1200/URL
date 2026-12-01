import { NextResponse } from "next/server";
import { buildCorsHeaders, checkRateLimit, getClientIp, validateSafeUrl } from "@/lib/security";
import { fetchMediaInfo } from "@/lib/media";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: buildCorsHeaders(request) });
}

export async function GET(request: Request) {
  const cors = buildCorsHeaders(request);
  const ip = getClientIp(request);
  if (!checkRateLimit(ip)) {
    return NextResponse.json(
      { error: "Too many requests. Please wait a minute and try again." },
      { status: 429, headers: cors },
    );
  }

  const { searchParams } = new URL(request.url);
  const rawUrl = searchParams.get("url") || "";
  const playlistParam = searchParams.get("playlist");
  const playlistOption =
    playlistParam === "1" ? true : playlistParam === "0" ? false : undefined;

  const check = await validateSafeUrl(rawUrl);
  if (!check.valid || !check.url) {
    return NextResponse.json({ error: check.error || "Invalid link." }, { status: 400, headers: cors });
  }

  try {
    const info = await fetchMediaInfo(check.url, { playlist: playlistOption });
    return NextResponse.json(info, {
      status: 200,
      headers: { "Cache-Control": "no-store", ...cors },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not fetch media info.";
    return NextResponse.json({ error: message }, { status: 422, headers: cors });
  }
}
