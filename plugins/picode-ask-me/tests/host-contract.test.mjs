import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL, fileURLToPath } from "node:url";

const host = process.env.PICODE_REPO_ROOT;
test("the packaged ask renders its table, bullets and code with PiCode's own QuestionMarkdown", {
  skip: !host && "set PICODE_REPO_ROOT to a built Markdown-capable PiCode checkout",
  timeout: 45_000,
}, async (t) => {
  const ui = resolve(host, "packages/ui");
  const requireUi = createRequire(join(ui, "package.json"));
  const { register } = createRequire(resolve(host, "package.json"))("tsx/esm/api");
  t.after(register({ tsconfig: join(ui, "tsconfig.json") }));
  const fromHost = (p) => import(pathToFileURL(resolve(host, p)).href);
  const { validatePluginManifest } = await fromHost("apps/picode-cli/packages/plugin-sdk/dist/index.js");
  const { invokeNativePluginTool } = await fromHost("apps/picode-cli/packages/pi-host/dist/native-plugin-tool-process.js");
  const { QuestionMarkdown } = await fromHost("packages/ui/src/QuestionMarkdown.tsx");
  const { createElement } = requireUi("react");
  const { renderToStaticMarkup } = requireUi("react-dom/server");
  const render = text => renderToStaticMarkup(createElement(QuestionMarkdown, null, text));

  // Use the archive, not the checkout. Nothing is installed into the host.
  const src = fileURLToPath(new URL("../", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "picode-ask-me-integration-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const { name, version } = JSON.parse(readFileSync(join(src, "package.json"), "utf8"));
  const root = join(tmp, "plugin");
  execFileSync("python", [join(src, "scripts/pack.py"), "--out", tmp], { timeout: 8000 });
  execFileSync("python", ["-m", "zipfile", "-e", join(tmp, name + "-" + version + ".zip"), root], { timeout: 8000 });
  const manifest = JSON.parse(readFileSync(join(root, ".picode-plugin/plugin.json"), "utf8"));
  assert.deepEqual(validatePluginManifest(manifest).issues, []);
  const [entry] = manifest.contributions.entries;
  const question = "草稿应该保存在哪里？\n\n| 方式 | 离线可用 |\n| --- | --- |\n| 本机 | 是 |\n| 云端 | 否 |";
  const options = [
    { label: "本机", description: "保留在**本机**。", details: ["断网可用", "要自行备份"] },
    { label: "云端", preview: "```yaml\nstorage: cloud\n```" },
  ];
  let asks = 0;
  const text = await invokeNativePluginTool({
    rootPath: root, entryPath: join(root, entry.entry), kind: entry.kind, args: { questions: [{ question, options }] },
    signal: AbortSignal.timeout(10_000),
    async ask([wire]) {
      asks++;
      assert.match(render(wire.question), /<table\b/);
      const description = render(wire.options[0].description);
      assert.match(description, /<strong>本机<\/strong>/);
      assert.match(description, /<ul>\s*<li>断网可用<\/li>\s*<li>要自行备份<\/li>\s*<\/ul>/);
      assert.match(render(wire.options[1].preview), /<pre><code[^>]*>storage: cloud/);
      return { answers: { answer_0: "本机" } };
    },
  });
  assert.equal(asks, 1);
  assert.ok(text.includes(`"${question}"="本机"`));
  assert.ok(!text.includes("要自行备份"));
});
