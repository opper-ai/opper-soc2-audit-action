import { spawnSync } from "node:child_process";
import type { OpperClient } from "./opper.ts";
import type { Finding } from "./schemas.ts";
import { slugify } from "./issues.ts";
import { createFixAgent } from "./fix-agent.ts";

export function branchName(issueNumber: number, findingTitle: string): string {
  const slug = (slugify(findingTitle).slice(0, 40).replace(/-+$/, "")) || "finding";
  return `fix/soc2-${issueNumber}-${slug}`;
}

function git(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync("git", args, { encoding: "utf8", timeout: 60_000, cwd });
  return {
    ok: !result.error && result.status === 0,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

function gh(args: string[]): { ok: boolean; stdout: string } {
  const result = spawnSync("gh", args, { encoding: "utf8", timeout: 30_000 });
  return { ok: !result.error && result.status === 0, stdout: (result.stdout ?? "").trim() };
}

function changedFiles(localPath: string, baselineDirty?: Set<string>): string[] {
  const r = git(["diff", "--name-only", "HEAD"], localPath);
  const files = r.stdout ? r.stdout.split("\n").filter(Boolean) : [];
  if (baselineDirty && baselineDirty.size > 0) {
    return files.filter((f) => !baselineDirty.has(f));
  }
  return files;
}

/** "agent-error" means the fix agent's model calls failed; every other outcome is a normal result. */
export type FixOutcome = "pr" | "not-fixable" | "no-change" | "git-error" | "agent-error";

export async function attemptFix(
  owner: string,
  repo: string,
  localPath: string,
  finding: Finding,
  issueNumber: number,
  client: OpperClient,
  parentSpanId?: string,
): Promise<FixOutcome> {
  console.log(`  [fix] Attempting fix for #${issueNumber}: ${finding.title}`);
  const agent = createFixAgent(owner, repo, localPath);

  // Record pre-existing dirty files so we don't attribute them to the agent
  const baselineDirty = new Set(
    git(["diff", "--name-only", "HEAD"], localPath).stdout.split("\n").filter(Boolean)
  );

  const prompt = `Fix this SOC2 finding in the repository ${owner}/${repo}:

Title: ${finding.title}
SOC2 Reference: ${finding.soc2_reference}
Severity: ${finding.severity}
File: ${finding.file_path ?? "unknown"}
Description: ${finding.description}
Recommendation: ${finding.recommendation}`;

  let result: { fixable: boolean; explanation: string };
  try {
    result = await agent.run(prompt, {
      client,
      parentSpanId,
      onToolCall: (tool, input) => {
        console.log(`  [fix/${issueNumber}] ${tool}`, JSON.stringify(input ?? {}).slice(0, 80));
      },
    });
  } catch (e) {
    console.error(`  [fix] Agent error: ${e instanceof Error ? e.message : String(e)}`);
    // Undo any edits the agent made before it failed, so the next fix starts clean.
    for (const file of changedFiles(localPath, baselineDirty)) git(["checkout", "HEAD", "--", file], localPath);
    return "agent-error";
  }

  if (!result.fixable) {
    console.log(`  [fix] Not fixable: ${result.explanation}`);
    return "not-fixable";
  }

  const changed = changedFiles(localPath, baselineDirty);
  if (changed.length === 0) {
    console.log(`  [fix] Agent said fixable but no files were changed`);
    return "no-change";
  }

  const branch = branchName(issueNumber, finding.title);
  const baseBranch = git(["rev-parse", "--abbrev-ref", "HEAD"], localPath).stdout || "main";

  if (!git(["checkout", "-b", branch], localPath).ok) {
    console.error(`  [fix] Failed to create branch ${branch} (may already exist from a previous run)`);
    git(["restore", "--staged", "."], localPath);
    git(["restore", "."], localPath);
    return "git-error";
  }

  git(["add", "-A"], localPath);
  const commitMsg = `fix: SOC2 ${finding.soc2_reference} - ${finding.title}\n\nCloses #${issueNumber}`;
  if (!git(["commit", "-m", commitMsg], localPath).ok) {
    console.error(`  [fix] Failed to commit`);
    git(["checkout", baseBranch], localPath);
    return "git-error";
  }

  const token = process.env.GITHUB_TOKEN ?? "";
  const remote = token
    ? `https://x-access-token:${token}@github.com/${owner}/${repo}`
    : `https://github.com/${owner}/${repo}`;

  if (!git(["push", "--force-with-lease", remote, branch], localPath).ok) {
    console.error(`  [fix] Failed to push branch ${branch}`);
    git(["checkout", baseBranch], localPath);
    return "git-error";
  }

  const prBody = `## Automated SOC2 fix\n\n**Finding:** ${finding.title}\n**SOC2 Reference:** ${finding.soc2_reference}\n\n${result.explanation}\n\nCloses #${issueNumber}\n\n---\n*Automated fix by [opper-soc2-audit-action](https://github.com/opper-ai/opper-soc2-audit-action)*`;
  const pr = gh([
    "pr", "create",
    "--repo", `${owner}/${repo}`,
    "--base", baseBranch,
    "--head", branch,
    "--title", `Fix SOC2 ${finding.soc2_reference}: ${finding.title}`,
    "--body", prBody,
  ]);

  let outcome: FixOutcome = "pr";
  if (pr.ok) {
    console.log(`  [fix] PR created: ${pr.stdout}`);
  } else {
    // gh pr create fails if PR already exists — check
    const existing = gh(["pr", "view", "--repo", `${owner}/${repo}`, "--head", branch, "--json", "url"]);
    if (existing.ok) {
      console.log(`  [fix] PR already exists: ${JSON.parse(existing.stdout).url}`);
    } else {
      console.error(`  [fix] Failed to create PR`);
      outcome = "git-error";
    }
  }

  git(["checkout", baseBranch], localPath);
  return outcome;
}
