import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { analyze, exportClaudeAgents, exportCodexAgents, saveGroup, specialistInstructions } from "../dist/index.js";
import { copyFixture, shopModel } from "./helpers.mjs";

const flow = { id: "checkout-flow", name: "Checkout flow", blocks: ["src-checkout", "src-pricing"] };

function agents(mcp) {
  const model = saveGroup({ ...shopModel(), ...(mcp ? { agent: { mcp } } : {}) }, flow);
  const root = copyFixture("shop");
  exportClaudeAgents(analyze(root, { model, skipGit: true }), model);
  return (name) => fs.readFileSync(path.join(root, ".claude/agents", `${name}.md`), "utf8");
}

test("specialists inherit the session's tools, the user's MCP servers included, unless the map takes some away", () => {
  const read = agents();
  for (const name of ["block-src-pricing", "group-checkout-flow", "cantus-scope"]) {
    assert.doesNotMatch(read(name), /^(tools|disallowedTools):/m, `${name} has no tool restriction`);
  }
});

test("agent.mcp writes disallowedTools into the specialists: all of them, or one block or group", () => {
  const read = agents({ specialists: { deny: ["jenkins"] }, blocks: { "src-pricing": { deny: ["db", "mcp__bitbucket__merge_pr", "jenkins"] }, "checkout-flow": { deny: ["db"] } } });
  const front = (name) => /^disallowedTools: (.*)$/m.exec(read(name))?.[1];
  assert.equal(front("block-src-orders"), "mcp__jenkins");
  assert.equal(front("block-src-pricing"), "mcp__jenkins, mcp__db, mcp__bitbucket__merge_pr");
  assert.equal(front("group-checkout-flow"), "mcp__jenkins, mcp__db");
  assert.equal(front("cantus-scope"), "mcp__jenkins");
  assert.match(read("block-src-pricing"), /^---\nname: block-src-pricing\ndescription: .*\ndisallowedTools: .*\n---\n/);
});

test("agent.mcp.deny alone leaves the specialists alone: it governs unattended tasks", () => {
  const read = agents({ deny: ["jenkins"] });
  assert.doesNotMatch(read("block-src-pricing"), /disallowedTools/);
});


test("Codex and Claude export the same block, group and ad hoc specialist instructions", () => {
  const root = copyFixture("shop");
  const model = saveGroup(shopModel(), { ...flow, description: 'Unicode è, quote " and path C:\\work\nSecond line' });
  const analysis = analyze(root, { model, skipGit: true });
  const claude = exportClaudeAgents(analysis, model);
  const codex = exportCodexAgents(analysis, model);
  assert.equal(codex.written.length, claude.written.length);
  for (const id of ["block-src-pricing", "group-checkout-flow", "cantus-scope"]) {
    const source = fs.readFileSync(path.join(root, ".codex/agents", `${id}.toml`), "utf8");
    const fields = Object.fromEntries(source.trimEnd().split("\n").slice(1).map((line) => {
      const [key, value] = line.split(/ = (.*)/s);
      return [key, JSON.parse(value)];
    }));
    assert.equal(fields.name, id);
    assert.ok(fields.description.length > 10);
    assert.equal(fields.developer_instructions, specialistInstructions(analysis, model, id));
    assert.deepEqual(Object.keys(fields), ["name", "description", "developer_instructions"]);
  }
  assert.deepEqual(exportCodexAgents(analysis, model).written, []);
  const custom = path.join(root, ".codex/agents/block-src-pricing.toml");
  fs.writeFileSync(custom, 'name = "block-src-pricing"\n# maintained by this project\n');
  const result = exportCodexAgents(analysis, shopModel());
  assert.deepEqual(result.preserved, [".codex/agents/block-src-pricing.toml"]);
  assert.deepEqual(result.removed, [".codex/agents/group-checkout-flow.toml"]);
  assert.match(fs.readFileSync(custom, "utf8"), /maintained by this project/);
});
