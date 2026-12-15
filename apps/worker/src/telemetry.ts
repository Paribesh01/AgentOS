// Loaded first by main.ts. Everything here is opt-in through environment variables.
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import * as Sentry from "@sentry/node";

let sdk: NodeSDK | null = null;

/** OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 sends engine spans to Jaeger/Tempo. */
if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? "agentos-worker",
    traceExporter: new OTLPTraceExporter(),
  });
  sdk.start();
}

/** SENTRY_DSN reports runs that fail for good, with run id and workflow tags. */
export const sentryEnabled = Boolean(process.env.SENTRY_DSN);
if (sentryEnabled) {
  Sentry.init({ dsn: process.env.SENTRY_DSN, environment: process.env.NODE_ENV ?? "development", tracesSampleRate: 0 });
}

export function reportRunFailure(run: { id: string; workflow: string; agent_id: string | null }, err: unknown): void {
  if (!sentryEnabled) return;
  Sentry.withScope((scope) => {
    scope.setTag("run_id", run.id);
    scope.setTag("workflow", run.workflow);
    if (run.agent_id) scope.setTag("agent_id", run.agent_id);
    Sentry.captureException(err);
  });
}

export async function shutdownTelemetry(): Promise<void> {
  await sdk?.shutdown().catch(() => {});
  if (sentryEnabled) await Sentry.flush(2000);
}
