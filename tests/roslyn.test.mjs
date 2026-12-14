import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { queryRoslyn } from "../dist/analysis/roslyn.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("Roslyn CLI requires explicit trust", () => {
  const result = spawnSync(process.execPath, [cli, "csharp", "references", "Foo.cs", "1", "1"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--trust/);
});

test("Roslyn opens a solution, waits for readiness and queries a UTF-16 position", { skip: process.platform === "win32" }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cantus-roslyn-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rpcModule = createRequire(import.meta.url).resolve("vscode-jsonrpc/node.js");
  const executable = path.join(root, "server.cjs");
  fs.writeFileSync(path.join(root, "App.sln"), "");
  fs.writeFileSync(path.join(root, "Foo.cs"), "class Foo {}");
  fs.writeFileSync(executable, `#!/usr/bin/env node
const assert = require("node:assert/strict");
const { createMessageConnection, StreamMessageReader, StreamMessageWriter } = require(${JSON.stringify(rpcModule)});
const rpc = createMessageConnection(new StreamMessageReader(process.stdin), new StreamMessageWriter(process.stdout));
let opened = false;
rpc.onRequest("initialize", () => ({ capabilities: { definitionProvider: true, implementationProvider: true, referencesProvider: true } }));
rpc.onNotification("initialized", () => {});
rpc.onNotification("solution/open", ({ solution }) => {
  assert.equal(solution, ${JSON.stringify(pathToFileURL(path.join(fs.realpathSync(root), "App.sln")).href)});
  opened = true;
});
rpc.onNotification("textDocument/didOpen", async () => {
  assert.ok(opened);
  await rpc.sendNotification("workspace/projectInitializationComplete");
});
rpc.onRequest("textDocument/references", params => {
  assert.deepEqual(params.position, { line: 0, character: 6 });
  assert.equal(params.context.includeDeclaration, false);
  return [{ uri: params.textDocument.uri, range: { start: { line: 0, character: 6 } } }];
});
rpc.onRequest("textDocument/definition", params => ({ uri: params.textDocument.uri, range: { start: { line: 0, character: 6 } } }));
rpc.onRequest("textDocument/implementation", params => [{ uri: params.textDocument.uri, range: { start: { line: 0, character: 6 } } }]);
rpc.onRequest("shutdown", () => null);
rpc.onNotification("exit", () => rpc.dispose());
rpc.listen();
`, { mode: 0o755 });
  const result = await queryRoslyn(root, executable, "App.sln", "Foo.cs", 1, 7, "references", 3000);
  assert.deepEqual(result, {
    provider: "roslyn", query: "references", warnings: [],
    result: [{ uri: pathToFileURL(path.join(fs.realpathSync(root), "Foo.cs")).href, range: { start: { line: 0, character: 6 } } }],
  });

  const client = new Client({ name: "roslyn-probe", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [cli, "mcp", "-C", root, "--read-only", "--trust"],
    env: { ...process.env, CANTUS_ROSLYN_PATH: executable },
    stderr: "pipe",
  }));
  try {
    const answer = await client.callTool({ name: "symbol_context", arguments: { file: "Foo.cs", line: 1, column: 7, solution: "App.sln" } });
    assert.equal(answer.isError, undefined, JSON.stringify(answer));
    assert.equal(answer.structuredContent.symbol, "Foo");
    assert.equal(answer.structuredContent.definition.column, 7);
    assert.equal(answer.structuredContent.implementationsTotal, 1);
    assert.ok(answer.structuredContent.references.some(({ kind }) => kind === "roslyn-reference"));
  } finally {
    await client.close();
  }
});
