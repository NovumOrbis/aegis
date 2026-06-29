import { describe, it, expect, beforeEach, vi } from "vitest";
import { makeClaudeApiExecutor, type ClaudeApiExecutorOptions } from "./claude-api-executor.js";

describe("makeClaudeApiExecutor", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.unstubAllEnvs();
  });

  const createExecutor = (opts: Partial<ClaudeApiExecutorOptions> = {}) =>
    makeClaudeApiExecutor({
      model: "claude-opus-4-8",
      apiKey: "test-key-12345",
      ...opts,
      fetchImpl: mockFetch as any as typeof fetch,
    });

  it("throws when no API key is provided (neither option nor env var)", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    await expect(makeClaudeApiExecutor({ model: "claude-opus-4-8" })).rejects.toThrow(
      "ANTHROPIC_API_KEY not set"
    );
  });

  it("uses apiKey from options when provided", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "Hello" }],
          usage: { input_tokens: 10, output_tokens: 5 },
        })
      )
    );
    const executor = await createExecutor({ apiKey: "custom-key" });
    await executor("test prompt", [], "claude-opus-4-8");
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("/v1/messages"),
      expect.objectContaining({
        headers: expect.objectContaining({
          "x-api-key": "custom-key",
        }),
      })
    );
  });

  it("happy path: returns output + tokens from API response", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "  Generated output  " }],
          usage: { input_tokens: 15, output_tokens: 8 },
        })
      )
    );
    const executor = await createExecutor();
    const result = await executor("test prompt", [], "claude-opus-4-8");
    const resultObj = result as any;
    expect(resultObj).toEqual({
      output: "Generated output",
      inputTokens: 15,
      outputTokens: 8,
      model: "claude-opus-4-8",
    });
  });

  it("trims whitespace from output", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "\n\n  trimmed text  \n\n" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      )
    );
    const executor = await createExecutor();
    const result = await executor("prompt", [], "claude-opus-4-8") as any;
    expect(result.output).toBe("trimmed text");
  });

  it("retries on 429 with exponential backoff then succeeds", async () => {
    const response1 = new Response(JSON.stringify({ error: "rate limited" }), { status: 429 });
    response1.headers.set("retry-after", "1");
    mockFetch
      .mockResolvedValueOnce(response1)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 1, output_tokens: 1 },
          })
        )
      );
    const executor = await createExecutor();
    const start = Date.now();
    const result = await executor("prompt", [], "claude-opus-4-8");
    const elapsed = Date.now() - start;
    expect((result as any).output).toBe("ok");
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(elapsed).toBeGreaterThanOrEqual(1000); // At least 1 second backoff
  });

  it("throws after max retries on 429", async () => {
    const response = new Response(JSON.stringify({ error: "rate limited" }), { status: 429 });
    mockFetch.mockResolvedValue(response);
    const executor = await createExecutor({ maxRetries: 2 });
    await expect(executor("prompt", [], "claude-opus-4-8")).rejects.toThrow(
      /rate limited.*after 2 retries/
    );
    expect(mockFetch).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  it("throws clear error on 401 (invalid API key)", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 })
    );
    const executor = await createExecutor();
    await expect(executor("prompt", [], "claude-opus-4-8")).rejects.toThrow(
      "Invalid ANTHROPIC_API_KEY"
    );
  });

  it("retries on 503 (service unavailable)", async () => {
    const response1 = new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
    mockFetch
      .mockResolvedValueOnce(response1)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 1, output_tokens: 1 },
          })
        )
      );
    const executor = await createExecutor();
    const result = await executor("prompt", [], "claude-opus-4-8");
    expect((result as any).output).toBe("ok");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("retries on 529 (overloaded)", async () => {
    const response1 = new Response(JSON.stringify({ error: "overloaded" }), { status: 529 });
    mockFetch
      .mockResolvedValueOnce(response1)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 1, output_tokens: 1 },
          })
        )
      );
    const executor = await createExecutor();
    const result = await executor("prompt", [], "claude-opus-4-8");
    expect((result as any).output).toBe("ok");
  });

  it("throws on timeout", async () => {
    mockFetch.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          const error = new Error("Network error");
          (error as Error & { name: string }).name = "AbortError";
          reject(error);
        })
    );
    const executor = await createExecutor({ timeoutMs: 100 });
    await expect(executor("prompt", [], "claude-opus-4-8")).rejects.toThrow(/timed out after 100ms/);
  });

  it("throws when response has no text content", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          content: [{ type: "image", data: "..." }], // No text
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      )
    );
    const executor = await createExecutor();
    await expect(executor("prompt", [], "claude-opus-4-8")).rejects.toThrow(
      /no text content/
    );
  });

  it("throws when response.json() fails", async () => {
    mockFetch.mockResolvedValueOnce(new Response("{ invalid json"));
    const executor = await createExecutor();
    await expect(executor("prompt", [], "claude-opus-4-8")).rejects.toThrow(
      /failed to parse JSON/
    );
  });

  it("includes correct headers in request", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      )
    );
    const executor = await createExecutor({ apiKey: "test-api-key" });
    await executor("test prompt", [], "claude-opus-4-8");
    const call = mockFetch.mock.calls[0];
    expect(call?.[1]).toEqual(
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "x-api-key": "test-api-key",
          "anthropic-version": "2023-06-01",
        }),
      })
    );
  });

  it("passes prompt in request body", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      )
    );
    const executor = await createExecutor();
    await executor("test prompt content", [], "claude-opus-4-8");
    const call = mockFetch.mock.calls[0];
    const body = JSON.parse(call?.[1]?.body as string);
    expect(body.messages).toEqual([{ role: "user", content: "test prompt content" }]);
  });

  it("uses model from parameter over options", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      )
    );
    const executor = await createExecutor({ model: "claude-opus-4-8" });
    const result = await executor("prompt", [], "claude-haiku-4-5");
    expect((result as any).model).toBe("claude-haiku-4-5");
    const call = mockFetch.mock.calls[0];
    const body = JSON.parse(call?.[1]?.body as string);
    expect(body.model).toBe("claude-haiku-4-5");
  });

  it("falls back to options model when parameter is empty", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      )
    );
    const executor = await createExecutor({ model: "claude-opus-4-8" });
    const result = await executor("prompt", [], "") as any;
    expect(result.model).toBe("claude-opus-4-8");
  });

  it("uses baseUrl override", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      )
    );
    const executor = await createExecutor({ baseUrl: "https://custom.example.com" });
    await executor("prompt", [], "claude-opus-4-8");
    const call = mockFetch.mock.calls[0];
    expect(call?.[0]).toContain("https://custom.example.com");
  });

  it("handles partial usage (missing output_tokens)", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 10 }, // missing output_tokens
        })
      )
    );
    const executor = await createExecutor();
    const result = await executor("prompt", [], "claude-opus-4-8");
    expect((result as any).inputTokens).toBe(10);
    expect((result as any).outputTokens).toBeUndefined();
  });

  it("handles response with no usage", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "ok" }],
          // no usage field
        })
      )
    );
    const executor = await createExecutor();
    const result = await executor("prompt", [], "claude-opus-4-8");
    expect((result as any).inputTokens).toBeUndefined();
    expect((result as any).outputTokens).toBeUndefined();
  });
});
