/**
 * The model call shared by every AI feature: one OpenRouter request body shape,
 * one retry, a timeout per attempt, and output parsing. Features supply the
 * prompts, the JSON schema and a validator.
 */

/** Amazon's Ergo 1.0, served through OpenRouter. */
export const MODEL = "amazon/ergo-1.0";
/** One retry after a timeout, API error or invalid structured output. */
export const MODEL_ATTEMPTS = 2;
const DEFAULT_OPENROUTER_URL = "https://openrouter.ai/api/v1";
const SITE_URL = "https://mitchells-snow-report.huang.mx";

export interface ModelRunOptions {
  timeoutMs?: number;
}

/** Minimal model surface. Production uses OpenRouter; tests may inject one. */
export interface ModelClient {
  run(model: string, input: Record<string, unknown>, options?: ModelRunOptions): Promise<unknown>;
}

/** Runtime configuration for model access. The API key is a Worker secret. */
export interface ModelEnv {
  /** Test/tooling seam; production leaves this unset and uses OPENROUTER_API_KEY. */
  MODEL_CLIENT?: ModelClient;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_BASE_URL?: string;
}

export interface ChatRequest {
  system: string;
  user: string;
  /** Name and strict JSON schema of the structured output. */
  schemaName: string;
  schema: Record<string, unknown>;
  /** Output budget, reasoning included. */
  maxTokens: number;
  /**
   * Reasoning shares `maxTokens` with the answer, so a large prompt can need a
   * lower level to leave room for the JSON.
   */
  reasoningEffort?: "low" | "medium" | "high";
}

/**
 * OpenRouter Chat Completions body. Ergo reasons mandatorily, so reasoning is
 * explicit. Requiring advertised parameters keeps strict JSON requests away
 * from providers that cannot honor them. Temperature is intentionally omitted:
 * the Amazon Bedrock endpoints do not advertise it.
 */
export function chatInput(model: string, req: ChatRequest): Record<string, unknown> {
  return {
    model,
    messages: [
      { role: "system", content: req.system },
      { role: "user", content: req.user },
    ],
    response_format: { type: "json_schema", json_schema: { name: req.schemaName, strict: true, schema: req.schema } },
    max_tokens: req.maxTokens,
    reasoning: { effort: req.reasoningEffort ?? "high" },
    provider: { require_parameters: true },
  };
}

function errorDetail(body: unknown): string {
  if (body && typeof body === "object") {
    const error = (body as { error?: unknown }).error;
    if (typeof error === "string") return error.slice(0, 300);
    if (error && typeof error === "object") {
      const message = (error as { message?: unknown }).message;
      const metadata = (error as { metadata?: unknown }).metadata;
      return [
        typeof message === "string" ? message : undefined,
        metadata === undefined ? undefined : JSON.stringify(metadata),
      ].filter(Boolean).join(" ").slice(0, 300);
    }
  }
  return typeof body === "string" && body.trim() ? body.trim().slice(0, 300) : "no error detail";
}

