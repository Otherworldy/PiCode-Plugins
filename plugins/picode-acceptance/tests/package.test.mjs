import test from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
const root = new URL("../", import.meta.url);
test("native local import declares a session surface and only human write actions", async () => {
  const m = JSON.parse(await readFile(new URL(".picode-plugin/plugin.json", root), "utf8"));
  const pkg = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  assert.equal(m.version, pkg.version);
  assert.equal(m.name, pkg.name);
  const entries = m.contributions.entries;
  const panel = entries.find((e) => e.slot === "workspace.sidePane.tab"),
    open = entries.find((e) => e.slot === "session.composer.toolbar");
  const modes = entries.filter((e) => e.kind === "mode");
  assert.deepEqual(
    modes.map((e) => [e.modeId, e.slashCommand, e.exclusiveGroup]),
    [["acceptance", "acceptance", "session-mode"]],
  );
  assert.equal(modes[0].exclusive, true);
  assert.equal(
    entries.some((e) => e.kind === "toolPolicy"),
    false,
  );
  assert.deepEqual(Object.keys(m.toolLabels), ["acceptance"]);
  assert.equal(open.badge.fallback, "");
  assert.equal(panel.slot, "workspace.sidePane.tab");
  assert.equal(panel.scope, "session");
  assert.equal(open.targetSurfaceId, panel.surfaceId);
  assert.deepEqual(
    panel.actions
      .filter((a) => a.access === "write")
      .map((a) => a.id)
      .sort(),
    ["assist", "confirm", "review", "revise"],
  );
  assert.deepEqual(
    panel.actions.filter((a) => a.access === "read").map((a) => a.id),
    ["readDocument"],
  );
  assert.ok(panel.actions.filter((a) => a.access === "write").every((a) => a.gesture === true));
  for (const f of [...m.piExtensions, panel.page.entry, "ui/app.js", "ui/style.css"])
    await access(new URL(f, root));
});
