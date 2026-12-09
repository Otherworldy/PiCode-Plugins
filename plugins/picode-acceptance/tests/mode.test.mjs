import assert from "node:assert/strict";
import test from "node:test";
import { activeHarness, confirmed, harness, ownMode, sample } from "./harness.mjs";

test("ordinary and other modes expose no acceptance tool, prompt, sheet, or execution observer side effects", async () => {
  const old = activeHarness();
  await confirmed(old);
  let builds = 0;
  const h = harness({
    branch: structuredClone(old.branch),
    build: async () => {
      builds++;
      return "fixture";
    },
  });
  const previous = h.branch.length;
  for (const mode of [
    null,
    { pluginId: "picode-plan@picode-local", modeId: "plan" },
    { ...ownMode, pluginId: "another-plugin" },
    { ...ownMode, modeId: "other" },
  ]) {
    h.select(mode);
    assert.equal(await h.fire("before_agent_start"), undefined);
    assert.deepEqual(h.activeTools(), ["read", "bash"]);
    assert.equal(h.sheet().ready, false);
    assert.equal(h.sheet().badge, "");
    assert.deepEqual(h.sheet().rows, []);
    await h.start();
    await h.end();
    await assert.rejects(h.tool("propose", sample), { code: "mode_inactive" });
    assert.throws(() => h.act("assist"), { code: "mode_inactive" });
  }
  assert.deepEqual(
    [h.branch.length, h.reads(), builds, h.opens.length, h.messages.length],
    [previous, 0, 0, 0, 0],
  );
});

test("own mode enables one shared tool without auto-running, auto-confirming, or affecting a sibling session", async () => {
  const h = harness(),
    sibling = harness({ session: "other" });
  h.select(ownMode);
  assert.deepEqual([...h.tools.keys()], ["acceptance"]);
  assert.equal(h.tools.get("acceptance").defaultActive, false);
  assert.deepEqual(h.activeTools(), ["read", "bash", "acceptance"]);
  assert.ok(h.sheet().badge, "the empty active sheet can be reopened from the toolbar");
  assert.deepEqual([h.opens.length, h.branch.length, h.messages.length], [0, 0, 0]);
  const viewId = h.sheet().viewId;
  h.select(ownMode);
  h.fire("before_agent_start");
  assert.equal(h.sheet().viewId, viewId);
  assert.equal(h.reads(), 1);
  await confirmed(h);
  const rows = JSON.parse((await h.tool("list")).content[0].text);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].locked, true);
  for (const action of ["confirm", "revise", "review", "enable"])
    await assert.rejects(h.tool(action, h.tag()), { code: "invalid_action" });
  assert.deepEqual(sibling.activeTools(), ["read", "bash"]);
  assert.equal(sibling.reads(), 0);
});

test("switching mode while evidence is in flight invalidates the receipt and stale panel, not the confirmed row", async () => {
  const stamp = Promise.withResolvers();
  const h = activeHarness({ build: () => stamp.promise });
  await confirmed(h);
  await h.start("old");
  const ending = h.end("old");
  const stale = { ...h.guiTag(), viewId: h.sheet().viewId };
  const writes = h.branch.length;
  h.select({ pluginId: "picode-plan@picode-local", modeId: "plan" });
  assert.deepEqual(h.activeTools(), ["read", "bash"]);
  assert.equal(h.sheet().badge, "");
  await h.start("while-off");
  h.select(ownMode);
  await h.end("while-off");
  stamp.resolve("old build");
  await ending;
  assert.throws(() => h.act("revise", { ...stale, feedback: "outdated" }), { code: "stale" });
  assert.equal(h.branch.length, writes);
  assert.equal(h.row().locked, true);
  assert.equal(h.row().status, "no_receipt");
});

test("the first turn reconciles a mode selected before binding; a missed exit cannot authorize a write", async () => {
  const h = harness();
  h.select(ownMode, false);
  await h.fire("before_agent_start");
  assert.deepEqual(h.activeTools(), ["read", "bash", "acceptance"]);
  await h.tool("propose", sample);
  h.select(null, false);
  assert.throws(() => h.act("confirm", h.guiTag()), { code: "mode_inactive" });
  await assert.rejects(h.tool("list"), { code: "mode_inactive" });
  await h.fire("before_agent_start");
  assert.deepEqual(h.activeTools(), ["read", "bash"]);
  assert.deepEqual(h.sheet().rows, []);
});
