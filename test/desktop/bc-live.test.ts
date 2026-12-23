// Live model trial. The proxy adds the key, counts usage and enforces the budget.
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { it } from "vitest";
import { DesktopAgentRuntime } from "./runtime.js";
// @ts-expect-error untyped harness
import { Host } from "../../../scripts/e2e/host.mjs";

const plugin = process.env.BC_PLUGIN!;
const manifest = JSON.parse(readFileSync(join(plugin, "manifest.json"), "utf8"));
const strategy = `plugin:${manifest.id}/billion-context`;
const withPlugin = process.env.BC_ARM !== "control";
const CAP = Number(process.env.BC_CAP ?? 500_000);
const log = (...parts: unknown[]) => {
  const line = parts.map((p) => typeof p === "string" ? p : JSON.stringify(p)).join(" ");
  console.log(line); appendFileSync(process.env.BC_LOG!, line + "\n");
};

const services = ["orchid", "basalt", "cinder", "damson", "ember"];
const facts = services.map((name, i) => ({
  name, owner: ["Lin", "Mara", "Theo", "Ines", "Olaf"][i], port: 7311 + i * 137,
  timeout: 1450 + i * 215, ticket: `INC-${4821 + i * 379}`, region: ["osaka", "turin", "quito", "perth", "malmo"][i],
}));
function doc(i: number) {
  const f = facts[i];
  let seed = i + 11;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const pick = (a: string[]) => a[rnd(a.length)];
  const lines = [`# ${f.name} service audit`];
  for (let n = 1; n <= 170; n++) lines.push(`${n}. The ${pick(["cache", "queue", "router", "worker", "index"])} ${pick(["check", "probe", "review", "sample"])} number ${rnd(9000)} was ${pick(["normal", "slightly slow", "within limits", "repeated twice"])} during the ${pick(["morning", "evening", "night"])} window.`);
  lines[31] = `The service owner is ${f.owner}.`;
  lines[77] = `The production port is ${f.port}.`;
  lines[103] = `The upstream timeout is ${f.timeout} ms.`;
  lines[128] = `The rollback ticket is ${f.ticket}.`;
  lines[151] = `The standby region is ${f.region}.`;
  return lines.join("\n");
}

