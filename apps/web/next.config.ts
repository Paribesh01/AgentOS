import path from "node:path";
import type { NextConfig } from "next";

// The dashboard is a live, client-rendered view of runs: nothing to prerender,
// so Cache Components and partial prefetching stay off.
//
// NEXT_OUTPUT=standalone (set by the Dockerfile) emits a minimal server.js plus
// only the node_modules files it needs. Tracing starts at the monorepo root so
// workspace files are included. Local `next start` is unaffected.
const standalone = process.env.NEXT_OUTPUT === "standalone";

const nextConfig: NextConfig = {
  ...(standalone ? { output: "standalone" as const, outputFileTracingRoot: path.resolve(process.cwd(), "../..") } : {}),
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
