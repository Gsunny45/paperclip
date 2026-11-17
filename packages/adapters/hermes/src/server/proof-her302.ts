import { createHermesCompanyObservability } from "./company-observability.js";
const runId = globalThis.crypto.randomUUID();
const obs = createHermesCompanyObservability({
  launch: { kind: "hermes", compatibilityKey: "proof",
    environment: { PAPERCLIP_OBSERVABILITY_HERMES: "1",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:4318/v1/traces",
      OTEL_RESOURCE_ATTRIBUTES: "paperclip.company.id=37adebec-bc2b-4ba9-b426-94051c69fae5,paperclip.agent.id=her302-proof-agent",
      OTEL_LOG_USER_PROMPTS: "1", OTEL_LOG_ASSISTANT_RESPONSES: "1" } },
  span: { runId, agentId: "her302-proof-agent", companyId: "37adebec-bc2b-4ba9-b426-94051c69fae5",
    issueId: "1f6ac1b9-c8fb-40f3-bf9c-3b3b45487b0a", model: "proof-model", provider: "hermes",
    prompt: "HER-302 trace hook proof", sessionId: "proof-session" },
  onDiagnostic: (m) => console.log("DIAG:", m),
});
if (!obs) { console.log("NO_EXPORTER (launch not enabled)"); process.exit(2); }
await obs.finish({ exitCode: 0, timedOut: false, errorCode: null, response: "proof response ok" });
console.log("EXPORT_DONE", runId);
