import type { Agent } from "./agent.ts";
import type { OpperClient } from "./opper.ts";
import type { AgentFailure, AgentFindings } from "./schemas.ts";
import { cloneRepo } from "./tools.ts";
import {
  createSecurityAgent,
  createAvailabilityAgent,
  createProcessingIntegrityAgent,
  createConfidentialityAgent,
  createPrivacyAgent,
} from "./agents.ts";

export type AgentFactory = (owner: string, repo: string, localPath: string) => Agent<AgentFindings>;

export interface AuditAgent {
  factory: AgentFactory;
  name: string;
}

export interface AuditOutcome {
  /** Results of the categories whose agent finished. */
  findings: AgentFindings[];
  /** Categories whose agent failed. A non-empty list means the audit is incomplete. */
  failures: AgentFailure[];
}

export const AUDIT_AGENTS: AuditAgent[] = [
  { factory: createSecurityAgent, name: "Security" },
  { factory: createAvailabilityAgent, name: "Availability" },
  { factory: createProcessingIntegrityAgent, name: "Processing Integrity" },
  { factory: createConfidentialityAgent, name: "Confidentiality" },
  { factory: createPrivacyAgent, name: "Privacy" },
];

async function runAgent(
  { factory, name }: AuditAgent,
  owner: string,
  repo: string,
  localPath: string,
  client: OpperClient,
  parentSpanId: string | undefined,
): Promise<{ ok: true; findings: AgentFindings } | { ok: false; failure: AgentFailure }> {
  console.log(`  [${owner}/${repo}] Starting ${name} audit...`);
  try {
    const agent = factory(owner, repo, localPath);
    const result = await agent.run(
      `Audit the GitHub repository ${owner}/${repo} for SOC2 ${name} compliance. Use owner="${owner}" and repo="${repo}" when calling tools.`,
      {
        client,
        parentSpanId,
        onToolCall: (tool, input) => {
          console.log(`  [${owner}/${repo}/${name}] ${tool}`, JSON.stringify(input ?? {}).slice(0, 100));
        },
      },
    );
    console.log(`  [${owner}/${repo}] ${name}: ${result.findings.length} findings`);
    return { ok: true, findings: result };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`  [${owner}/${repo}] ${name} agent failed: ${msg}`);
    return { ok: false, failure: { criteria: name, error: msg } };
  }
}

/** Runs the agents in parallel. A failed agent never counts as a category with no findings. */
export async function runAgents(
  agents: AuditAgent[],
  owner: string,
  repo: string,
  localPath: string,
  client: OpperClient,
  parentSpanId?: string,
): Promise<AuditOutcome> {
  const results = await Promise.all(
    agents.map((agent) => runAgent(agent, owner, repo, localPath, client, parentSpanId)),
  );
  const outcome: AuditOutcome = { findings: [], failures: [] };
  for (const r of results) {
    if (r.ok) outcome.findings.push(r.findings);
    else outcome.failures.push(r.failure);
  }
  return outcome;
}

export async function runAudit(owner: string, repo: string, client: OpperClient): Promise<AuditOutcome> {
  const localPath = cloneRepo(owner, repo);
  const spanId = await client.createSpan(`soc2-audit/${owner}/${repo}`);

  console.log(`\nAuditing ${owner}/${repo} (${localPath}): running ${AUDIT_AGENTS.length} agents in parallel...`);
  if (spanId) console.log(`  Opper trace span: ${spanId}`);
  const outcome = await runAgents(AUDIT_AGENTS, owner, repo, localPath, client, spanId);

  const summary = {
    repo: `${owner}/${repo}`,
    findings: outcome.findings.flatMap((r) => r.findings).length,
    failed_categories: outcome.failures.map((f) => f.criteria),
  };
  await client.endSpan(spanId, {
    output: JSON.stringify(summary),
    ...(outcome.failures.length > 0
      ? { error: `${outcome.failures.length} of ${AUDIT_AGENTS.length} categories failed` }
      : {}),
  });

  return outcome;
}
