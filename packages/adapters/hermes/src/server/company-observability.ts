/**
 * Company OpenTelemetry export for the Hermes adapter.
 *
 * Hermes CLI has no OpenTelemetry of its own, so the adapter exports one span
 * per board run straight to the company OTLP traces endpoint. Opt-in only:
 * `PAPERCLIP_OBSERVABILITY_HERMES=1`, set by
 * `buildProviderObservabilityLaunch({ kind: "hermes" })` from the company's
 * saved observability settings. Endpoint, headers and capture flags ride on the
 * standard `OTEL_EXPORTER_OTLP_TRACES_*` / `OTEL_LOG_*` variables, exactly as
 * the OpenCode exporter consumes them.
 *
 * Shape is deliberately small: one bounded POST at run end, no retries, no
 * durable queue, no worker. A failed export logs one diagnostic line and never
 * changes the run's result. Content only leaves the machine when the company
 * capture flags allow it, and is truncated plus scrubbed of obvious creds.
 */

import type { ProviderObservabilityLaunch } from "@paperclipai/adapter-utils/agent-observability";

type Attributes = Record<string, string | number | boolean>;

const MAX_CONTENT_BYTES = 8192;
const MAX_BODY_BYTES = 1_048_576;
const EXPORT_TIMEOUT_MS = 3000;

export type HermesRunSpan = {
  runId: string;
  agentId: string;
  companyId?: string;
  issueId?: string | null;
  model: string;
  provider: string;
  prompt?: string;
  sessionId?: string | null;
};

export type HermesRunOutcome = {
  exitCode: number | null;
  timedOut: boolean;
  errorCode?: string | null;
  response?: string | null;
};

export type HermesRunObservability = {
  /** Ends the run span and exports it. Never throws. */
  finish(outcome: HermesRunOutcome): Promise<void>;
};

const attributes = (values: Attributes) =>
  Object.entries(values).map(([key, value]) => ({
    key,
    value: typeof value === "string" ? { stringValue: value }
      : typeof value === "boolean" ? { boolValue: value } : { doubleValue: value },
  }));

function pairs(value: string | undefined): Record<string, string> {
  return Object.fromEntries(
    (value ?? "").split(",").filter(Boolean).map((entry) => {
      const index = entry.indexOf("=");
      if (index < 1) throw new Error("invalid_configuration");
      return [entry.slice(0, index), decodeURIComponent(entry.slice(index + 1))];
    }),
  );
}

/** Credential-shaped text never leaves the machine, even when capture is on. */
function scrub(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [REDACTED]")
    .replace(/\b(sk|pk|ghp|gho|ghs|xoxb|xoxp)-[A-Za-z0-9_-]{12,}/g, "[REDACTED]")
    .replace(/\b[A-Fa-f0-9]{40,}\b/g, "[REDACTED]");
}

function truncate(text: string, limit = MAX_CONTENT_BYTES): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return { text, truncated: false };
  let end = limit;
  // Never split a UTF-8 sequence in half.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

