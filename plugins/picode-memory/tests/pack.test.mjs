import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACK = join(ROOT, "scripts", "pack.py");
const UI_DIR = join(ROOT, "ui");
const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

const ALLOWED_ASSET_EXTENSIONS = new Set([
  ".css",
  ".gif",
  ".html",
  ".jpeg",
  ".jpg",
  ".js",
  ".json",
  ".mjs",
  ".png",
  ".svg",
  ".webp",
  ".woff2",
]);
const MAX_SINGLE_ASSET_BYTES = 8 * 1024 * 1024;

function hasPython() {
  try {
    execFileSync("python", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, base));
    else out.push(full.slice(base.length + 1).replace(/\\/g, "/"));
  }
  return out;
}

const scratch = [];
function packInto(label) {
  const out = mkdtempSync(join(tmpdir(), `picode-memory-pack-${label}-`));
  scratch.push(out);
  execFileSync("python", [PACK, "--out", out], { encoding: "utf8" });
  const zip = join(out, `picode-memory-${version}.zip`);
  const sha256 = readFileSync(`${zip}.sha256`, "utf8").trim().split(/\s+/)[0];
  return { out, zip, sha256 };
}

after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("picode-memory UI CSP & packaging", () => {
  it("built ui/index.html has zero inline scripts, zero inline styles, and only allowed local assets", () => {
    const htmlPath = join(UI_DIR, "index.html");
    assert.ok(existsSync(htmlPath), "ui/index.html must exist (run npm run build)");
    const html = readFileSync(htmlPath, "utf8");

    assert.equal(/<style\b/i.test(html), false, "ui/index.html must not contain <style> tags");
    const scriptMatches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptMatches.length >= 1, "ui/index.html must reference built module script");
    for (const match of scriptMatches) {
      assert.match(match[1], /\bsrc="\.\/assets\//i, "scripts must load from local ./assets/");
      assert.equal(match[2].trim(), "", "inline <script> bodies are forbidden under CSP");
    }
    assert.equal(/https?:\/\//i.test(html), false, "ui/index.html must not reference external URLs");

    const files = walkFiles(UI_DIR);
    assert.ok(files.includes("index.html"));
    for (const rel of files) {
      const ext = extname(rel).toLowerCase();
      assert.ok(ALLOWED_ASSET_EXTENSIONS.has(ext), `disallowed asset extension: ${rel}`);
      const size = statSync(join(UI_DIR, rel)).size;
      assert.ok(size <= MAX_SINGLE_ASSET_BYTES, `asset ${rel} exceeds 8MB limit`);
    }
  });

  it(
    "builds byte-identical zip archives with runtime-only allowlist and matching sha256",
    { skip: !hasPython() && "python is unavailable" },
    () => {
      const first = packInto("a");
      const second = packInto("b");
      assert.ok(existsSync(first.zip));
      assert.equal(first.sha256, second.sha256);
      assert.equal(first.sha256, createHash("sha256").update(readFileSync(first.zip)).digest("hex"));

      const listing = execFileSync(
        "python",
        [
          "-c",
          "import sys, zipfile; print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))",
          first.zip,
        ],
        { encoding: "utf8" },
      )
        .trim()
        .split(/\r?\n/);

      for (const expected of [
        ".picode-plugin/plugin.json",
        "package.json",
        "README.md",
        "extensions/memory.ts",
        "runner/index.mjs",
        "runner/workspace-io.mjs",
        "runner/preview-store.mjs",
        "src/memory-plan.mjs",
        "src/memory-format.mjs",
        "src/memory-extraction.mjs",
        "src/legacy-config.mjs",
        "ui/index.html",
      ]) {
        assert.ok(listing.includes(expected), `missing ${expected}`);
      }
      for (const forbidden of ["ui-src/", "node_modules/", "tests/", "dist/", "vite.config.ts"]) {
        assert.equal(
          listing.some((entry) => entry.startsWith(forbidden) || entry === forbidden),
          false,
          `ZIP must not include ${forbidden}`,
        );
      }
    },
  );

  it("renders built ui/index.html under strict CSP sandbox and exercises search, CRUD, config, Consolidate Preview/Conflict/Confirm, and zh-CN/dark sync", async (t) => {
    const zcodeUiPkg = [
      process.env.PICODE_REPO_ROOT
        ? resolve(process.env.PICODE_REPO_ROOT, "packages/ui/package.json")
        : "",
      resolve(ROOT, "../../../ZCode/packages/ui/package.json"),
      resolve(ROOT, "../../ZCode/packages/ui/package.json"),
    ].find((candidate) => candidate && existsSync(candidate)) ?? "";
    const chromePath = "C:/Program Files/Google/Chrome/Application/chrome.exe";
    if (!existsSync(zcodeUiPkg) || !existsSync(chromePath)) {
      t.skip("Playwright/Chrome browser environment not available");
      return;
    }
    const requireFromZcode = createRequire(zcodeUiPkg);
    let chromium;
    try {
      ({ chromium } = requireFromZcode("playwright-core"));
    } catch {
      t.skip("playwright-core unavailable");
      return;
    }

    const token = "M".repeat(43);
    const instanceId = "inst-mem-csp-test";
    const mime = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
    };

    let appOrigin = "";
    const frameServer = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      const prefix = `/page/1/${instanceId}/${token}/ui/`;
      if (!urlPath.startsWith(prefix)) return res.writeHead(404).end();
      const filePath = join(UI_DIR, urlPath.slice(prefix.length));
      if (!existsSync(filePath)) return res.writeHead(404).end();
      const frameOrigin = `http://127.0.0.1:${frameServer.address().port}`;
      const csp = [
        "default-src 'none'",
        `script-src 'self' ${frameOrigin}`,
        `style-src 'self' ${frameOrigin}`,
        `img-src 'self' ${frameOrigin} data:`,
        `font-src 'self' ${frameOrigin} data:`,
        "connect-src 'none'",
        "frame-src 'none'",
        "child-src 'none'",
        "worker-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        `frame-ancestors ${appOrigin}`,
      ].join("; ");
      res.writeHead(200, {
        "Content-Type": mime[extname(filePath)] || "application/octet-stream",
        "Content-Security-Policy": csp,
        "Access-Control-Allow-Origin": "null",
      });
      res.end(readFileSync(filePath));
    });
    await new Promise((r) => frameServer.listen(0, "127.0.0.1", r));

    const frameOrigin = `http://127.0.0.1:${frameServer.address().port}`;
    const iframeUrl = `${frameOrigin}/page/1/${instanceId}/${token}/ui/index.html`;
    const seedItems = [
      {
        fileName: "build-rules.md",
        path: ".pi/memory/build-rules.md",
        content: "---\nname: Build Rules\ndescription: Always run pnpm typecheck\ncategory: project\ntype: constraint\nsource: user\nconfirmed: true\nlastConfirmed: 2026-11-26\n---\nRun pnpm typecheck.\n",
        sha256: "a".repeat(64),
        bytes: 140,
        mtimeMs: Date.UTC(2026, 10, 26),
        frontmatter: {
          name: "Build Rules",
          description: "Always run pnpm typecheck",
          category: "project",
          type: "constraint",
          source: "user",
          confirmed: true,
          lastConfirmed: "2026-11-26",
        },
        expiry: { expired: false, daysIdle: 0 },
      },
      {
        fileName: "old-note.md",
        path: ".pi/memory/old-note.md",
        content: "---\nname: Old Note\ndescription: Obsolete port note\ncategory: protocol\ntype: fact\nsource: assistant\nconfirmed: false\nlastConfirmed: 2025-01-01\n---\nOld port\n",
        sha256: "b".repeat(64),
        bytes: 120,
        mtimeMs: Date.UTC(2025, 0, 1),
        frontmatter: {
          name: "Old Note",
          description: "Obsolete port note",
          category: "protocol",
          type: "fact",
          source: "assistant",
          confirmed: false,
          lastConfirmed: "2025-01-01",
        },
        expiry: { expired: true, reason: "idle", daysIdle: 300 },
      },
    ];

    const hostServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="margin:0;height:100vh">
<iframe id="f" sandbox="allow-scripts" src="${iframeUrl}" style="width:100%;height:100%;border:0"></iframe>
<script>
  window.__calls = [];
  window.__items = ${JSON.stringify(seedItems).replace(/</g, "\\u003c")};
  window.__config = {
    values: { enabled: true, autoExtract: true, extractModel: "glm/glm-4.5-air", expiryDays: 90 },
    sources: { enabled: "workspace", autoExtract: "default", extractModel: "user", expiryDays: "default" }
  };
  window.__consolidateConflictOnce = true;
  window.__port = null;
  window.__pushAppearance = (appearance) => {
    window.__port?.postMessage({
      protocol: "picode-native-plugin-page",
      version: 1,
      channel: ${JSON.stringify(token)},
      instanceId: ${JSON.stringify(instanceId)},
      type: "hostAppearance",
      theme: appearance.theme,
      locale: appearance.locale,
    });
  };
  window.addEventListener("message", (event) => {
    const f = document.getElementById("f");
    if (event.source !== f.contentWindow) return;
    if (event.data?.type === "ready" && event.data.guiBridge && event.ports[0]) {
      const p = event.ports[0];
      window.__port = p;
      p.onmessage = (pe) => {
        const msg = pe.data;
        if (msg?.type === "guiSubscribe") {
          p.postMessage({
            protocol: "picode-native-plugin-page",
            version: 1,
            channel: ${JSON.stringify(token)},
            instanceId: ${JSON.stringify(instanceId)},
            type: "hostAppearance",
            theme: "light",
            locale: "en-US",
          });
          p.postMessage({
            protocol: "picode-native-plugin-page",
            version: 1,
            channel: ${JSON.stringify(token)},
            instanceId: ${JSON.stringify(instanceId)},
            type: "guiState",
            surfaceId: "memory-pane",
            stateRevision: 1,
            state: null,
          });
        }
        if (msg?.type === "guiCall") {
          window.__calls.push({ method: msg.method, params: msg.params });
          let data = {};
          if (msg.method === "loadConfig") data = window.__config;
          else if (msg.method === "listModels") data = { models: [{ providerId: "glm", modelId: "glm-4.5-air", name: "GLM 4.5 Air" }] };
          else if (msg.method === "importLegacyConfig") data = { imported: false, importedKeys: [] };
          else if (msg.method === "listMemories") data = { items: window.__items, complete: !window.__partial };
          else if (msg.method === "saveConfig") {
            Object.assign(window.__config.values, msg.params?.set || {});
            data = { ok: true };
          } else if (msg.method === "saveMemory") {
            const name = msg.params.fileName.endsWith(".md") ? msg.params.fileName : msg.params.fileName + ".md";
            window.__items = window.__items.filter((i) => i.fileName !== name);
            window.__items.push({
              fileName: name,
              path: ".pi/memory/" + name,
              content: msg.params.content,
              sha256: "c".repeat(64),
              bytes: msg.params.content.length,
              mtimeMs: Date.now(),
              frontmatter: { name, category: "project", type: "fact", source: "user", confirmed: true, lastConfirmed: "2026-11-26" },
              expiry: { expired: false, daysIdle: 0 },
            });
            data = { status: "ok", fileName: name };
          } else if (msg.method === "consolidateDetail") {
            data = { pages: 2, page: msg.params.page, before: msg.params.page ? "second page text" : "Old port", after: "" };
          } else if (msg.method === "consolidateStatus") data = { status: "none" };
          p.postMessage({
            protocol: "picode-native-plugin-page",
            version: 1,
            channel: ${JSON.stringify(token)},
            instanceId: ${JSON.stringify(instanceId)},
            type: "guiCallResult",
            requestId: msg.requestId,
            result: { status: "called", commandId: msg.requestId, outcome: "ok", data },
          });
        }
        if (msg?.type === "guiStartJob") {
          window.__calls.push({ method: msg.method, params: msg.params });
          p.postMessage({
            protocol: "picode-native-plugin-page",
            version: 1,
            channel: ${JSON.stringify(token)},
            instanceId: ${JSON.stringify(instanceId)},
            type: "guiJobResult",
            requestId: msg.requestId,
            result: {
              status: "jobState",
              job: { jobId: "job:1", pluginId: "picode-memory", method: msg.method, status: "running", updatedAt: 1 },
            },
          });
          const itemPath = ".pi/memory/old-note.md";
          let result = {
            status: "preview", previewId: "draft-" + msg.requestId, skipped: [],
            summary: { additions: 0, updates: 0, deletions: 0, archives: 1 },
            changes: [{ kind: "archive", path: itemPath, fileName: "old-note.md", reason: "idle" }]
          };
          if (msg.method === "consolidateApply") {
            if (window.__consolidateConflictOnce) {
              window.__consolidateConflictOnce = false;
              result = { status: "review", outcomes: [{ path: itemPath, state: "conflict" }] };
            } else {
              window.__items = window.__items.filter(i => i.fileName !== "old-note.md");
              result = { status: "ok", appliedCount: 2 };
            }
          }
          setTimeout(() => {
            p.postMessage({
              protocol: "picode-native-plugin-page",
              version: 1,
              channel: ${JSON.stringify(token)},
              instanceId: ${JSON.stringify(instanceId)},
              type: "guiJobUpdated",
              job: {
                jobId: "job:1",
                pluginId: "picode-memory",
                method: msg.method,
                status: "completed",
                updatedAt: 2,
                data: result,
              },
            });
          }, 30);
        }
      };
      p.start();
    }
  });
</script></body></html>`);
    });
    await new Promise((r) => hostServer.listen(0, "127.0.0.1", r));
    appOrigin = `http://127.0.0.1:${hostServer.address().port}`;

    const browser = await chromium.launch({
      headless: true,
      executablePath: chromePath,
      args: ["--no-proxy-server"],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 520, height: 820 } });
      await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (event) => {
          window.__cspViolations.push({
            violatedDirective: event.violatedDirective,
            blockedURI: event.blockedURI,
          });
        });
      });
      const consoleErrors = [];
      const pageErrors = [];
      page.on("console", (m) => {
        if (m.type() !== "error") return;
        // 忽略宿主杀毒软件（如 Kaspersky）对本机 127.0.0.1 注入的脚本报错，避免非插件代码污染断言。
        const locUrl = m.location()?.url ?? "";
        if (/kaspersky-labs\.com/i.test(locUrl)) return;
        consoleErrors.push(m.text());
      });
      page.on("pageerror", (e) => pageErrors.push(String(e)));

      await page.goto(appOrigin, { waitUntil: "networkidle" });
      const frame = page.frameLocator("#f");
      await frame.getByTestId("memory-item-build-rules.md").waitFor({ state: "visible", timeout: 15000 });
      await frame.getByTestId("memory-item-old-note.md").waitFor({ state: "visible", timeout: 15000 });

      // 1. Category filter & search
      await frame.getByTestId("memory-cat-protocol").click();
      await frame.getByTestId("memory-item-old-note.md").waitFor({ state: "visible" });
      assert.equal(await frame.getByTestId("memory-item-build-rules.md").count(), 0);
      await frame.getByTestId("memory-cat-all").click();
      await frame.getByTestId("memory-search-input").fill("typecheck");
      assert.equal(await frame.getByTestId("memory-item-build-rules.md").count(), 1);
      assert.equal(await frame.getByTestId("memory-item-old-note.md").count(), 0);
      await frame.getByTestId("memory-search-input").fill("");

      // 2. Settings drawer + hostAppearance zh-CN dark mode
      await frame.getByTestId("memory-settings-toggle").click();
      await frame.getByTestId("memory-settings-panel").waitFor({ state: "visible" });
      await page.evaluate(() => window.__pushAppearance({ theme: "dark", locale: "zh-CN" }));
      await frame.getByText("启用项目记忆").waitFor({ state: "visible" });

      // 3. Consolidate preview -> conflict -> re-preview -> confirm apply
      await frame.getByTestId("memory-consolidate-btn").click();
      await frame.getByTestId("memory-consolidate-preview").waitFor({ state: "visible" });
      await frame.getByTestId("memory-consolidate-change-old-note.md").getByRole("button").click();
      await frame.getByText("Old port", { exact: true }).waitFor();
      await frame.getByRole("button", { name: "下一页" }).click();
      await frame.getByText("second page text", { exact: true }).waitFor();
      await frame.getByTestId("memory-consolidate-confirm").click();
      await frame.getByTestId("memory-consolidate-conflict").waitFor({ state: "visible" });

      // Re-run preview and confirm
      await frame.getByTestId("memory-consolidate-btn").click();
      await frame.getByTestId("memory-consolidate-confirm").waitFor({ state: "visible" });
      await frame.getByTestId("memory-consolidate-confirm").click();
      await frame.getByTestId("memory-item-old-note.md").waitFor({ state: "detached" });
      const confirms = await page.evaluate(() => window.__calls.filter(c => c.method === "consolidateApply"));
      assert.equal(confirms.length, 2);
      for (const c of confirms) assert.deepEqual(Object.keys(c.params), ["previewId"]);

      // 4. Create new memory note
      await frame.getByTestId("memory-new-btn").click();
      await frame.getByTestId("memory-editor-filename").fill("new-tip");
      await frame.getByTestId("memory-editor-content").fill("---\nname: New Tip\n---\nRemember this\n");
      await frame.getByTestId("memory-editor-save").click();
      await frame.getByTestId("memory-detail").waitFor({ state: "visible" });

      const iframeHandle = page.frames().find((f) => f !== page.mainFrame());
      const cspViolations = [];
      for (const f of page.frames()) {
        cspViolations.push(...(await f.evaluate(() => window.__cspViolations || [])));
      }
      assert.equal(await iframeHandle.evaluate(() => document.querySelectorAll("style").length), 0);
      assert.deepEqual(cspViolations, []);
      assert.deepEqual(consoleErrors, []);
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser.close();
      hostServer.close();
      frameServer.close();
    }
  });
});
