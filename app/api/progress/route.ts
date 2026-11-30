import { getJobManager, type ProgressEvent } from "@/lib/job-manager";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const jobId = searchParams.get("id");
  const cors = { "Access-Control-Allow-Origin": process.env.CORS_ORIGIN || "*" };

  if (!jobId || !/^[a-zA-Z0-9_-]{1,64}$/.test(jobId)) {
    return Response.json({ error: "Missing or invalid job ID" }, { status: 400, headers: cors });
  }

  const jobs = getJobManager();
  const encoder = new TextEncoder();
  let disconnect: (() => void) | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;

      const close = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        clearInterval(heartbeat);
        request.signal.removeEventListener("abort", close);
        try {
          controller.close();
        } catch {
          // Reader cancellation may already have closed the stream.
        }
      };

      const send = (event: ProgressEvent) => {
        if (closed) return;
        try {
          const complete = event.stage === "ready" || event.stage === "error";
          if (complete || (controller.desiredSize ?? 0) > 0) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          }
          if (complete) close();
        } catch {
          close();
        }
      };

      const unsubscribe = jobs.subscribe(jobId, send);
      const heartbeat = setInterval(() => {
        if ((controller.desiredSize ?? 0) > 0) {
          controller.enqueue(encoder.encode(": keep-alive\n\n"));
        }
      }, 15_000);

      disconnect = close;
      request.signal.addEventListener("abort", close, { once: true });
      if (request.signal.aborted) {
        close();
      } else {
        const state = jobs.getState(jobId);
        if (state) send(state);
      }
    },
    cancel() {
      disconnect?.();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      ...cors,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
