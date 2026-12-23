import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const hostRoot = (() => {
  if (process.env.PICODE_HOST_ROOT) return resolve(process.env.PICODE_HOST_ROOT);
  const marker = "apps/picode-cli/packages/pi-host/src/session-factory.ts";
  return resolve(["../../ZCode", "../../../ZCode", "../ZCode"].find(candidate => existsSync(join(candidate, marker))) ?? "../../ZCode");
})();
const sdk = join(hostRoot, "node_modules/@earendil-works");
const home = mkdtempSync(join(process.env.PICODE_TEST_TMP ?? (process.platform === "win32" ? "D:/tmp" : tmpdir()), "orchestrator-cli-"));
const fixture = join(home, "fixture.mjs");
const env = { ...process.env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, "agent"),
  PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };
function run(args, input) {
  const proc = spawnSync(process.execPath, args, { input, env, encoding: "utf8", timeout: 20000, cwd: home });
  assert.ifError(proc.error);
  assert.equal(proc.status, 0, proc.stderr + proc.stdout);
  return proc.stdout + proc.stderr;
}

try {
  const model = { providerId: "fixture", modelId: "fixture" };
  run([resolve("src/store.mjs"), "set", "-"], JSON.stringify({
    version: 2, planner: { ...model, reasoningLevel: "off" }, executor: { ...model },
  }));
  writeFileSync(fixture, `
import { createAssistantMessageEventStream, getCurrentTools } from "${pathToFileURL(join(sdk, "pi-ai/dist/index.js")).href}";
export default function(pi) {
  pi.registerProvider("fixture", {
    baseUrl: "https://offline.invalid", apiKey: "fixture", api: "offline-fixture",
    models: [{ id: "fixture", name: "fixture", reasoning: false, input: ["text"], contextWindow: 64000, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const tools = getCurrentTools(context.messages).map(t => t.name);
      if (process.env.CLI_DEBUG) console.error("HOSTHOME", JSON.stringify({ home: require?.("node:os") }));
      const text = tools.includes("exit_plan_mode") && tools.includes("enter_plan_mode")
        ? "CLI-PLANNER-OK" : "tools: " + tools.join(",");
      const message = { role: "assistant", api: model.api, model: model.id, provider: model.provider,
        content: [{ type: "text", text }], stopReason: "stop", timestamp: Date.now(),
        usage: { input: 2, output: 1, totalTokens: 3, cacheRead: 0, cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      stream.push({ type: "start", partial: message });
      stream.push({ type: "text_start", contentIndex: 0, partial: message });
      stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
      stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    },
  });
}
`);
  const output = run([join(sdk, "pi-coding-agent/dist/cli.js"), "--offline", "--no-session", "-e", fixture,
    "-e", resolve("extensions/orchestrator.mjs"), "--model", "picode-orchestrator/orchestrator",
    "-p", "Explain this fixture."]);
  assert.match(output, /CLI-PLANNER-OK/);
  console.log("PASS: headless CLI shared configuration and the phase tools on a direct planning turn");
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
