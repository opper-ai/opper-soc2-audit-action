import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { Agent, AgentError, SUBMIT_TOOL, defineTool } from "./agent.ts";
import { OpperApiError, OpperClient } from "./opper.ts";
import { runAgents } from "./coordinator.ts";
import { computeStats } from "./stats.ts";
import { generateReport } from "./report.ts";
import { AgentFindingsSchema, type AgentFindings } from "./schemas.ts";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

type Reply = { status: number; body: unknown } | ((req: RecordedRequest) => { status: number; body: unknown });

/** A fetch that answers span calls itself and chat completions from a queue. */
function mockOpper(chatReplies: Reply[]) {
  const requests: RecordedRequest[] = [];
  const chat: RecordedRequest[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const req: RecordedRequest = {
      url,
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
    requests.push(req);
    if (url.endsWith("/v3/spans")) return Response.json({ data: { id: `span_${requests.length}` } });
    if (url.includes("/v3/spans/")) return Response.json({ data: {} });
    // The loop mutates its message array after the call, so keep a snapshot.
    chat.push({ ...req, body: structuredClone(req.body) });
    const next = chatReplies.shift();
    if (!next) throw new Error("unexpected chat completion request");
    const { status, body } = typeof next === "function" ? next(req) : next;
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const client = new OpperClient({ apiKey: "test-key", fetch: fetchImpl, retryDelayMs: 1 });
  return { client, requests, chat };
}

function toolCallReply(calls: { name: string; args: unknown }[]) {
  return {
    status: 200,
    body: {
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: "",
            tool_calls: calls.map((c, i) => ({
              id: `call_${i}_${c.name}`,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          },
        },
      ],
    },
  };
}

function textReply(text: string) {
  return {
    status: 200,
    body: { choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }] },
  };
}

const cleanFindings: AgentFindings = {
  criteria: "Security",
  control_reference: "CC6/CC7",
  summary: "Nothing to report.",
  findings: [],
};

function makeAgent(maxIterations = 5) {
  const calls: string[] = [];
  const echo = defineTool({
    name: "echo",
    description: "Echo a value",
    schema: z.object({ value: z.string() }),
    execute: ({ value }) => {
      calls.push(value);
      return `echo: ${value}`;
    },
  });
  const agent = new Agent<AgentFindings>({
    name: "TestAgent",
    instructions: "Audit things.",
    tools: [echo],
    outputSchema: AgentFindingsSchema,
    model: "vertexai/claude-sonnet-5-5-eu",
    maxIterations,
  });
  return { agent, calls };
}

