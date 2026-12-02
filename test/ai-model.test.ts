import { describe, expect, it, vi } from "vitest";
import {
  askModel,
  chatInput,
  createOpenRouterClient,
  MODEL,
  responseJson,
  type ChatRequest,
} from "@/lib/ai/model";

const req: ChatRequest = {
  system: "s",
  user: "u",
  schemaName: "x",
  schema: { type: "object" },
  maxTokens: 8000,
};

describe("chatInput", () => {
  it("builds an OpenRouter request with strict output and explicit reasoning", () => {
    const input = chatInput(MODEL, req);
    expect(input).toMatchObject({
      model: "deepseek/deepseek-v4.1-flash-1017",
      messages: [
        { role: "system", content: "s" },
        { role: "user", content: "u" },
      ],
      response_format: {
        type: "json_schema",
        json_schema: { name: "x", strict: true, schema: { type: "object" } },
      },
      max_tokens: 8000,
      reasoning: { effort: "high" },
      provider: { require_parameters: true },
    });
    expect(input).not.toHaveProperty("temperature");
    expect(chatInput(MODEL, { ...req, reasoningEffort: "medium" }).reasoning).toEqual({ effort: "medium" });
  });
});

describe("OpenRouter client", () => {
  it("posts the model request and returns the chat completion", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ choices: [{ message: { content: '{"ok":true}' } }] }));
    const ai = createOpenRouterClient("secret-key", { fetchImpl: fetchImpl as typeof fetch });
    await expect(ai.run(MODEL, chatInput(MODEL, req), { timeoutMs: 1000 })).resolves.toMatchObject({
      choices: [{ message: { content: '{"ok":true}' } }],
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer secret-key",
      "Content-Type": "application/json",
      "HTTP-Referer": "https://mitchells-snow-report.huang.mx",
      "X-OpenRouter-Title": "Mitchell's Snow Report",
    });
    expect(JSON.parse(String(init.body))).toMatchObject({ model: MODEL, max_tokens: 8000 });
  });

  it("surfaces OpenRouter's error message without exposing the key", async () => {
    const fetchImpl = vi.fn(async () => Response.json(
      { error: { code: 402, message: "Insufficient credits" } },
      { status: 402 },
    ));
    const ai = createOpenRouterClient("secret-key", { fetchImpl: fetchImpl as typeof fetch });
    await expect(ai.run(MODEL, {})).rejects.toThrow("OpenRouter HTTP 402: Insufficient credits");
    await expect(ai.run(MODEL, {})).rejects.not.toThrow("secret-key");
  });
});

describe("responseJson", () => {
  it("reports the stop reason and token usage when the answer is empty", () => {
    const res = {
      choices: [{ finish_reason: "length", message: { content: null, reasoning: "x".repeat(120) } }],
      usage: { prompt_tokens: 21000, completion_tokens: 8000, completion_tokens_details: { reasoning_tokens: 8000 } },
    };
    expect(() => responseJson(res)).toThrow(
      "Model returned no content (finish_reason length, prompt 21000 tokens, completion 8000 tokens, reasoning 8000 tokens, reasoning text 120 chars)",
    );
  });

  it("keeps the plain message when the response reports nothing", () => {
    expect(() => responseJson({ response: "" })).toThrow(/^Model returned no content$/);
  });

  it("still parses a normal answer", () => {
    expect(responseJson({ choices: [{ finish_reason: "stop", message: { content: '{"a":1}' } }] })).toEqual({ a: 1 });
  });
});

describe("askModel", () => {
  it("retries the same model once after invalid output", async () => {
    const calls: string[] = [];
    const result = await askModel({
      ai: {
        async run(model) {
          calls.push(model);
          return { choices: [{ message: { content: JSON.stringify({ attempt: calls.length }) } }] };
        },
      },
      input: (model) => chatInput(model, req),
      validate: (raw) => {
        const value = raw as { attempt: number };
        if (value.attempt < 2) throw new Error("first attempt invalid");
        return value;
      },
      timeoutMs: 1000,
      label: "test",
    });
    expect(calls).toEqual([MODEL, MODEL]);
    expect(result).toEqual({
      value: { attempt: 2 },
      model: MODEL,
      retryReason: expect.stringContaining("first attempt invalid"),
    });
  });
});