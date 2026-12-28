// Minimal client for Opper's OpenAI-compatible API (https://api.opper.ai/v3/compat).
// Chat completions carry the model calls; /v3/spans groups them into one trace per audit.

export const OPPER_API_URL = "https://api.opper.ai";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[]; [extra: string]: unknown }
  | { role: "tool"; tool_call_id: string; content: string };

export interface FunctionToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: FunctionToolDefinition[];
}

export interface ChatCompletionResponse {
  choices: {
    index: number;
    finish_reason: string | null;
    message: Extract<ChatMessage, { role: "assistant" }>;
  }[];
}

export class OpperApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string,
  ) {
    super(`Opper API ${path} answered ${status}: ${summarizeErrorBody(body)}`);
    this.name = "OpperApiError";
  }
}

function summarizeErrorBody(body: string): string {
  try {
    const parsed = JSON.parse(body);
    const err = parsed?.error;
    const msg = typeof err === "string" ? err : err?.message ?? parsed?.message;
    if (typeof msg === "string" && msg) return msg.slice(0, 500);
  } catch {
    // not JSON
  }
  return body.slice(0, 500) || "(empty body)";
}

// Rate limits, server errors and timeouts are worth another try; anything else is not.
const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);

export interface OpperClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  maxRetries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
}

export class OpperClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly timeoutMs: number;
  private tracingOff = false;

  constructor(opts: OpperClientOptions) {
    if (!opts.apiKey) throw new Error("OPPER_API_KEY is not set. Pass your Opper API key in the opper-api-key input.");
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? OPPER_API_URL).replace(/\/+$/, "");
    this.fetchImpl = opts.fetch ?? fetch;
    this.maxRetries = opts.maxRetries ?? 3;
    this.retryDelayMs = opts.retryDelayMs ?? 2_000;
    this.timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  }

  /** POST /v3/compat/chat/completions. Throws OpperApiError on any non-2xx answer. */
  async chatCompletion(
    request: ChatCompletionRequest,
    { name, parentSpanId }: { name?: string; parentSpanId?: string } = {},
  ): Promise<ChatCompletionResponse> {
    const headers: Record<string, string> = {};
    if (name) headers["X-Opper-Name"] = name;
    if (parentSpanId) headers["X-Opper-Parent-Span-Id"] = parentSpanId;
    const res = await this.request("POST", "/v3/compat/chat/completions", request, headers);
    const body = res as ChatCompletionResponse;
    if (!Array.isArray(body?.choices) || body.choices.length === 0 || !body.choices[0].message) {
      throw new Error(`Opper API /v3/compat/chat/completions answered without a message: ${JSON.stringify(res).slice(0, 300)}`);
    }
    return body;
  }

  /**
   * Creates a span to group the calls of one run. Tracing is best effort: on the first failure it warns once,
   * stops trying for the rest of the run and returns undefined. Model calls still run without a parent span.
   */
  async createSpan(name: string, parentId?: string): Promise<string | undefined> {
    if (this.tracingOff) return undefined;
    try {
      const res = (await this.request("POST", "/v3/spans", {
        name,
        start_time: new Date().toISOString(),
        ...(parentId ? { parent_id: parentId } : {}),
      })) as { data?: { id?: string } };
      return res?.data?.id;
    } catch (e) {
      this.tracingOff = true;
      console.warn(`  [opper] Tracing is off for this run, could not create a span: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
  }

  /** Closes a span with its output or error. Best effort, like createSpan. */
  async endSpan(id: string | undefined, { output, error }: { output?: string; error?: string }): Promise<void> {
    if (!id) return;
    try {
      await this.request("PATCH", `/v3/spans/${encodeURIComponent(id)}`, {
        end_time: new Date().toISOString(),
        ...(output !== undefined ? { output } : {}),
        ...(error !== undefined ? { error } : {}),
      });
    } catch (e) {
      console.warn(`  [opper] Could not update trace span: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async request(method: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
            "User-Agent": "opper-soc2-audit-action",
            ...headers,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        if (attempt < this.maxRetries) {
          await sleep(this.backoff(attempt));
          continue;
        }
        throw new Error(`Opper API ${path} could not be reached: ${e instanceof Error ? e.message : String(e)}`);
      }

      if (res.ok) {
        const text = await res.text();
        return text ? JSON.parse(text) : {};
      }

      const text = await res.text().catch(() => "");
      if (RETRYABLE_STATUS.has(res.status) && attempt < this.maxRetries) {
        const retryAfter = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 60_000) : this.backoff(attempt));
        continue;
      }
      throw new OpperApiError(res.status, path, text);
    }
  }

  private backoff(attempt: number): number {
    return this.retryDelayMs * 2 ** attempt;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
