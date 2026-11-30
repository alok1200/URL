import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Enable standalone output for Docker builds; keep standard output for Vercel
  ...(process.env.DOCKER_BUILD === "1" ? { output: "standalone" } : {}),
  // Only set local outputFileTracingRoot outside Vercel so Vercel's native file tracer works cleanly
  ...(!process.env.VERCEL ? { outputFileTracingRoot: path.join(__dirname) } : {}),
  serverExternalPackages: ["ffmpeg-static"],
  images: {
    unoptimized: true,
  },
};

export default nextConfig;
