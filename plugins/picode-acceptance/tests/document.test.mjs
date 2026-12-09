import test from "node:test";
import assert from "node:assert/strict";
import { activeHarness, sample, ownMode } from "./harness.mjs";

test("Markdown is versioned with its draft, read on demand, locked on confirmation, and never a verdict", async () => {
  const h = activeHarness(),
    markdown = "### Notes\n\n**passed**";
  await h.tool("propose", { ...sample, markdown });
  assert.equal(h.row().hasMarkdown, true);
  assert.equal("markdown" in h.row(), false);
  const get = () => h.act("readDocument", h.guiTag());
  assert.deepEqual(get(), { ok: true, markdown });
  const stale = h.guiTag();
  await h.tool("propose", { ...sample, ...h.tag() });
  assert.equal(get().markdown, markdown);
  assert.throws(() => h.act("readDocument", stale), { code: "stale" });
  await h.act("confirm", h.guiTag());
  assert.equal(h.row().status, "gap");
  await assert.rejects(h.tool("propose", { ...sample, ...h.tag(), markdown: "edited" }), {
    code: "confirmed",
  });
  const restored = activeHarness({ branch: structuredClone(h.branch) });
  assert.equal(restored.act("readDocument", restored.guiTag()).markdown, markdown);
  assert.equal(JSON.parse((await h.tool("list")).content[0].text)[0].markdown, undefined);
  assert.equal(JSON.parse((await h.tool("list", h.tag())).content[0].text)[0].markdown, markdown);
  const previous = { viewId: h.sheet().viewId, ...h.guiTag() };
  h.select(null);
  assert.throws(() => h.act("readDocument", previous), { code: "mode_inactive" });
  h.select(ownMode);
  assert.throws(() => h.act("readDocument", previous), { code: "stale" });
  await h.act("revise", { ...h.guiTag(), feedback: "change" });
  await h.tool("propose", { ...sample, ...h.tag(), markdown: "" });
  assert.equal(h.row().hasMarkdown, false);
});
test("Markdown size is bounded before writing; old persisted rows need no migration", async () => {
  const h = activeHarness();
  await assert.rejects(h.tool("propose", { ...sample, markdown: "中".repeat(6000) }), {
    code: "invalid_field",
  });
  assert.equal(h.sheet().rows.length, 0);
  await h.tool("propose", sample);
  const branch = structuredClone(h.branch);
  delete branch.at(-1).data.row.markdown;
  assert.equal(activeHarness({ branch }).row().hasMarkdown, false);
});
