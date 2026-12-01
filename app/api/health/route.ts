import { NextResponse } from "next/server";
import { checkBinaries } from "@/lib/media";
import { buildCorsHeaders } from "@/lib/security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: buildCorsHeaders() });
}

export async function GET() {
  const bins = await checkBinaries();
  const ok = bins.ytdlp && bins.ffmpeg;
  return NextResponse.json(
    {
      status: ok ? "ok" : "degraded",
      ...bins,
      timestamp: new Date().toISOString(),
    },
    {
      status: ok ? 200 : 503,
      headers: {
        "Cache-Control": "no-store",
        ...buildCorsHeaders(),
      },
    },
  );
}