export function createHermesCompanyObservability(input: {
  launch: ProviderObservabilityLaunch | undefined;
  span: HermesRunSpan;
  fetch?: typeof globalThis.fetch;
  onDiagnostic?: (message: string) => void;
  now?: () => number;
}): HermesRunObservability | undefined {
  const launch = input.launch;
  if (!launch || launch.kind !== "hermes" || launch.environment.PAPERCLIP_OBSERVABILITY_HERMES !== "1") return undefined;
  const env = launch.environment;
  const diagnostic = (reason: string) => input.onDiagnostic?.(`Company observability export unavailable (${reason}).`);

  let endpoint: string;
  let headers: Record<string, string>;
  let resource: Attributes;
  try {
    const url = new URL(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? "");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
    endpoint = url.href;
    headers = pairs(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS);
    const supplied = pairs(env.OTEL_RESOURCE_ATTRIBUTES);
    resource = {
      "service.name": "paperclip-hermes",
      ...Object.fromEntries(
        ["paperclip.company.id", "paperclip.agent.id", "paperclip.observability.revision"]
          .filter((key) => supplied[key]).map((key) => [key, supplied[key]!]),
      ),
    };
  } catch {
    diagnostic("configuration_invalid");
    return undefined;
  }

  const now = input.now ?? Date.now;
  const start = now();
  const capture = (key: string) => env[key] === "1";
  let finished = false;

  return {
    async finish(outcome: HermesRunOutcome) {
      if (finished) return;
      finished = true;
      try {
        const end = Math.max(start, now());
        const failed = outcome.timedOut || outcome.exitCode !== 0;
        const spanAttributes: Attributes = {
          "paperclip.run.id": input.span.runId,
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.system": "hermes",
          "gen_ai.request.model": input.span.model,
          "paperclip.issue.id": input.span.issueId ?? "",
          "hermes.provider": input.span.provider,
          "hermes.duration_ms": end - start,
          "hermes.timed_out": outcome.timedOut,
        };
        if (input.span.sessionId) spanAttributes["hermes.session.id"] = input.span.sessionId;
        if (typeof outcome.exitCode === "number") spanAttributes["hermes.exit_code"] = outcome.exitCode;
        if (outcome.errorCode) spanAttributes["hermes.error_code"] = outcome.errorCode;

        let truncated = false;
        if (capture("OTEL_LOG_USER_PROMPTS") && input.span.prompt) {
          const content = truncate(scrub(input.span.prompt));
          truncated ||= content.truncated;
          spanAttributes["braintrust.input"] = content.text;
        }
        if (capture("OTEL_LOG_ASSISTANT_RESPONSES") && outcome.response) {
          const content = truncate(scrub(outcome.response));
          truncated ||= content.truncated;
          spanAttributes["braintrust.output"] = content.text;
        }
        if (truncated) spanAttributes["paperclip.observability.truncated"] = true;

        const body = JSON.stringify({
          resourceSpans: [{
            resource: { attributes: attributes(resource) },
            scopeSpans: [{
              scope: { name: "paperclip.hermes", version: "1" },
              spans: [{
                traceId: input.span.runId.replaceAll("-", "").padEnd(32, "0").slice(0, 32),
                spanId: input.span.runId.replaceAll("-", "").slice(0, 16).padEnd(16, "0"),
                name: "paperclip.hermes.run",
                kind: 1,
                startTimeUnixNano: String(BigInt(Math.trunc(start)) * 1_000_000n),
                endTimeUnixNano: String(BigInt(Math.trunc(end)) * 1_000_000n),
                status: { code: failed ? 2 : 1, ...(outcome.errorCode ? { message: outcome.errorCode } : {}) },
                attributes: attributes(spanAttributes),
              }],
            }],
          }],
        });
        if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
          diagnostic("export_too_large");
          return;
        }

        const response = await (input.fetch ?? globalThis.fetch)(endpoint, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
          headers: { ...headers, "content-type": "application/json", accept: "application/json" },
          body,
        });
        if (!response.ok) throw new Error("receiver_rejected");
        const reader = response.body?.getReader();
        try {
          const chunks: Uint8Array[] = [];
          let size = 0;
          while (reader) {
            const next = await reader.read();
            if (next.done) break;
            size += next.value.length;
            if (size > 65536) throw new Error("invalid_response");
            chunks.push(next.value);
          }
          if (size) {
            const decoded: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw new Error("invalid_response");
            const partial = (decoded as Record<string, unknown>).partialSuccess;
            const rejected = partial && typeof partial === "object" ? (partial as Record<string, unknown>).rejectedSpans ?? 0 : 0;
            if (!/^\d+$/.test(String(rejected)) || Number(rejected) !== 0) throw new Error("partial_rejection");
          }
        } finally {
          await reader?.cancel().catch(() => {});
        }
      } catch {
        diagnostic("export_failed");
      }
    },
  };
}
