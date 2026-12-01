import fs from "node:fs";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { buildContentDisposition, buildCorsHeaders } from "@/lib/security";
import { getReadyPlaylistFile } from "@/lib/playlist-jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export function OPTIONS(request: Request) {
  return new NextResponse(null, { status: 204, headers: buildCorsHeaders(request) });
}

export async function GET(request: Request) {
  const cors = buildCorsHeaders(request);
  const jobId = new URL(request.url).searchParams.get("jobId") || "";
  if (!jobId) {
    return NextResponse.json({ error: "Missing jobId." }, { status: 400, headers: cors });
  }

  const ready = getReadyPlaylistFile(jobId);
  if (!ready || !fs.existsSync(ready.zipPath)) {
    return NextResponse.json(
      { error: "Playlist ZIP file is not ready or has already been cleaned up." },
      { status: 404, headers: cors },
    );
  }

  const fileStream = fs.createReadStream(ready.zipPath);
  fileStream.once("close", ready.scheduleCleanup);
  request.signal.addEventListener("abort", () => {
    fileStream.destroy();
  });

  const webStream = Readable.toWeb(fileStream) as unknown as ReadableStream<Uint8Array>;

  return new Response(webStream, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(ready.size),
      "Content-Disposition": buildContentDisposition(ready.filename),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...cors,
    },
  });
}
