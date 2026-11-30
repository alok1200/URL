import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Enable standalone output for Docker builds; keep standard output for Vercel
  ...(process.env.DOCKER_BUILD === "1" ? { output: "standalone" } : {}),
  outputFileTracingRoot: path.join(__dirname),
  images: {
    unoptimized: true,
  },
};

export default nextConfig;
