import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { copyFixture } from "./helpers.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const tsc = createRequire(import.meta.url).resolve("@typescript/typescript6/lib/tsc.js");
const command = [process.execPath, tsc, "--noEmit", "--target", "es2022", "--module", "nodenext", "src/web/app.ts"].map((item) => JSON.stringify(item)).join(" ");

function demo(t) {
  const root = copyFixture("demo");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, "-C", root], { encoding: "utf8" });
  const model = JSON.parse(run("analyze", "--write").status === 0 ? fs.readFileSync(path.join(root, ".cantus/model.json"), "utf8") : "null");
  assert.ok(model);
  model.agent = { checks: { typecheck: command } };
  fs.writeFileSync(path.join(root, ".cantus/model.json"), JSON.stringify(model) + "\n");
  git("init", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "Fixture");
  const edit = (file, before, after) => {
    const absolute = path.join(root, file);
    fs.writeFileSync(absolute, fs.readFileSync(absolute, "utf8").replace(before, after));
  };
  return { run, edit };
}

test("a required argument that leaves a caller broken fails the configured compiler check", (t) => {
  const project = demo(t);
  project.edit("src/catalog/index.ts", "listProducts():", "listProducts(category: string):");
  const verify = (...args) => project.run("verify", "--checks-only", "--check", "typecheck", "--json", ...args);
  const failure = verify();
  assert.equal(failure.status, 1, failure.stderr);
  const result = JSON.parse(failure.stdout);
  assert.equal(result.verdict, "failed");
  assert.deepEqual(result.confirmed, []);
  assert.ok(result.toCheck.some((item) => item.includes("src/web/app.ts:6")));
  assert.equal(result.checks[0].status, "failed");
  assert.match(result.checks[0].output, /TS2554/);

  const dry = JSON.parse(verify("--dry-run").stdout);
  assert.equal(dry.checks[0].status, "not-run");
  project.edit("src/web/app.ts", "listProducts()", 'listProducts("all")');
  const fixed = verify();
  assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
  assert.equal(JSON.parse(fixed.stdout).checks[0].status, "passed");
});

test("a previously matched exact HTTP route disappears until its caller is updated", (t) => {
  const project = demo(t);
  project.edit("Backend/Controllers/ProductsController.cs", 'Route("api/products")', 'Route("api/items")');
  const gate = () => project.run("diff", "HEAD", "--fail-on", "breaking");
  const broken = gate();
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /GET \/api\/products at src\/catalog\/index.ts:8/);
  project.edit("src/catalog/index.ts", '"/api/products"', '"/api/items"');
  assert.equal(gate().status, 0);
});