/** A direct OpenRouter client. No Cloudflare AI binding or AI Gateway is involved. */
export function createOpenRouterClient(
  apiKey: string,
  opts: { baseUrl?: string; fetchImpl?: typeof fetch; referer?: string; title?: string } = {},
): ModelClient {
  const base = (opts.baseUrl ?? DEFAULT_OPENROUTER_URL).replace(/\/$/, "");
  const fetchImpl = opts.fetchImpl ?? fetch;
  return {
    async run(model, input, runOpts) {
      const response = await fetchImpl(`${base}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": opts.referer ?? SITE_URL,
          "X-OpenRouter-Title": opts.title ?? "Mitchell's Snow Report",
        },
        body: JSON.stringify({ ...input, model }),
        signal: runOpts?.timeoutMs ? AbortSignal.timeout(runOpts.timeoutMs) : undefined,
      });
      const text = await response.text();
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // The HTTP error or responseJson below reports the useful part.
      }
      if (!response.ok) throw new Error(`OpenRouter HTTP ${response.status}: ${errorDetail(body)}`);
      return body;
    },
  };
}

export function hasModel(env: ModelEnv): boolean {
  return Boolean(env.MODEL_CLIENT || env.OPENROUTER_API_KEY);
}

/** Use an injected test/tool client when present, otherwise the Worker's OpenRouter secret. */
export function resolveModel(env: ModelEnv, fetchImpl?: typeof fetch): ModelClient | undefined {
  if (env.MODEL_CLIENT) return env.MODEL_CLIENT;
  if (!env.OPENROUTER_API_KEY) return undefined;
  return createOpenRouterClient(env.OPENROUTER_API_KEY, { baseUrl: env.OPENROUTER_BASE_URL, fetchImpl });
}

interface ChatResult {
  choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown } }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; completion_tokens_details?: { reasoning_tokens?: unknown } };
  response?: unknown;
}

/**
 * Why a result has no answer, from what the response reports: the stop reason,
 * token usage and the size of any reasoning text. A "length" stop with reasoning
 * near the budget means reasoning used up `max_tokens` before the answer began.
 */
function emptyResultDetail(r: ChatResult | undefined): string {
  const choice = r?.choices?.[0];
  const usage = r?.usage;
  const reasoning = choice?.message?.reasoning_content ?? choice?.message?.reasoning;
  const parts = [
    typeof choice?.finish_reason === "string" && `finish_reason ${choice.finish_reason}`,
    typeof usage?.prompt_tokens === "number" && `prompt ${usage.prompt_tokens} tokens`,
    typeof usage?.completion_tokens === "number" && `completion ${usage.completion_tokens} tokens`,
    typeof usage?.completion_tokens_details?.reasoning_tokens === "number" &&
      `reasoning ${usage.completion_tokens_details.reasoning_tokens} tokens`,
    typeof reasoning === "string" && reasoning && `reasoning text ${reasoning.length} chars`,
  ].filter(Boolean);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/** Extract the JSON object from an OpenRouter chat-completions result. */
export function responseJson(res: unknown): unknown {
  const r = res as ChatResult | undefined;
  const content = r?.choices?.[0]?.message?.content ?? r?.response;
  if (content && typeof content === "object") return content;
  if (typeof content !== "string" || !content.trim()) throw new Error(`Model returned no content${emptyResultDetail(r)}`);
  const text = content.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("Model output is not JSON");
  return JSON.parse(text.slice(start, end + 1));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Model timed out after ${ms / 1000} s`)), ms);
    p.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });
}

export interface ModelResult<T> {
  value: T;
  model: string;
  /** Set when the retry answered: why the first request didn't. */
  retryReason?: string;
}

/**
 * Ask Ergo, then retry the same model once. A timeout, an upstream error,
 * unparseable JSON or a `validate` throw all count as a failure. Throws with
 * both errors when neither attempt gives a valid answer.
 */
export async function askModel<T>(opts: {
  ai: ModelClient;
  /** Request body for one model. */
  input: (model: string) => Record<string, unknown>;
  validate: (raw: unknown) => T;
  timeoutMs: number;
  /** Prefix for warnings in the Worker log. */
  label: string;
}): Promise<ModelResult<T>> {
  const errors: string[] = [];
  for (let attempt = 0; attempt < MODEL_ATTEMPTS; attempt++) {
    try {
      const res = await withTimeout(opts.ai.run(MODEL, opts.input(MODEL), { timeoutMs: opts.timeoutMs }), opts.timeoutMs);
      const value = opts.validate(responseJson(res));
      return errors.length ? { value, model: MODEL, retryReason: errors.join(" | ").slice(0, 500) } : { value, model: MODEL };
    } catch (e) {
      const message = `${MODEL}: ${e instanceof Error ? e.message : String(e)}`;
      console.warn(`${opts.label}: ${message}`);
      errors.push(message);
    }
  }
  throw new Error(errors.join(" | "));
}
