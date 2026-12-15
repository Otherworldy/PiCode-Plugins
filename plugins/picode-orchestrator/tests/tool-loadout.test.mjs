import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import register from "../extensions/orchestrator.mjs";

const home = mkdtempSync(join(process.platform === "win32" ? "D:/tmp" : tmpdir(), "orchestrator-loadout-"));
process.env.USERPROFILE = process.env.HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));
const { clearConfiguration, writeConfiguration } = await import("../src/store.mjs");

const forward = "handoff_to_executor";
const back = "handoff_to_planner";

function fixture() {
  const handlers = new Map(), tools = new Map();
  const model = { provider: "picode-orchestrator", id: "orchestrator" };
  const selection = { providerId: "offline", modelId: "fixture" };
  const physical = { provider: "offline", id: "fixture" };
  clearConfiguration();
  writeConfiguration({ version: 1, planner: selection, executor: selection, review: selection, alwaysOrchestrate: true });
  const ctx = { model, signal: new AbortController().signal, modelRegistry: { find: () => physical, getAvailable: () => [physical] },
    sessionManager: { getBranch: () => [] } };
  const s = { active: ["read", "outline"], mode: null };
  register({
    gui: { getActiveMode: () => s.mode, publishState() {} },
    on: (event, handler) => handlers.set(event, handler),
    registerTool: (t) => tools.set(t.name, t),
    registerVirtualModel: (m) => { s.route = (request) => m.route({ signal: ctx.signal, reason: "continuation", ...request }, ctx); },
    getActiveTools: () => s.active, setActiveTools: (next) => { s.active = next; },
  });
  s.emit = (id, event = {}) => handlers.get(id)(event, ctx);
  s.execute = async () => {
    assert.equal(s.emit("tool_call", { toolName: forward }), undefined);
    await tools.get(forward).execute("plan", {});
    s.emit("turn_end", { outcome: "completed", entries: [], toolResults: [{}], context: { pendingMessages: [] }, message: { stopReason: "toolUse", content: [] } });
  };
  s.emit("before_agent_start"); s.emit("agent_start");
  return s;
}

test('phase changes and cancellation touch only owned tool IDs', async () => {
  const s = fixture();
  assert.deepEqual(s.active, ["read", "outline", forward]);
  s.active = ["read", "bash", forward, "new-tool"];
  await s.execute();
  assert.deepEqual(s.active, ["read", "bash", "new-tool", back, "run_verification"]);
  assert.ok(s.emit("tool_call", { toolName: forward }).block);
  assert.ok(s.emit("tool_call", { toolName: back, parentToolCallId: "nested" }).block);
  s.active = ["latest", back];
  s.emit("agent_settled", { aborted: true });
  assert.deepEqual(s.active, ["latest"]);
});

test('late Plan activation masks only stale handoffs, even if Pi already captured the outgoing tool list', async () => {
  const s = fixture();
  await s.execute();
  assert.ok(!s.active.includes("run_verification"), "do not offer a wrapper for unavailable Bash");
  const messages = [{ role: "system", content: "ordinary prompt", toolsAdded: [{ name: "outline" }, { name: back }] },
    { role: "user", content: "fixture" }];
  s.mode = { modeId: "plan" };
  s.route();
  assert.deepEqual(s.active, ["read", "outline"]);
  const projected = s.emit("context_with_system", { messages }).messages;
  assert.deepEqual(projected[0], { ...messages[0], toolsAdded: [{ name: "outline" }] });
  assert.equal(projected[1], messages[1]);
  assert.equal(messages[0].toolsAdded.length, 2, "do not rewrite branch history");
  assert.ok(s.emit("tool_call", { toolName: back }).block);
  s.mode = null;
  assert.ok(s.emit("tool_call", { toolName: forward }).block, "exit does not revive the old run");
  s.emit("agent_settled", { aborted: false });
});
