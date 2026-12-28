import { appendFileSync, writeFileSync } from "fs";
import { join } from "node:path";
import { parseRepoArg, cloneRepo } from "./tools.ts";
import { runAudit } from "./coordinator.ts";
import { generateReport } from "./report.ts";
import { computeStats, formatStats } from "./stats.ts";
import { createOrUpdateIssues } from "./issues.ts";
import { attemptFix } from "./fix.ts";
import { OpperClient } from "./opper.ts";

const inActions = process.env.GITHUB_ACTIONS === "true";

/** Prints a GitHub Actions annotation in CI and a plain line elsewhere. */
function annotate(level: "error" | "notice", message: string): void {
  if (inActions) {
    const escaped = message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    (level === "error" ? console.error : console.log)(`::${level}::${escaped}`);
  } else {
    (level === "error" ? console.error : console.log)(`${level === "error" ? "Error" : "Notice"}: ${message}`);
  }
}

/** Returns the process exit code: 0 for a finished audit, 1 when any model call failed. */
async function main(): Promise<number> {
  const repoArg = process.env.VALIDATED_REPO ?? process.argv[2];

  if (!repoArg || !repoArg.includes("/")) {
    console.error("Usage: tsx src/main.ts owner/repo");
    console.error("Example: tsx src/main.ts opper-ai/opperai-agent-sdk");
    console.error("\nRequired env vars: OPPER_API_KEY, GITHUB_TOKEN (for gh CLI)");
    return 1;
  }

  const client = new OpperClient({ apiKey: process.env.OPPER_API_KEY ?? "" });
  const [owner, repo] = parseRepoArg(repoArg);
  const { findings: allFindings, failures } = await runAudit(owner, repo, client);

  const repoName = `${owner}/${repo}`;
  const stats = computeStats(repoName, allFindings, failures);
  const report = generateReport(repoName, allFindings, stats, failures);

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filename = `soc2-report-${timestamp}.md`;
  const outputDir = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const filepath = join(outputDir, filename);
  writeFileSync(filepath, report);
  console.log(`\nReport saved to ${filepath}`);
  console.log(report);

  const statsSummary = formatStats(stats);
  console.log(statsSummary);

  // Write to GitHub Actions step summary if running in CI
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + "\n" + statsSummary + "\n");
  }

  // Write GitHub Actions outputs if running in CI. The report path is always set, so an
  // incomplete report is still uploaded; the counts are only set for a finished audit.
  if (process.env.GITHUB_OUTPUT) {
    const outputLines = [`report-path=${filepath}`];
    if (failures.length === 0) {
      outputLines.push(
        `total-findings=${stats.totalFindings}`,
        `critical=${stats.severityCounts.critical}`,
        `high=${stats.severityCounts.high}`,
        `medium=${stats.severityCounts.medium}`,
        `low=${stats.severityCounts.low}`,
        `risk-level=${stats.riskLevel}`,
        `categories-checked=${stats.categoriesChecked}`,
      );
    }
    appendFileSync(process.env.GITHUB_OUTPUT, outputLines.join("\n") + "\n");
  }

  if (failures.length > 0) {
    for (const f of failures) annotate("error", `${f.criteria} audit failed: ${f.error}`);
    annotate(
      "error",
      `SOC2 audit incomplete: ${failures.length} of ${failures.length + allFindings.length} categories could not be checked. ` +
        `The report (${filename}) covers only the categories that finished. No issues or fixes were created.`,
    );
    return 1;
  }

  annotate("notice", `SOC2 report generated: ${filename}`);

  // Auto-issue and auto-fix
  const createIssues = process.env.CREATE_ISSUES === "true";
  const autoFix = process.env.AUTO_FIX === "true";
  let fixAgentErrors = 0;

  if (createIssues || autoFix) {
    const spanId = await client.createSpan("soc2-audit/post-processing");
    const localPath = cloneRepo(owner, repo);

    for (const agentFindings of allFindings) {
      const actionable = agentFindings.findings.filter(
        (f) => f.severity === "critical" || f.severity === "high"
      );
      if (actionable.length === 0) continue;

      const issueMap = await createOrUpdateIssues(owner, repo, actionable, agentFindings.control_reference);

      if (autoFix) {
        for (const finding of actionable) {
          if (!finding.file_path) continue;
          const issueNumber = issueMap.get(finding.title);
          if (!issueNumber) continue;
          const outcome = await attemptFix(owner, repo, localPath, finding, issueNumber, client, spanId);
          if (outcome === "agent-error") fixAgentErrors++;
        }
      }
    }
    await client.endSpan(spanId, fixAgentErrors > 0 ? { error: `${fixAgentErrors} fix attempts failed` } : {});
  }

  if (fixAgentErrors > 0) {
    annotate("error", `The audit finished, but ${fixAgentErrors} auto-fix attempts failed because their model calls failed. See the log above.`);
    return 1;
  }

  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    annotate("error", `SOC2 audit failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);
