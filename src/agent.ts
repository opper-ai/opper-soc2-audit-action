import { z } from "zod";
import type { ChatMessage, FunctionToolDefinition, OpperClient, ToolCall } from "./opper.ts";

/** A function the model can call. */
export interface Tool<I = any> {
  name: string;
  description: string;
  schema: z.ZodType<I>;
  execute: (input: I) => string | Promise<string>;
}

export function defineTool<I>(def: {
  name: string;
  description: string;
  schema: z.ZodObject & z.ZodType<I>;
  execute: (input: I) => string | Promise<string>;
}): Tool<I> {
  return def;
}

/** The tool an agent calls to hand back its result. */
export const SUBMIT_TOOL = "submit_result";

// Keeps one huge file (a minified bundle, say) from filling the model's context.
const MAX_TOOL_OUTPUT_CHARS = 200_000;

export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentError";
  }
}

export interface AgentOptions<T> {
  name: string;
  instructions: string;
  tools: Tool[];
  outputSchema: z.ZodType<T>;
  model: string;
  /** Most model calls one run may make. */
  maxIterations: number;
}

export interface RunOptions {
  client: OpperClient;
  parentSpanId?: string;
  onToolCall?: (toolName: string, input: unknown) => void;
}

/**
 * A tool-calling loop on Opper's chat completions API.
 *
 * The model works with the tools until it calls submit_result, whose arguments must match outputSchema.
 * The loop never forces a tool choice, never sets temperature and never prefills an answer: current Claude
 * models refuse all three. Any failed model call throws, so a caller can tell a failed run from a clean one.
 */
export class Agent<T> {
  constructor(readonly options: AgentOptions<T>) {}

  get name(): string {
    return this.options.name;
  }

  async run(input: string, { client, parentSpanId, onToolCall }: RunOptions): Promise<T> {
    const spanId = await client.createSpan(this.options.name, parentSpanId);
    try {
      const result = await this.loop(input, client, spanId ?? parentSpanId, onToolCall);
      await client.endSpan(spanId, { output: JSON.stringify(result) });
      return result;
    } catch (e) {
      await client.endSpan(spanId, { error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }

  private async loop(
    input: string,
    client: OpperClient,
    spanId: string | undefined,
    onToolCall: RunOptions["onToolCall"],
  ): Promise<T> {
    const { name, instructions, tools, outputSchema, model, maxIterations } = this.options;
    const byName = new Map(tools.map((t) => [t.name, t]));

    const toolDefs: FunctionToolDefinition[] = [
      ...tools.map((t) => ({
        type: "function" as const,
        function: { name: t.name, description: t.description, parameters: toJsonSchema(t.schema) },
      })),
      {
        type: "function",
        function: {
          name: SUBMIT_TOOL,
          description: "Submit your final result. Call this once, when your work is done; the run ends with it.",
          parameters: toJsonSchema(outputSchema),
        },
      },
    ];

    const messages: ChatMessage[] = [
      {
        role: "system",
        content: `${instructions}\n\nWhen you are done, call the ${SUBMIT_TOOL} tool with your final result. Do not give the final result as plain text.`,
      },
      { role: "user", content: input },
    ];

    for (let call = 1; call <= maxIterations; call++) {
      const response = await client.chatCompletion({ model, messages, tools: toolDefs }, { name, parentSpanId: spanId });
      const message = response.choices[0].message;
      // Sent back as received, so any provider fields on it (reasoning, signatures) survive the next turn.
      messages.push(message);

      const toolCalls: ToolCall[] = message.tool_calls ?? [];
      if (toolCalls.length === 0) {
        messages.push({
          role: "user",
          content: `Call the ${SUBMIT_TOOL} tool now with your final result. Do not answer in plain text.`,
        });
        continue;
      }

      let submitted: { value: T } | undefined;
      for (const toolCall of toolCalls) {
        let content: string;
        if (toolCall.function.name === SUBMIT_TOOL) {
          const checked = validate(outputSchema, toolCall.function.arguments);
          if (checked.ok) {
            submitted = { value: checked.value };
            content = "Result received.";
          } else {
            content = `ERROR: the result was not accepted: ${checked.error}. Call ${SUBMIT_TOOL} again with corrected arguments.`;
          }
        } else {
          content = await runTool(byName.get(toolCall.function.name), toolCall, onToolCall);
        }
        messages.push({ role: "tool", tool_call_id: toolCall.id, content });
      }
      if (submitted) return submitted.value;

      const remaining = maxIterations - call;
      if (remaining > 0 && remaining <= 2) {
        const last = messages[messages.length - 1] as { content: string };
        last.content += `\n\n[You have ${remaining} model call(s) left. Call ${SUBMIT_TOOL} now with what you have confirmed so far.]`;
      }
    }

    throw new AgentError(`${name} did not submit a result within ${maxIterations} model calls`);
  }
}

function validate<T>(schema: z.ZodType<T>, rawArguments: string): { ok: true; value: T } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = rawArguments ? JSON.parse(rawArguments) : {};
  } catch {
    return { ok: false, error: "the arguments are not valid JSON" };
  }
  const result = schema.safeParse(parsed);
  if (!result.success) return { ok: false, error: z.prettifyError(result.error).replace(/\n/g, "; ") };
  return { ok: true, value: result.data };
}

async function runTool(
  tool: Tool | undefined,
  toolCall: ToolCall,
  onToolCall: RunOptions["onToolCall"],
): Promise<string> {
  if (!tool) return `ERROR: unknown tool ${toolCall.function.name}`;
  const checked = validate(tool.schema, toolCall.function.arguments);
  if (!checked.ok) return `ERROR: invalid arguments for ${tool.name}: ${checked.error}`;
  onToolCall?.(tool.name, checked.value);
  try {
    const output = String(await tool.execute(checked.value));
    return output.length > MAX_TOOL_OUTPUT_CHARS
      ? `${output.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n... [output truncated at ${MAX_TOOL_OUTPUT_CHARS} characters]`
      : output;
  } catch (e) {
    return `ERROR: ${e instanceof Error ? e.message : String(e)}`;
  }
}
