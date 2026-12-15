import { SpanStatusCode, trace, type Attributes, type Span } from "@opentelemetry/api";

/**
 * OpenTelemetry spans for the engine itself. With no SDK registered these are
 * no-ops; the worker registers one when OTEL_EXPORTER_OTLP_ENDPOINT is set,
 * so traces go to Jaeger, Grafana Tempo, Honeycomb, ...
 */
export const tracer = trace.getTracer("agentos-engine", "0.1.0");

export async function inSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (err) {
      const e = err as Error;
      // Suspends and lease handoffs are control flow, not errors.
      if (e?.name === "SuspendSignal") span.setAttribute("agentos.suspended", true);
      else {
        span.recordException(e);
        span.setStatus({ code: SpanStatusCode.ERROR, message: e?.message });
      }
      throw err;
    } finally {
      span.end();
    }
  });
}

/** Attributes on the current span (e.g. token usage from inside an LLM step). */
export function annotate(attributes: Attributes): void {
  trace.getActiveSpan()?.setAttributes(attributes);
}
