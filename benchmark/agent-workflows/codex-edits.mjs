// Run paired edit trials on a clean Cantus checkout and its mixed-language demo.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [results, model, mode] = process.argv.slice(2);
if (!results || !model || (mode && !["--dry-run", "--self-check"].includes(mode))) {
  throw new Error("Usage: node benchmark/agent-workflows/codex-edits.mjs <new-results-dir> <codex-model-id> [--dry-run|--self-check]");
}
const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = path.join(root, "dist/cli.js");
const tsc = createRequire(import.meta.url).resolve("@typescript/typescript6/lib/tsc.js");
const output = path.resolve(results);
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = git(root, "rev-parse", "HEAD");
const save = (name, data) => fs.writeFileSync(path.join(output, name), JSON.stringify(data, null, 2) + "\n");
const timeout = 180_000;
const repeats = 3;
const treatment = "Use Cantus MCP for targeted discovery and impact. Verify the resulting change with the project checks.";
const context = "src/context/index.ts";
const server = "src/mcp/server.ts";
const controller = "Backend/Controllers/ProductsController.cs";
const catalog = "src/catalog/index.ts";
const tasks = [
  {
    id: "cantus-caller-option",
    prompt: "Rename CallerRenderOptions.maxLines to lineLimit. Update the implementation and every production caller. Preserve the limit and the default behavior. Leave unrelated behavior intact.",
    oracle: "The public option, its implementation and the MCP caller use lineLimit. TypeScript typecheck passes.",
  },
  {
    id: "demo-products-route",
    prompt: "Move the existing GET /api/products endpoint to GET /api/items. Update its TypeScript caller and keep the response shape and rendering behavior intact.",
    oracle: "The GET route and fetch use /api/items. The previous route and fetch are gone. The TypeScript client compiles.",
  },
];
const read = (cwd, file) => fs.readFileSync(path.join(cwd, file), "utf8");
const check = (task, cwd) => {
  const api = task.id === "cantus-caller-option";
  const typecheck = spawnSync(process.execPath, api
    ? [tsc, "--noEmit", "-p", "tsconfig.json"]
    : [tsc, "--noEmit", "--target", "es2022", "--module", "nodenext", "src/web/app.ts"],
  { cwd, encoding: "utf8", timeout: 60_000 });
  const a = read(cwd, api ? context : controller);
  const b = read(cwd, api ? server : catalog);
  const contract = api
    ? /lineLimit\?:\s*number/.test(a) && /options\.lineLimit/.test(a) && /lineLimit:\s*Infinity/.test(b) && !/\bmaxLines\b/.test(a + b)
    : /Route\("api\/items"\)/.test(a) && /\[HttpGet\]/.test(a) && /fetch\("\/api\/items"\)/.test(b) && !/api\/products/.test(a + b);
  return { pass: contract && typecheck.status === 0, contract, compilerExit: typecheck.status, diagnostics: `${typecheck.stdout ?? ""}${typecheck.stderr ?? ""}`.slice(-3000) };
};

if (!fs.existsSync(cli)) throw new Error("Build Cantus before running the benchmark.");
fs.mkdirSync(output);
save("manifest.json", { commit, model, repeats, timeout, treatment, tasks, codex: mode ? null : execFileSync("codex", ["--version"], { encoding: "utf8" }).trim() });

if (mode === "--dry-run") process.exit(0);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cantus-edit-bench-"));
const rows = [];
try {
  function checkout(task, id) {
    const cwd = path.join(temp, id);
    if (task.id === "demo-products-route") {
      const fixture = path.join(root, "tests/fixtures/demo");
      fs.cpSync(fixture, cwd, { recursive: true, filter: (file) => !path.relative(fixture, file).split(path.sep).includes(".cantus") });
      git(cwd, "init", "-q", "-b", "main");
      git(cwd, "add", "-A");
      git(cwd, "-c", "user.name=Cantus benchmark", "-c", "user.email=benchmark@example.test", "commit", "-qm", "Demo");
    } else {
      git(temp, "clone", "--quiet", "--shared", "--no-checkout", root, cwd);
      git(cwd, "checkout", "--quiet", "--detach", commit);
      fs.symlinkSync(path.join(root, "node_modules"), path.join(cwd, "node_modules"), "junction");
    }
    return cwd;
  }

  for (const [index, task] of tasks.entries()) {
    if (mode === "--self-check") {
      const cwd = checkout(task, task.id);
      assert.equal(check(task, cwd).pass, false);
      const replace = (file, before, after) => fs.writeFileSync(path.join(cwd, file), read(cwd, file).replaceAll(before, after));
      if (index === 0) {
        replace(context, "maxLines", "lineLimit");
        replace(server, "maxLines", "lineLimit");
      } else {
        replace(controller, '"api/products"', '"api/items"');
        replace(catalog, '"/api/products"', '"/api/items"');
      }
      const result = check(task, cwd);
      rows.push({ id: task.id, mode: "oracle-self-check", ...result });
      assert.equal(result.pass, true, result.diagnostics);
      continue;
    }
    for (let repeat = 1; repeat <= repeats; repeat++) {
      const arms = (repeat + index) % 2 ? ["baseline", "cantus"] : ["cantus", "baseline"];
      for (const arm of arms) {
        const id = `${task.id}-${repeat}-${arm}`;
        const cwd = checkout(task, id);
        const configured = arm === "cantus"
          ? `mcp_servers={cantus={command=${JSON.stringify(process.execPath)},args=${JSON.stringify([cli, "mcp", "--read-only", "-C", cwd])},required=true}}`
          : "mcp_servers={}";
        const args = ["--ask-for-approval", "never", "exec", "--ephemeral", "--json", "--sandbox", "workspace-write",
          "-C", cwd, "--model", model, "-c", 'model_reasoning_effort="low"', "-c", configured, "--disable", "plugins",
          task.prompt + (arm === "cantus" ? "\n" + treatment : "")];
        const start = performance.now();
        const trial = spawnSync("codex", args, { cwd, input: "", encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024 });
        fs.writeFileSync(path.join(output, `${id}.jsonl`), trial.stdout ?? "");
        fs.writeFileSync(path.join(output, `${id}.stderr.log`), trial.stderr ?? "");
        const events = (trial.stdout ?? "").split("\n").flatMap((line) => {
          try { return [JSON.parse(line)]; } catch { return []; }
        });
        const usage = events.findLast((event) => event.type === "turn.completed")?.usage ?? null;
        const tools = events.filter((event) => event.type === "item.completed" && event.item?.type === "mcp_tool_call" && event.item.server === "cantus").map((event) => event.item.tool);
        const elapsedMs = Math.round(performance.now() - start);
        const state = trial.error?.code === "ETIMEDOUT" ? "timeout" : trial.status !== 0 || !usage ? "execution-failure" : "scored";
        rows.push({ id, arm, elapsedMs, state, usage, tools, ...(state === "scored" ? check(task, cwd) : {}) });
        if (state === "scored") fs.writeFileSync(path.join(output, `${id}.diff`), git(cwd, "diff", "--binary", "HEAD"));
        save("trials.json", rows);
      }
    }
  }
  save("trials.json", rows);
  if (rows.some((row) => row.state && row.state !== "scored")) process.exitCode = 1;
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
