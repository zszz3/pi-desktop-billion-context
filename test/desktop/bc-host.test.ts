import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { clearTrustedExtensionCache } from "./extensions/runner.js";
import { DesktopAgentRuntime } from "./runtime.js";
// @ts-expect-error untyped harness
import { Host } from "../../../scripts/e2e/host.mjs";

const plugin = process.env.BC_PLUGIN!;
const manifest = JSON.parse(readFileSync(join(plugin, "manifest.json"), "utf8"));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); clearTrustedExtensionCache(); });

type Step = string | { tool: string; args?: unknown };
const NOTE = "SUMMARY-NOTE: the audit is finished, metric values are recorded for the final report.";
const refs = { startRef: "m00003", endRef: "m00006" };
const find = (query: string): Step => ({ tool: "ToolSearch", args: { query } });

const copiesIn = (text: string) => text.split("data ".repeat(2900)).length - 1;

async function setup(modelConfig?: unknown) {
  const root = mkdtempSync(join(tmpdir(), "bc-"));
  const bulk = join(root, "bulk.mjs");
  writeFileSync(bulk, `export default pi => pi.registerTool({ name: "bulk", label: "bulk", description: "bulk",
    parameters: { type: "object", properties: {} }, async execute() {
      return { content: [{ type: "text", text: "exactMetric " + "data ".repeat(3000) }], details: {} }; } });`);
  const steps: Step[] = [];
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    requests.push(JSON.parse(body));
    const step = steps.shift() ?? "UNEXPECTED";
    const tool = typeof step !== "string";
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${requests.length}-${Math.random()}`, type: "function",
      function: { name: step.tool, arguments: JSON.stringify(step.args ?? {}) } }] } : { role: "assistant", content: step };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ id: "x", choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanups.push(() => { server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }); });
  const store = { revision: "0", values: {} as Record<string, string> };
  const history: any[] = [];
  const started = new Map<string, any>();
  const errors: string[] = [];
  let checkpoint: any;
  const data = mkdtempSync(join(tmpdir(), "bc-host-"));
  const host = new Host(process.env.BC_HOST!, data);
  await host.start();
  cleanups.push(async () => { await host.stop(); rmSync(data, { recursive: true, force: true }); });
  await host.call("plugins.loadDev", { path: plugin });
  await host.call("plugins.grantPermissions", { id: manifest.id, pluginId: manifest.id, permissions: ["agent.extension"] }).catch((e: Error) => console.log("grant:", e.message));
  await host.call("plugins.enable", { id: manifest.id, pluginId: manifest.id }).catch((e: Error) => console.log("enable:", e.message));
  await host.call("settings.set", { contextStrategy: `plugin:${manifest.id}/billion-context` });
  const sid = (await host.call("session.create", { title: "bc", mode: "agent" })).session.id;
  let writes = Promise.resolve();
  const persist = (message: any) => { writes = writes.then(() => host.call("session.appendMessage", { sessionId: sid, message })); };
  async function start() {
    const port = (server.address() as any).port;
    const runtime = new DesktopAgentRuntime({
      host: {
        async call(method: string, params: any): Promise<any> {
          if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false };
          if (method.startsWith("contextStrategy.") || method.startsWith("session.append")) {
            await writes;
            const result = await host.call(method, params);
            if (method === "contextStrategy.write") store.values = params.values;
            return result;
          }
        },
        onNotification: () => () => {},
      },
      sessionId: sid, projectPath: root, mode: "agent", thinkingLevel: "off", history: (await writes, await host.call("session.get", { id: sid })).session.messages,
      contextStrategy: `plugin:${manifest.id}/billion-context`, ...(checkpoint ? { compaction: checkpoint } : {}),
      provider: { id: "f", name: "F", apiKey: "", authKind: "none", modelId: "f", baseUrl: `http://127.0.0.1:${port}/v1`,
        supportsReasoning: false, supportedThinkingLevels: ["off"], ...(modelConfig ? { modelConfig } : {}) } as any,
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      trustedExtensions: [
        { id: "bc", entry: join(plugin, manifest.contributes.agentExtensions[0]), root: plugin, source: "plugin",
          pluginId: manifest.id, label: manifest.name, contextStrategies: manifest.contributes.contextStrategies },
        { id: "bulk", entry: bulk, root, source: "plugin", pluginId: "bulk", label: "bulk" },
      ],
      // Same shape the desktop persists: replies from message_end, tools from tool_end.
      onEvent: ({ event }: any) => {
        if (event.type === "error") errors.push(JSON.stringify(event));
        if (event.type === "message_end" && event.message.role === "assistant") persist(structuredClone(event.message));
        if (event.type === "tool_start") started.set(event.toolCallId, event);
        if (event.type === "tool_end") persist({ id: event.toolCallId, role: "tool", toolCallId: event.toolCallId,
          toolName: started.get(event.toolCallId)?.toolName, toolArgs: started.get(event.toolCallId)?.args, toolResult: event.result,
          content: JSON.stringify(event.result), toolStatus: event.isError ? "error" : "success", isError: event.isError,
          status: "complete", createdAt: new Date().toISOString() });
      },
    } as any);
    cleanups.push(() => runtime.dispose());
    await runtime.loadTrustedExtensions();
    return runtime;
  }
  return {
    steps, requests, store, errors, start, host, sid, get checkpoint() { return checkpoint; },
    last: () => JSON.stringify(requests.at(-1).messages),
    copies: () => copiesIn(JSON.stringify(requests.at(-1).messages)),
    result: () => requests.at(-1).messages.filter((m: any) => m.role === "tool").at(-1).content as string,
    async say(runtime: DesktopAgentRuntime, text: string, ...script: Step[]) {
      steps.push(...script);
      persist({ id: `u-${Math.random()}`, role: "user", content: text, status: "complete", createdAt: new Date().toISOString() });
      await runtime.prompt(text);
      await new Promise((r) => setTimeout(r, 20));
      expect(steps, `unused steps; errors: ${errors.join()}`).toHaveLength(0);
    },
  };
}