it("live", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bc-live-ws-")));
  const data = mkdtempSync(join(tmpdir(), "bc-live-host-"));
  mkdirSync(join(root, "audits"));
  services.forEach((name, i) => writeFileSync(join(root, "audits", `${name}.md`), doc(i)));
  const total = { requests: 0, input: 0, cached: 0, output: 0 };
  let peak = 0, lastInput = 0;
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    if (total.input >= CAP) { res.writeHead(400, { "content-type": "application/json" }); res.end('{"error":{"message":"trial budget reached"}}'); return; }
    const body = { ...JSON.parse(raw), thinking: { type: "disabled" }, stream_options: { include_usage: true } };
    if (raw.includes("Automatic reminder from the Billion Context plugin")) log("  REMINDER in request", total.requests + 1);
    const upstream = await fetch(`${process.env.BC_UPSTREAM}/chat/completions`, { method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", authorization: `Bearer ${readFileSync(process.env.BC_KEY!, "utf8")}` } });
    const text = await upstream.text();
    total.requests++;
    if (!upstream.ok) log("UPSTREAM", upstream.status, text.slice(0, 400));
    const usage = [...text.matchAll(/^data: (\{.*\})$/gm)].map((m) => JSON.parse(m[1]).usage).filter(Boolean).at(-1);
    if (usage) {
      lastInput = usage.prompt_tokens; peak = Math.max(peak, lastInput);
      total.input += usage.prompt_tokens; total.output += usage.completion_tokens;
      total.cached += usage.prompt_cache_hit_tokens ?? 0;
    }
    res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "text/event-stream" });
    res.end(text);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const host = new Host(process.env.BC_HOST!, data);
  await host.start();
  let runtime: DesktopAgentRuntime | undefined;
  try {
    await host.call("plugins.loadDev", { path: plugin });
    await host.call("plugins.grantPermissions", { id: manifest.id, pluginId: manifest.id, permissions: ["agent.extension"] });
    await host.call("plugins.enable", { id: manifest.id, pluginId: manifest.id });
    if (withPlugin) await host.call("settings.set", { contextStrategy: strategy });
    const sid = (await host.call("session.create", { title: "live", mode: "agent", projectPath: root })).session.id;
    let writes: Promise<unknown> = Promise.resolve();
    const persist = (message: any) => { writes = writes.then(() => host.call("session.appendMessage", { sessionId: sid, message })); };
    const started = new Map<string, any>();
    let answer = "", tools: string[] = [], errors: string[] = [];
    const port = (server.address() as any).port;
    runtime = new DesktopAgentRuntime({
      host: {
        async call(method: string, params: any): Promise<any> {
          if (method === "tools.fileBatchCapabilities") return { version: 1, supported: false };
          if (method === "tools.execute") {
            const target = resolve(root, String(params.args?.path ?? "."));
            const inside = target === root || target.startsWith(root + sep);
            if (!["Read", "Glob", "Grep"].includes(params.toolName) || !inside)
              return { ok: false, isError: true, content: "This trial only allows Read, Glob and Grep inside the project." };
            await writes; return host.call(method, params);
          }
          if (method.startsWith("contextStrategy.") || method.startsWith("session.append")) { await writes; return host.call(method, params); }
        },
        onNotification: () => () => {},
      },
      sessionId: sid, projectPath: root, mode: "agent", thinkingLevel: "off", history: [],
      ...(withPlugin ? { contextStrategy: strategy } : {}),
      provider: { id: "live", name: "Live", apiKey: "", authKind: "none", modelId: "deepseek-flash", baseUrl: `http://127.0.0.1:${port}/v1`,
        supportsReasoning: false, supportedThinkingLevels: ["off"],
        modelConfig: { source: "models.dev", name: "DeepSeek Flash", baseUrl: `http://127.0.0.1:${port}/v1`, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: Number(process.env.BC_WINDOW ?? 64_000), maxTokens: 8_192 } },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      trustedExtensions: withPlugin ? [{ id: "bc", entry: join(plugin, manifest.contributes.agentExtensions[0]), root: plugin, source: "plugin",
        pluginId: manifest.id, label: manifest.name, contextStrategies: manifest.contributes.contextStrategies }] : [],
      onEvent: ({ event }: any) => {
        if (event.type === "error") errors.push(JSON.stringify(event).slice(0, 400));
        if (event.type === "message_end" && event.message.role === "assistant") { answer = event.message.content || answer; persist(structuredClone(event.message)); }
        if (event.type === "tool_start") started.set(event.toolCallId, event);
        if (event.type === "tool_end") {
          const s = started.get(event.toolCallId);
          const own = ["acp_status", "compress", "search_context", "decompress", "ToolSearch"].includes(s?.toolName);
          tools.push(`${s?.toolName}(${JSON.stringify(s?.args).slice(0, own ? 1500 : 160)})${event.isError ? " ERROR" : ""}${own || event.isError ? " => " + JSON.stringify(event.result).slice(0, 700) : ""}`);
          persist({ id: event.toolCallId, role: "tool", toolCallId: event.toolCallId, toolName: s?.toolName, toolArgs: s?.args, toolResult: event.result,
            content: JSON.stringify(event.result), toolStatus: event.isError ? "error" : "success", isError: event.isError, status: "complete", createdAt: new Date().toISOString() });
        }
      },
    } as any);
    await runtime.loadTrustedExtensions();
    const say = async (label: string, text: string, expected: string[] = []) => {
      answer = ""; tools = []; errors = [];
      const before = { ...total };
      persist({ id: `u-${Math.random()}`, role: "user", content: text, status: "complete", createdAt: new Date().toISOString() });
      await runtime!.prompt(text); await writes;
      const missing = expected.filter((e) => !answer.includes(e));
      log(`\n## ${label} requests=${total.requests - before.requests} input=${total.input - before.input} lastInput=${lastInput} ${expected.length ? (missing.length ? "WRONG missing " + missing.join() : "CORRECT") : ""}`);
      tools.forEach((t) => log("  tool", t));
      errors.forEach((e) => log("  error", e));
      log("  answer", answer.slice(0, 700));
      if (errors.length) throw new Error("aborting trial after a runtime error");
    };
    log(`# arm=${process.env.BC_ARM ?? "plugin"}`);
    for (const [i, name] of services.entries())
      await say(`read ${name}`, `Read audits/${name}.md in full, then tell me the service owner and the production port.`, [facts[i].owner, String(facts[i].port)]);
    await say("neutral", "Which of the five services has the highest production port?", ["ember"]);
    // BC_ARM=reminder never asks for a fold: only the plugin reminder can cause one.
    if (withPlugin && process.env.BC_ARM !== "reminder") await say("explicit fold", "The audits of orchid, basalt, cinder and damson are finished. Use your context tools to fold that finished work and free context. Keep the owners and ports.");
    await say("asked before", "What are the owner and production port of basalt?", [facts[1].owner, String(facts[1].port)]);
    await say("never asked", "What is the rollback ticket of basalt, and the upstream timeout of cinder?", [facts[1].ticket, String(facts[2].timeout)]);
    await say("across all", "List the standby region of every one of the five services.", facts.map((f) => f.region));
    await say("final", "Name the owner of each of the five services.", facts.map((f) => f.owner));
    log("\nTOTAL", { ...total, peak });
  } finally {
    await runtime?.dispose(); await host.stop(); server.closeAllConnections(); server.close();
    rmSync(root, { recursive: true, force: true }); rmSync(data, { recursive: true, force: true });
  }
}, 900_000);
