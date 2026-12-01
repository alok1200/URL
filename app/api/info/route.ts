import { NextResponse } from "next/server";
import { checkRateLimit, getClientIp, validateSafeUrl } from "@/lib/security";
import { fetchMediaInfo } from "@/lib/media";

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

  const rawUrl = new URL(request.url).searchParams.get("url") || "";
  const check = await validateSafeUrl(rawUrl);
  if (!check.valid || !check.url) {
    return NextResponse.json({ error: check.error || "Invalid link." }, { status: 400 });
  }

  try {
    const info = await fetchMediaInfo(check.url);
    return NextResponse.json(info, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not fetch media info.";
    return NextResponse.json({ error: message }, { status: 422 });
  }
}
