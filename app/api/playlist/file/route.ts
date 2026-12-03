import { NextResponse } from "next/server";
import { buildCorsHeaders } from "@/lib/security";
import { getReadyPlaylistFile } from "@/lib/playlist-jobs";
import { serveReadyFile } from "@/lib/ready-file";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: buildCorsHeaders(request) });
}

export async function GET(request: Request) {
  const jobId = new URL(request.url).searchParams.get("jobId");
  if (!jobId) {
    return NextResponse.json({ error: "Missing jobId." }, { status: 400, headers: buildCorsHeaders(request) });
  }

  const ready = getReadyPlaylistFile(jobId);
  return serveReadyFile(request, ready && { ...ready, contentType: "application/zip" });
}

export const HEAD = GET;
