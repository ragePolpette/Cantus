import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { analyze, check, describeNotes, NOTES_END, NOTES_START, scaffold, updateMap, writeNotes } from "../dist/index.js";
import { copyFixture, shopModel } from "./helpers.mjs";

test("updating the map keeps what people wrote and adds what the code shows", () => {
  const root = copyFixture("shop");
  const model = { ...shopModel(), blocks: shopModel().blocks.filter((block) => block.id !== "src-db") };
  model.blocks[0].description = "The storefront.";
  const update = updateMap(root, analyze(root, { model, skipGit: true }), model);
  assert.deepEqual(update.addedBlocks, ["src-db"]);
  assert.equal(update.model.blocks[0].description, "The storefront.");
  assert.equal(update.model.blocks.find((block) => block.id === "src-web").layer, "interface");
  const after = analyze(root, { model: update.model, skipGit: true });
  assert.deepEqual(check(after, update.model).filter((finding) => finding.kind === "undeclared-dependency"), []);

  const fresh = updateMap(root, analyze(root, { skipGit: true }));
  assert.equal(fresh.created, true);
  assert.equal(fresh.model.blocks.length, 6);
});

test("legacy cleanup removes generated Markdown and preserves human instructions byte for byte", () => {
  const root = copyFixture("shop");
  const block = `${NOTES_START}\n## Block with Callers and Callees\n${NOTES_END}`;
  const orders = "src/orders/AGENTS.md";
  const pricing = "src/pricing/AGENTS.md";
  const stub = "src/pricing/CLAUDE.md";
  const stale = "old-folder/CLAUDE.md";
  const before = "# Orders\r\n\r\nKeep this.\r\n\r\n";
  const after = "\r\n\r\nKeep this too.\r\n";
  const analysis = analyze(root, { model: shopModel(), skipGit: true });
  fs.writeFileSync(path.join(root, orders), before + block.replaceAll("\n", "\r\n") + after);
  fs.writeFileSync(path.join(root, pricing), `# Notes: Pricing\n\nConventions, decisions and pitfalls of this block. Cantus keeps the section between its markers up to date.\n\n${block}\n`);
  fs.writeFileSync(path.join(root, stub), "@AGENTS.md\n");
  fs.writeFileSync(path.join(root, "AGENTS.md"), `# ${analysis.name}\n\n${block}\n`);
  fs.mkdirSync(path.join(root, "old-folder"));
  fs.writeFileSync(path.join(root, stale), block);
  fs.writeFileSync(path.join(root, "CLAUDE.md"), "# Human project rules\n");

  const result = writeNotes(analysis);
  assert.deepEqual(result.created, []);
  assert.deepEqual(result.written, [orders]);
  assert.deepEqual(result.removed.sort(), ["AGENTS.md", stale, pricing, stub].sort());
  assert.equal(fs.readFileSync(path.join(root, orders), "utf8"), before + after);
  assert.equal(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8"), "# Human project rules\n");
  assert.deepEqual(writeNotes(analysis).written, []);
  assert.deepEqual(writeNotes(analysis).removed, []);
  assert.match(describeNotes(result), /1 updated .*0 created, 4 removed/);
});

test("scaffold turns a design into a map and contract files, never overwriting", () => {
  const root = copyFixture("mono");
  fs.rmSync(path.join(root, "packages"), { recursive: true });
  const design = {
    name: "notes",
    blocks: [
      { name: "API", layer: "interface", path: "src/api", description: "HTTP routes", contract: 'import type { Note } from "../notes/index.js";\nexport declare function listNotes(): Promise<Note[]>;' },
      { name: "Notes", layer: "domain", path: "src/notes/", description: "Note rules", contract: "export interface Note { id: string; text: string }" },
    ],
    dependencies: [{ from: "src/api", to: "src/notes" }, { from: "src/api", to: "src/missing" }],
  };
  const result = scaffold(root, design);
  assert.deepEqual(result.created, ["src/api/index.ts", "src/notes/index.ts"]);
  assert.deepEqual(result.model.dependencies, [{ from: "src-api", to: "src-notes" }]);
  assert.deepEqual(scaffold(root, design).skipped, ["src/api/index.ts", "src/notes/index.ts"]);
  const model = JSON.parse(fs.readFileSync(path.join(root, ".cantus/model.json"), "utf8"));
  const analysis = analyze(root, { model, skipGit: true });
  assert.deepEqual(analysis.dependencies.map((dep) => `${dep.from}->${dep.to}`), ["src-api->src-notes"]);
});

test("a new folder next to existing blocks becomes a block, even inside a catch-all block", () => {
  const root = copyFixture("shop");
  const model = shopModel();
  model.blocks.push({ id: "src", name: "Everything else", layer: "unassigned", include: ["src"] });
  fs.mkdirSync(path.join(root, "src/coupons"));
  fs.writeFileSync(path.join(root, "src/coupons/index.ts"), 'import { quote } from "../pricing/index.js";\nexport const couponTotal = (items: Array<{ quantity: number; unitPrice: number }>): number => quote(items) * 0.9;\n');
  const update = updateMap(root, analyze(root, { model, skipGit: true }), model);
  assert.deepEqual(update.addedBlocks, ["src-coupons"]);
  assert.deepEqual(update.addedDependencies, [{ from: "src-coupons", to: "src-pricing" }, { from: "src-web", to: "src-db" }]);
});
