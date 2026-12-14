import { fileURLToPath } from "node:url";
import type { Codex, CodexOptions, ThreadOptions, TurnOptions, ThreadEvent } from "@openai/codex-sdk";
import type { Runner, RunnerMessage } from "./tasks.js";

const capabilities = {
  provider: "codex",
  version: "0.167.0",
  monetaryBudget: false,
  turnLimit: false,
  toolApproval: false,
} as const;

type StartThread = (options: CodexOptions, thread: ThreadOptions) => Promise<{
  runStreamed(prompt: string, options: TurnOptions): Promise<{ events: AsyncIterable<ThreadEvent> }>;
}>;

/** One bounded non-interactive SDK turn. Cantus owns worktree, checks and integration. */
export function createCodexRunner(start: StartThread): Runner {
  const runner: Runner = (request) => {
    async function* messages(): AsyncGenerator<RunnerMessage> {
      if (request.maxBudgetUsd !== undefined || request.maxTurns !== undefined) {
        throw new Error("Codex SDK cannot enforce Cantus's monetary budget or maximum tool turns. Use the bounded runtime timeout or choose another runner.");
      }
      const profile = process.env.CANTUS_CODEX_PROFILE ?? "isolated";
      if (profile !== "isolated" && profile !== "inherit") {
        throw new Error('CANTUS_CODEX_PROFILE must be "isolated" or "inherit".');
      }
      const deny = request.mcpDenyRules ?? [];
      if (profile === "inherit" && deny.length) {
        throw new Error("The Codex inherit profile cannot enforce agent.mcp deny rules. Use the isolated profile or a Claude runner.");
      }
      if (deny.some((rule) => rule === "mcp__cantus" || rule.startsWith("mcp__cantus__"))) {
        throw new Error("The Codex runner requires Cantus MCP, but agent.mcp denies it or one of its tools.");
      }
      const readOnly = request.mode === "verify" || request.permissionMode === "plan";
      if (!readOnly && request.isolation !== "worktree") throw new Error("Codex edits require a Cantus worktree.");
      const signal = AbortSignal.any([request.abort.signal, AbortSignal.timeout(15 * 60 * 1000)]);
      signal.throwIfAborted();
      const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
      const server = `{command=${JSON.stringify(process.execPath)},args=${JSON.stringify([cli, "mcp", "--read-only", "-C", request.cwd])},enabled=true}`;
      const extensions = profile === "inherit"
        ? [`mcp_servers.cantus=${server}`]
        : [`mcp_servers={cantus=${server}}`, "features.plugins=false"];
      const thread = await start(
        { configOverrides: [...extensions, "sandbox_workspace_write.writable_roots=[]"] },
        {
          workingDirectory: request.cwd,
          sandboxMode: readOnly ? "read-only" : "workspace-write",
          approvalPolicy: "never",
          networkAccessEnabled: false,
          webSearchMode: "disabled",
          ...(request.model ? { model: request.model } : {}),
        },
      );
      const { events } = await thread.runStreamed(request.prompt, { signal });
      let lastText = "";
      let result: Extract<RunnerMessage, { type: "result" }> | undefined;
      for await (const event of events) {
        if (event.type === "thread.started") {
          yield { type: "session", id: event.thread_id, provider: "codex" };
        } else if (event.type === "item.completed" && event.item.type === "agent_message") {
          lastText = event.item.text;
          yield { type: "text", text: lastText };
        } else if (event.type === "turn.completed" && !result) {
          const usage = event.usage;
          result = {
            type: "result", ok: true, text: lastText,
            usage: { input: usage.input_tokens, cachedInput: usage.cached_input_tokens, output: usage.output_tokens },
          };
        } else if (event.type === "turn.failed" || event.type === "error") {
          yield { type: "result", ok: false, text: event.type === "error" ? event.message : event.error.message };
          return;
        }
      }
      signal.throwIfAborted();
      yield result ?? { type: "result", ok: false, text: "Codex stream ended without a completed turn." };
    }
    return { [Symbol.asyncIterator]: messages };
  };
  return Object.assign(runner, { capabilities });
}

export const codexRunner = createCodexRunner(async (options, thread) => {
  const { Codex: Client } = await import("@openai/codex-sdk");
  const sdk: Codex = new Client(options);
  return sdk.startThread(thread);
});
