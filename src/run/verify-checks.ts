import { deltaEvidence, deltaFailures } from "../analysis/delta.js";
import { compareProject } from "../state/compare.js";
import { resolveCheck } from "./tasks.js";
import { fingerprintDifference, planVerification, runTests, workingTreeFingerprint, type VerifiedProject, type VerifyOptions } from "./verify.js";

export async function verifyChecks(
  state: VerifiedProject,
  options: Pick<VerifyOptions, "base" | "tests"> & { names?: string[]; dryRun?: boolean; signal?: AbortSignal },
) {
  const { model } = state.get();
  const plan = planVerification(state, options);
  const delta = compareProject(state.root, { base: plan.base.commit });
  const commands = (options.names ?? Object.keys(model?.agent?.checks ?? {}))
    .map((name) => ({ name, command: resolveCheck(model, name) }));
  if (options.tests !== undefined || commands.length === 0) {
    commands.push({ name: "tests", command: typeof options.tests === "string" ? options.tests : plan.testCommand ?? "" });
  }
  const checks = [];
  const before = workingTreeFingerprint(state.root, plan.base.commit);
  for (const { name, command } of commands) {
    if (options.dryRun || options.tests === false || !command || options.signal?.aborted) {
      const reason = options.dryRun ? "dry-run" : options.tests === false ? "disabled" : !command ? "no command configured" : "aborted";
      checks.push({ name, command, status: "not-run" as const, reason });
      continue;
    }
    const result = await runTests(state.root, command, options.signal);
    const status = options.signal?.aborted || result.timedOut || result.exitCode === null ? "incomplete" : result.exitCode === 0 ? "passed" : "failed";
    checks.push({ name, status, ...result });
  }
  const modified = fingerprintDifference(before, workingTreeFingerprint(state.root, plan.base.commit));
  const evidence = deltaEvidence(delta);
  const failures = deltaFailures(delta, "breaking");
  const failed = failures.length > 0 || checks.some(({ status }) => status === "failed");
  const incomplete = modified.length > 0 || checks.some(({ status }) => status === "not-run" || status === "incomplete");
  return { base: plan.base, ...evidence, failures, checks, modified,
    verdict: failed ? "failed" as const : incomplete ? "incomplete" as const : "passed" as const };
}

export function renderVerifyChecks(result: Awaited<ReturnType<typeof verifyChecks>>): string {
  const section = (name: string, rows: string[]) =>
    [`${name} (${rows.length})`, ...rows.slice(0, 20).map((row) => `- ${row}`), ...(rows.length > 20 ? ["- More entries available with --json."] : [])].join("\n");
  return [
    `Verification against ${result.base.label}: ${result.verdict}.`,
    section("Confirmed by static analysis", result.confirmed),
    section("References to check", result.toCheck),
    section("Static gate failures", result.failures),
    section("Configured checks", result.checks.map((check) => {
      const detail = "reason" in check ? check.reason : "exitCode" in check ? `exit ${check.exitCode}` : "";
      const output = "output" in check && check.status !== "passed" ? `\n  ${check.output.trim().slice(-800)}` : "";
      return `${check.name}: ${check.status}${detail ? ` (${detail})` : ""}${output}`;
    })),
    ...(result.modified.length ? [section("Files changed while checks ran", result.modified)] : []),
  ].join("\n\n");
}
