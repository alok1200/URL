import path from "node:path";
import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

export default function nextConfig(phase: string): NextConfig {
  const isDev = phase === PHASE_DEVELOPMENT_SERVER;

  return {
    // Isolate dev cache (.next-dev) from production builds (.next) so `npm run build`
    // never corrupts a running `npm run dev` server. Vercel & Docker still use `.next`.
    ...(isDev ? { distDir: ".next-dev" } : {}),
    ...(process.env.DOCKER_BUILD === "1" ? { output: "standalone" } : {}),
    ...(!process.env.VERCEL ? { outputFileTracingRoot: path.join(__dirname) } : {}),
    serverExternalPackages: ["ffmpeg-static"],
    ...(process.env.VERCEL
      ? {
          outputFileTracingIncludes: {
            "/api/download": ["./node_modules/ffmpeg-static/ffmpeg"],
            "/api/playlist": ["./node_modules/ffmpeg-static/ffmpeg"],
            "/api/info": ["./node_modules/ffmpeg-static/ffmpeg"],
            "/api/health": ["./node_modules/ffmpeg-static/ffmpeg"],
          },
        }
      : {}),
    images: {
      unoptimized: true,
    },
  };
}
