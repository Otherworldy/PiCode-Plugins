import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { resolve, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { test } from "node:test";

// Optional integration with the actual compiled host. Never installs the plugin or builds/writes the host.
const host = process.env.PICODE_REPO_ROOT;
test(
  "host loads the packaged plugin, invokes its child, and resolves a confirmed second-field PNG into the original result",
  {
    skip: !host && "set PICODE_REPO_ROOT to a built interaction-v1 checkout",
    timeout: 15_000,
  },
  async (t) => {
    // The host workspace exports some TypeScript sources even from compiled consumers.
    const { register } = createRequire(resolve(host, "package.json"))("tsx/esm/api");
    const unregister = register({ tsconfig: false });
    t.after(unregister);
    const load = (p) => import(pathToFileURL(resolve(host, "apps/picode-cli/packages", p)).href);
    const [{ validatePluginManifest }, { invokeInteractionTool }, { ToolInteractionCalls }] =
      await Promise.all([
        load("plugin-sdk/dist/index.js"),
        load("pi-host/dist/native-plugin-tool-process.js"),
        load("pi-host/dist/tool-interaction-calls.js"),
      ]);
    const source = fileURLToPath(new URL("../", import.meta.url));
    const scratch = mkdtempSync(join(tmpdir(), "picode-ask-me-integration-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const root = join(scratch, "installed");
    const { name, version } = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    const zip = join(scratch, name + "-" + version + ".zip");
    execFileSync("python", [join(source, "scripts/pack.py"), "--out", scratch], { timeout: 8000 });
    execFileSync("python", ["-m", "zipfile", "-e", zip, root], { timeout: 8000 });
    const manifest = JSON.parse(readFileSync(join(root, ".picode-plugin/plugin.json"), "utf8"));
    assert.deepEqual(validatePluginManifest(manifest).issues, []);
    const entry = manifest.contributions.entries.find((e) => e.kind === "toolInteraction");
    const scope = {
      workspaceKey: "test-workspace",
      sessionId: "session",
      pluginId: manifest.name,
      surfaceId: entry.surfaceId,
      generation: "test-install",
    };
    const calls = new ToolInteractionCalls(scope);
    let receipt;
    const bound = calls.bind(
      {
        ...scope,
        toolCallId: "the-only-call",
        toolName: entry.tool.name,
        authorize: () => "available",
        allowsImages: () => true,
        record: async (r) => {
          receipt = r;
        },
      },
      () => {},
    );
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4AWP4DwQACfsD/c8LaHIAAAAASUVORK5CYII=",
      "base64",
    );
    try {
      const result = await invokeInteractionTool({
        rootPath: root,
        entryPath: join(root, entry.entry),
        signal: AbortSignal.timeout(10_000),
        args: {
          questions: [
            { question: "Color?", options: [{ label: "Blue" }, { label: "Gold" }] },
            { question: "Show the issue?" },
          ],
        },
        async request(declaration) {
          const waiting = bound.handle.request(declaration);
          const [{ interactionId: id }] = calls.pending();
          const mount = {
            ...scope,
            interactionId: id,
            instanceId: "page",
            attachmentId: "desktop",
            connectionGeneration: 1,
            isCurrent: () => true,
          };
          const file = await calls.stage(
            id,
            mount,
            "q2",
            "image.png",
            "image/png",
            bytes,
            async () => ({ asset: "test-asset", read: async () => bytes, discard: async () => {} }),
          );
          const image = calls.promote(id, mount, "q2", file.ref);
          const answer = {
            status: "submitted",
            answers: [
              { fieldId: "q1", selected: ["o2"] },
              { fieldId: "q2", images: [image] },
            ],
          };
          await calls.settle(id, calls.offer(id, mount, answer, "explicit-test-confirmation"));
          return waiting;
        },
      });
      assert.equal(receipt.toolCallId, "the-only-call");
      assert.deepEqual(await bound.finish(result), [
        { type: "text", text: "q1. Color?\nSelected: Gold" },
        { type: "text", text: "Show the issue?" },
        { type: "image", mimeType: "image/png", data: bytes.toString("base64") },
      ]);
      assert.deepEqual(calls.pending(), []);
    } finally {
      bound.close();
    }
  },
);