it("folds, persists, searches, survives a restart and restores the original", async () => {
  const run = await setup(); let rt = await run.start();
  await run.say(rt, "Audit", find("bulk"), { tool: "bulk" }, "Audit done");
  expect(run.last()).toContain("exactMetric");
  await run.say(rt, "Fold it", find("acp_status"), { tool: "acp_status" }, find("compress"), { tool: "compress", args: { ...refs, summary: NOTE } }, "Folded");
  expect(run.last()).toContain(NOTE);
  expect(run.copies()).toBe(0);
  await run.say(rt, "Again", { tool: "bulk" }, { tool: "acp_status" }, "Still active");
  expect(run.store.values["acp-v2"]).toContain("SUMMARY-NOTE");
  await rt.dispose();
  await run.host.restart();
  rt = await run.start();
  await run.say(rt, "After restart", find("search_context"), { tool: "search_context", args: { query: "exactMetric" } }, "Found");
  expect(run.last()).toContain(NOTE);
  expect(run.copies()).toBe(1);
  expect(run.result()).toContain("b1");
  await run.say(rt, "Restore", find("decompress"), { tool: "decompress", args: { blockId: "b1" } }, "Restored");
  expect(run.copies()).toBe(2);
  expect(run.last()).not.toContain("[Folded history b1]");
  expect(run.errors).toEqual([]);
});

it("reminds once per turn at the end of one request, outside the transcript", async () => {
  const run = await setup({ source: "models.dev", name: "f", reasoning: false, input: ["text"], contextWindow: 64_000, maxTokens: 8_192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  const rt = await run.start();
  const marker = "Automatic reminder from the Billion Context plugin";
  const reminded = (from: number) => run.requests.slice(from).map((r) => JSON.stringify(r.messages).includes(marker));
  await run.say(rt, "Audit 0", find("bulk"), { tool: "bulk" }, "Done 0");
  let turns = 1, from = 0;
  do { from = run.requests.length; await run.say(rt, `Audit ${turns}`, { tool: "bulk" }, `Done ${turns}`); turns++; }
  while (!reminded(from).includes(true) && turns < 15);
  expect(turns).toBeGreaterThan(3);
  expect(reminded(0).filter(Boolean)).toHaveLength(1);
  const at = reminded(0).indexOf(true);
  const messages = run.requests[at].messages;
  expect(JSON.stringify(messages.at(-1))).toContain(marker);
  // Everything before the reminder is a prefix the provider can reuse.
  if (run.requests[at + 1]) expect(run.requests[at + 1].messages.slice(0, messages.length - 1)).toEqual(messages.slice(0, -1));
  expect(JSON.stringify((await run.host.call("session.get", { id: run.sid })).session.messages)).not.toContain(marker);

  from = run.requests.length;
  await run.say(rt, "Next", find("acp_status"), { tool: "acp_status" }, "Ready");
  expect(reminded(from)).toEqual([true, false, false]);
  const refs = JSON.parse(run.result()).candidates.map((c: any) => c.ref);
  await run.say(rt, "Fold", find("compress"), { tool: "compress", args: { startRef: refs[0], endRef: refs.at(-1), summary: NOTE } }, "Folded");
  from = run.requests.length;
  await run.say(rt, "Continue", "Fine");
  expect(run.last()).toContain(NOTE);
  expect(reminded(from)).toEqual([false]);
  expect(run.errors).toEqual([]);
});
