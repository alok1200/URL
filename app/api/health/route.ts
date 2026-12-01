import { NextResponse } from "next/server";
import { checkBinaries } from "@/lib/media";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const bins = await checkBinaries();
  const ok = bins.ytdlp && bins.ffmpeg;
  return NextResponse.json(
    {
      status: ok ? "ok" : "degraded",
      ytdlp: bins.ytdlp,
      ffmpeg: bins.ffmpeg,
      timestamp: new Date().toISOString(),
    },
    { status: ok ? 200 : 503 },
  );
}
