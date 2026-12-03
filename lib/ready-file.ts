import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { buildContentDisposition, buildCorsHeaders } from "./security";

export async function serveReadyFile(
  request: Request,
  file: { filePath: string; filename: string; contentType: string; size: number } | null,
): Promise<Response> {
  const headers = new Headers({ "Cache-Control": "no-store, no-transform", ...buildCorsHeaders(request) });
  const details = file && await stat(file.filePath).catch(() => null);
  if (!file || !details?.isFile() || file.size <= 0 || details.size !== file.size) {
    headers.set("Content-Type", "application/json");
    const error = { error: "The prepared file is unavailable. Start the download again." };
    return new Response(request.method === "HEAD" ? null : JSON.stringify(error), { status: 404, headers });
  }

  headers.set("Content-Type", file.contentType);
  headers.set("Content-Disposition", buildContentDisposition(file.filename));
  headers.set("X-LinkDrop-File-Size", String(file.size));
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Accept-Ranges", "bytes");
  let start = 0;
  let end = file.size - 1;
  const range = request.method === "GET" ? request.headers.get("range") : null;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match && (match[1] || match[2])) {
      start = match[1] ? Number(match[1]) : Math.max(file.size - Number(match[2]), 0);
      if (match[1] && match[2]) end = Math.min(Number(match[2]), end);
    }
    if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || start > end) {
      headers.set("Content-Range", `bytes */${file.size}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set("Content-Range", `bytes ${start}-${end}/${file.size}`);
  }

  headers.set("Content-Length", String(end - start + 1));
  if (request.method === "HEAD") return new Response(null, { headers });

  const stream = createReadStream(file.filePath, { start, end, signal: request.signal });
  return new Response(Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, {
    status: range ? 206 : 200,
    headers,
  });
}
