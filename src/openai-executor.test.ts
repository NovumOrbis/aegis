/**
 * Tests for the v4.7 OpenAI-compatible executor (design: private multi-provider design document §6/§7).
 */

import { describe, it, expect, vi } from "vitest";
import { makeOpenAICompatExecutor } from "./openai-executor.js";

function sseStream(lines: string[]): ReadableStream<Uint8Array> {
  const body = lines.map((l) => `data: ${l}\n\n`).join("") + "data: [DONE]\n\n";
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(body));
      controller.close();
    },
  });
}

function sseResponse(lines: string[], status = 200): Response {
  return new Response(sseStream(lines), { status });
}

describe("makeOpenAICompatExecutor", () => {
  it("happy path: returns accumulated output", async () => {
    const fetchImpl = vi.fn(async () =>
      sseResponse([
        JSON.stringify({ choices: [{ delta: { content: "Hello" } }] }),
        JSON.stringify({ choices: [{ delta: { content: " world" } }] }),
      ])
    ) as unknown as typeof fetch;
    const executor = await makeOpenAICompatExecutor({
      baseUrl: "https://api.example.com",
      apiKey: "sk-test",
      model: "gpt-4o",
      fetchImpl,
    });
    const result = await executor("prompt", [], "gpt-4o");
    expect(typeof result).toBe("object");
    expect((result as { output: string }).output).toBe("Hello world");
  });

  it("collects multiple streamed chunks in order", async () => {
    const fetchImpl = vi.fn(async () =>
      sseResponse([
        JSON.stringify({ choices: [{ delta: { content: "one " } }] }),
        JSON.stringify({ choices: [{ delta: { content: "two " } }] }),
        JSON.stringify({ choices: [{ delta: { content: "three" } }] }),
      ])
    ) as unknown as typeof fetch;
    const executor = await makeOpenAICompatExecutor({
      baseUrl: "https://api.example.com", apiKey: "k", model: "gpt-4o", fetchImpl,
    });
    const result = await executor("p", [], "gpt-4o") as { output: string };
    expect(result.output).toBe("one two three");
  });

  it("parses usage (prompt_tokens / completion_tokens) from the stream", async () => {
    const fetchImpl = vi.fn(async () =>
      sseResponse([
        JSON.stringify({ choices: [{ delta: { content: "hi" } }] }),
        JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 12, completion_tokens: 34 } }),
      ])
    ) as unknown as typeof fetch;
    const executor = await makeOpenAICompatExecutor({
      baseUrl: "https://api.example.com", apiKey: "k", model: "gpt-4o", fetchImpl,
    });
    const result = await executor("p", [], "gpt-4o") as { inputTokens?: number; outputTokens?: number };
    expect(result.inputTokens).toBe(12);
    expect(result.outputTokens).toBe(34);
  });

  it("reports the model that actually ran in ExecutorResult.model", async () => {
    const fetchImpl = vi.fn(async () => sseResponse([JSON.stringify({ choices: [{ delta: { content: "x" } }] })])) as unknown as typeof fetch;
    const executor = await makeOpenAICompatExecutor({
      baseUrl: "https://api.example.com", apiKey: "k", model: "deepseek-chat", fetchImpl,
    });
    const result = await executor("p", [], "deepseek-chat") as { model?: string };
    expect(result.model).toBe("deepseek-chat");
  });

  it("the call's model argument takes precedence over the factory default", async () => {
    let sentBody = "";
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      sentBody = String(init?.body ?? "");
      return sseResponse([JSON.stringify({ choices: [{ delta: { content: "x" } }] })]);
    }) as unknown as typeof fetch;
    const executor = await makeOpenAICompatExecutor({
      baseUrl: "https://api.example.com", apiKey: "k", model: "default-model", fetchImpl,
    });
    await executor("p", [], "override-model");
    expect(JSON.parse(sentBody).model).toBe("override-model");
  });

  it("skips a malformed SSE chunk without throwing", async () => {
    const fetchImpl = vi.fn(async () =>
      sseResponse([
        "{not valid json",
        JSON.stringify({ choices: [{ delta: { content: "ok" } }] }),
      ])
    ) as unknown as typeof fetch;
    const executor = await makeOpenAICompatExecutor({
      baseUrl: "https://api.example.com", apiKey: "k", model: "gpt-4o", fetchImpl,
    });
    const result = await executor("p", [], "gpt-4o") as { output: string };
    expect(result.output).toBe("ok");
  });

  it("retries on 429 with Retry-After honored, then succeeds", async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
      }
      return sseResponse([JSON.stringify({ choices: [{ delta: { content: "recovered" } }] })]);
    }) as unknown as typeof fetch;
    const executor = await makeOpenAICompatExecutor({
      baseUrl: "https://api.example.com", apiKey: "k", model: "gpt-4o", fetchImpl, maxRetries: 3,
    });
    const result = await executor("p", [], "gpt-4o") as { output: string };
    expect(result.output).toBe("recovered");
    expect(calls).toBe(2);
  });

  it("throws provider_rate_limited after exhausting retries on persistent 429", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 429, headers: { "Retry-After": "0" } })) as unknown as typeof fetch;
    const executor = await makeOpenAICompatExecutor({
      baseUrl: "https://api.example.com", apiKey: "k", model: "gpt-4o", fetchImpl, maxRetries: 1,
    });
    await expect(executor("p", [], "gpt-4o")).rejects.toThrow(/provider_rate_limited/);
  });

  it("throws immediately on a non-429 HTTP error without retrying", async () => {
    const fetchImpl = vi.fn(async () => new Response("bad request", { status: 400 })) as unknown as typeof fetch;
    const executor = await makeOpenAICompatExecutor({
      baseUrl: "https://api.example.com", apiKey: "k", model: "gpt-4o", fetchImpl,
    });
    await expect(executor("p", [], "gpt-4o")).rejects.toThrow(/HTTP 400/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("times out and throws a clear timeout error", async () => {
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }) as unknown as typeof fetch;
    const executor = await makeOpenAICompatExecutor({
      baseUrl: "https://api.example.com", apiKey: "k", model: "gpt-4o", fetchImpl, timeoutMs: 10,
    });
    await expect(executor("p", [], "gpt-4o")).rejects.toThrow(/timed out/);
  });

  it("throws when the response has no body", async () => {
    const fetchImpl = vi.fn(async () => {
      const res = new Response(null, { status: 200 });
      Object.defineProperty(res, "body", { value: null });
      return res;
    }) as unknown as typeof fetch;
    const executor = await makeOpenAICompatExecutor({
      baseUrl: "https://api.example.com", apiKey: "k", model: "gpt-4o", fetchImpl,
    });
    await expect(executor("p", [], "gpt-4o")).rejects.toThrow(/no response body/);
  });

  it("omits the Authorization header when apiKey is empty (keyless provider)", async () => {
    let sentHeaders: Headers | undefined;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      sentHeaders = new Headers(init?.headers);
      return sseResponse([JSON.stringify({ choices: [{ delta: { content: "x" } }] })]);
    }) as unknown as typeof fetch;
    const executor = await makeOpenAICompatExecutor({
      baseUrl: "http://localhost:11434", apiKey: "", model: "llama3", fetchImpl,
    });
    await executor("p", [], "llama3");
    expect(sentHeaders?.has("authorization")).toBe(false);
  });
});
