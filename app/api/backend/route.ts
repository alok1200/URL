import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  const config = process.env.LINKDROP_BACKEND_CONFIG?.trim();
  if (!config) return NextResponse.json({ youtubeApiBase: null });

  const headers = { "Cache-Control": "public, max-age=0, s-maxage=15" };
  try {
    const endpoint = new URL(config);
    if (endpoint.origin !== "https://edge-config.vercel.com") throw new Error();

    const response = await fetch(endpoint, { cache: "no-store", signal: AbortSignal.timeout(2500) });
    if (!response.ok) throw new Error();

    const value: unknown = await response.json();
    if (typeof value !== "string" || !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(value)) {
      throw new Error();
    }
    return NextResponse.json({ youtubeApiBase: value }, { headers });
  } catch {
    return NextResponse.json({ error: "The YouTube download server is temporarily unavailable." }, { status: 503, headers });
  }
}