describe("Agent", () => {
  it("runs tools, then returns the submitted result", async () => {
    const { client, chat } = mockOpper([
      toolCallReply([{ name: "echo", args: { value: "hello" } }]),
      toolCallReply([{ name: SUBMIT_TOOL, args: cleanFindings }]),
    ]);
    const { agent, calls } = makeAgent();
    const seen: string[] = [];

    const result = await agent.run("Audit the repo", { client, onToolCall: (name) => seen.push(name) });

    assert.deepEqual(result, cleanFindings);
    assert.deepEqual(calls, ["hello"]);
    assert.deepEqual(seen, ["echo"]);
    assert.equal(chat.length, 2);

    const first = chat[0];
    assert.equal(first.url, "https://api.opper.ai/v3/compat/chat/completions");
    assert.equal(first.headers.Authorization, "Bearer test-key");
    assert.equal(first.headers["X-Opper-Name"], "TestAgent");
    assert.ok(first.headers["X-Opper-Parent-Span-Id"], "calls are grouped under the agent span");
    assert.equal(first.body.model, "vertexai/claude-sonnet-5-5-eu");
    // Current Claude models refuse these three.
    assert.equal(first.body.temperature, undefined);
    assert.equal(first.body.tool_choice, undefined);
    assert.notEqual(first.body.messages.at(-1).role, "assistant");
    assert.deepEqual(
      first.body.tools.map((t: any) => t.function.name),
      ["echo", SUBMIT_TOOL],
    );

    const second = chat[1].body.messages;
    assert.equal(second.at(-1).role, "tool");
    assert.equal(second.at(-1).content, "echo: hello");
  });

  it("asks for submit_result when the model answers in plain text", async () => {
    const { client, chat } = mockOpper([
      textReply("Here are my findings: none."),
      toolCallReply([{ name: SUBMIT_TOOL, args: cleanFindings }]),
    ]);
    const { agent } = makeAgent();

    const result = await agent.run("Audit the repo", { client });

    assert.deepEqual(result, cleanFindings);
    const last = chat[1].body.messages.at(-1);
    assert.equal(last.role, "user");
    assert.match(last.content, /submit_result/);
  });

  it("sends a rejected result back to the model to correct", async () => {
    const { client, chat } = mockOpper([
      toolCallReply([{ name: SUBMIT_TOOL, args: { criteria: "Security" } }]),
      toolCallReply([{ name: SUBMIT_TOOL, args: cleanFindings }]),
    ]);
    const { agent } = makeAgent();

    const result = await agent.run("Audit the repo", { client });

    assert.deepEqual(result, cleanFindings);
    const toolMessage = chat[1].body.messages.at(-1);
    assert.equal(toolMessage.role, "tool");
    assert.match(toolMessage.content, /^ERROR: the result was not accepted/);
  });

  it("throws when the API refuses the call, without retrying a 4xx", async () => {
    const { client, chat } = mockOpper([
      { status: 401, body: { error: "invalid bearer token. The key was not recognised" } },
    ]);
    const { agent } = makeAgent();

    await assert.rejects(agent.run("Audit the repo", { client }), (e: unknown) => {
      assert.ok(e instanceof OpperApiError);
      assert.equal(e.status, 401);
      assert.match(e.message, /invalid bearer token/);
      return true;
    });
    assert.equal(chat.length, 1);
  });

  it("retries rate limits and server errors", async () => {
    const { client, chat } = mockOpper([
      { status: 503, body: { error: "unavailable" } },
      { status: 429, body: { error: "slow down" } },
      toolCallReply([{ name: SUBMIT_TOOL, args: cleanFindings }]),
    ]);
    const { agent } = makeAgent();

    const result = await agent.run("Audit the repo", { client });

    assert.deepEqual(result, cleanFindings);
    assert.equal(chat.length, 3);
  });

  it("throws when the model never submits a result", async () => {
    const { client, chat } = mockOpper([
      toolCallReply([{ name: "echo", args: { value: "a" } }]),
      toolCallReply([{ name: "echo", args: { value: "b" } }]),
      toolCallReply([{ name: "echo", args: { value: "c" } }]),
    ]);
    const { agent } = makeAgent(3);

    await assert.rejects(agent.run("Audit the repo", { client }), AgentError);
    // The model is told before its budget runs out.
    assert.match(chat[2].body.messages.at(-1).content, /1 model call\(s\) left/);
  });
});

describe("audit failures", () => {
  it("reports a failed agent as a failure, never as a category with no findings", async () => {
    const { client } = mockOpper([
      (req) =>
        req.headers["X-Opper-Name"] === "TestAgent"
          ? toolCallReply([{ name: SUBMIT_TOOL, args: cleanFindings }])
          : { status: 404, body: { error: "The Call API was retired on 2026-11-01." } },
      (req) =>
        req.headers["X-Opper-Name"] === "TestAgent"
          ? toolCallReply([{ name: SUBMIT_TOOL, args: cleanFindings }])
          : { status: 404, body: { error: "The Call API was retired on 2026-11-01." } },
    ]);
    const failing = new Agent<AgentFindings>({
      name: "FailingAgent",
      instructions: "Audit things.",
      tools: [],
      outputSchema: AgentFindingsSchema,
      model: "vertexai/claude-sonnet-5-5-eu",
      maxIterations: 3,
    });
    const { agent: working } = makeAgent();

    const outcome = await runAgents(
      [
        { name: "Security", factory: () => working },
        { name: "Privacy", factory: () => failing },
      ],
      "owner",
      "repo",
      "/nonexistent",
      client,
    );

    assert.equal(outcome.findings.length, 1);
    assert.deepEqual(outcome.failures.map((f) => f.criteria), ["Privacy"]);
    assert.match(outcome.failures[0].error, /404/);

    const stats = computeStats("owner/repo", outcome.findings, outcome.failures);
    assert.equal(stats.riskLevel, "Unknown");
    assert.equal(stats.categoriesChecked, 1);
    assert.equal(stats.categoriesFailed, 1);

    const report = generateReport("owner/repo", outcome.findings, stats, outcome.failures);
    assert.match(report, /Audit incomplete/);
    assert.match(report, /\*\*Privacy\*\*: NOT CHECKED/);
  });

  it("keeps a clean audit clean", () => {
    const stats = computeStats("owner/repo", [cleanFindings]);
    assert.equal(stats.riskLevel, "Low");
    assert.equal(stats.categoriesFailed, 0);
    assert.doesNotMatch(generateReport("owner/repo", [cleanFindings], stats), /incomplete/i);
  });
});
