import type { NextConfig } from "next";

// The dashboard is a live, client-rendered view of runs: nothing to prerender,
// so Cache Components and partial prefetching stay off.
const nextConfig: NextConfig = {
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
