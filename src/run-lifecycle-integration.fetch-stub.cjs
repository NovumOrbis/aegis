/**
 * Test-only `--require` preload for Phase 6 (v0.4.1) end-to-end run-lifecycle
 * tests. Unlike `bin-dashboard-run-api.fetch-stub.cjs` (which only stubs the
 * spec agent's call), this stub intercepts *every* `api.anthropic.com/v1/messages`
 * call a real spawned `aegis run` process can make — decompose, the spec
 * agent, and node execution via `claude-api-executor.ts` — and dispatches by
 * inspecting the request body, since all three speak the same endpoint:
 *
 *   - has `system` containing "Spec Refinement Agent" → spec agent call,
 *     answered from `AEGIS_TEST_SPEC_STUB` (JSON string of the model's reply)
 *   - has any other `system` field                    → decompose call,
 *     answered from `AEGIS_TEST_DECOMPOSE_STUB` (JSON string of a DAGPlan)
 *   - no `system` field                                → node execution,
 *     answered with a fixed "stub output" string (every node "succeeds")
 */
const originalFetch = global.fetch;

global.fetch = async function stubbedFetch(url, init) {
  const urlStr = typeof url === "string" ? url : (url && url.url) || String(url);
  if (!urlStr.includes("api.anthropic.com/v1/messages")) {
    return originalFetch(url, init);
  }

  let body = {};
  try {
    body = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
  } catch {
    /* fall through with body = {} */
  }

  let text;
  if (typeof body.system === "string" && body.system.includes("Spec Refinement Agent")) {
    text = process.env.AEGIS_TEST_SPEC_STUB;
  } else if (typeof body.system === "string") {
    text = process.env.AEGIS_TEST_DECOMPOSE_STUB;
  } else {
    text = "stub output";
  }

  if (text === undefined) {
    return new Response("stub: required env stub var not set", { status: 502 });
  }
  return new Response(JSON.stringify({ content: [{ type: "text", text }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};
