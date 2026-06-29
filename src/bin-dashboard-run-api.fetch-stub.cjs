/**
 * Test-only `--require` preload for the dashboard run-API integration tests.
 * spec-agent.ts's `defaultRunner` always fetches the real
 * `https://api.anthropic.com/v1/messages` (no baseUrl seam) when no `runner`
 * option is injected — which is exactly the path the dashboard's
 * `resolveGate` call takes. This stub intercepts just that URL and returns
 * the canned model text from `AEGIS_TEST_SPEC_STUB` (a JSON string), so spec
 * Q&A round-trips can be exercised without real network access or an API key.
 */
const originalFetch = global.fetch;

global.fetch = async function stubbedFetch(url, init) {
  const urlStr = typeof url === "string" ? url : (url && url.url) || String(url);
  if (urlStr.includes("api.anthropic.com/v1/messages")) {
    const text = process.env.AEGIS_TEST_SPEC_STUB;
    if (!text) {
      return new Response("stub: AEGIS_TEST_SPEC_STUB not set", { status: 502 });
    }
    return new Response(JSON.stringify({ content: [{ type: "text", text }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  return originalFetch(url, init);
};
