import { defineConfig } from "tsup";

// The engine, runtime and db code are private workspace packages: bundle them
// into this package (JS and types) so users install one package. Everything
// else stays a normal dependency.
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node20",
  platform: "node",
  outDir: "dist",
  clean: true,
  // No source maps: they would point at workspace paths that don't exist in node_modules.
  sourcemap: false,
  // Types are bundled from the workspace sources (tsconfig.build.json paths).
  tsconfig: "tsconfig.build.json",
  dts: { resolve: [/^@agentos\//] },
  noExternal: [/^@agentos\//],
  external: ["pg", "bullmq", "@opentelemetry/api", "@anthropic-ai/sdk", /^@modelcontextprotocol\/sdk/, "@paribeshn/agentos", "zod"],
});
