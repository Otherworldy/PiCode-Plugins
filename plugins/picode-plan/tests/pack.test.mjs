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
  const out = mkdtempSync(join(tmpdir(), `picode-plan-pack-${label}-`));
  scratch.push(out);
  execFileSync("python", [PACK, "--out", out], { encoding: "utf8" });
  const zip = join(out, `picode-plan-${version}.zip`);
  const sha256 = readFileSync(`${zip}.sha256`, "utf8").trim().split(/\s+/)[0];
  return { out, zip, sha256 };
}

after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("picode-plan UI CSP & packaging", () => {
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
      assert.equal(
        /(?:mermaid|viz|katex|DiagramSourcePane|codemirror)/i.test(rel),
        false,
        `CSP-unsafe or bloated chunk must not be bundled: ${rel}`,
      );
      const size = statSync(join(UI_DIR, rel)).size;
      assert.ok(
        size <= MAX_SINGLE_ASSET_BYTES,
        `asset ${rel} (${size} bytes) exceeds 8MB native-plugin-page limit`,
      );
    }
  });

  it("builds byte-identical zip archives with runtime-only allowlist and matching sha256", {
    skip: !hasPython() && "python is unavailable",
  }, () => {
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

    assert.ok(listing.includes(".picode-plugin/plugin.json"));
    assert.ok(listing.includes("package.json"));
    assert.ok(listing.includes("README.md"));
    assert.ok(listing.includes("extensions/plan.ts"));
    assert.ok(listing.includes("src/plan-state.mjs"));
    assert.ok(listing.includes("ui/index.html"));
    assert.ok(listing.some((entry) => entry.startsWith("ui/assets/") && entry.endsWith(".js")));
    assert.ok(listing.some((entry) => entry.startsWith("ui/assets/") && entry.endsWith(".css")));

    for (const forbidden of ["ui-src/", "node_modules/", "tests/", "dist/", "vite.config.ts"]) {
      assert.equal(
        listing.some((entry) => entry.startsWith(forbidden) || entry === forbidden),
        false,
        `ZIP must not include ${forbidden}`,
      );
    }
  });

  it("renders built ui/index.html inside a strict-CSP sandboxed iframe with Plannotator DecisionControl, centering, annotations, and hostAppearance sync", async (t) => {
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

    const token = "C".repeat(43);
    const instanceId = "inst-plan-csp-test";
    const mime = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".svg": "image/svg+xml",
      ".json": "application/json; charset=utf-8",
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
        `media-src 'self' ${frameOrigin} data:`,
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
    const sampleState = {
      status: "pending",
      revision: 1,
      planId: "fixture-plan-1",
      title: "CSP Verification Plan",
      markdown: [
        "# CSP Verification Plan",
        "",
        "## Overview",
        "",
        "Verify strict CSP rendering with inline math $E = mc^2$ in prose and [linked doc](./design.md).",
        "",
        "![local](./diagram.png) ![remote](https://example.invalid/pic.png)",
        "",
        "$$",
        "\\sum_{i=1}^n i",
        "$$",
        "",
        "## Architecture",
        "",
        "```mermaid",
        "flowchart TD; A-->B;",
        "```",
        "",
        "```dot",
        "digraph G { A -> B }",
        "```",
        "",
        "```ts",
        "export const ok = true;",
        "```",
        "",
      ].join("\n"),
      steps: [{ id: "s1", title: "Verify CSP", status: "in_progress" }],
      badge: "1",
      modeActive: true,
      locale: "en-US",
    };

    const hostServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="margin:0;height:100vh">
<iframe id="f" sandbox="allow-scripts" src="${iframeUrl}" style="width:100%;height:100%;border:0"></iframe>
<script>
  window.__readyOrigin = null;
  window.__calls = [];
  window.__closeEvents = [];
  window.__nextCallData = null;
  window.__port = null;
  window.__pushAppearance = (appearance) => {
    if (!window.__port) return;
    window.__port.postMessage({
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
    if (event.data?.type === "close") {
      window.__closeEvents.push({
        protocol: event.data.protocol,
        version: event.data.version,
        channel: event.data.channel,
        instanceId: event.data.instanceId,
        reason: event.data.reason,
      });
      return;
    }
    if (event.data?.type === "ready" && event.data.guiBridge && event.ports[0]) {
      window.__readyOrigin = event.origin;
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
            surfaceId: "plan-review",
            stateRevision: 1,
            state: ${JSON.stringify(sampleState)},
          });
        }
        if (msg?.type === "guiCall") {
          window.__calls.push({ method: msg.method, params: msg.params });
          const nextData = window.__nextCallData;
          window.__nextCallData = null;
          p.postMessage({
            protocol: "picode-native-plugin-page",
            version: 1,
            channel: ${JSON.stringify(token)},
            instanceId: ${JSON.stringify(instanceId)},
            type: "guiCallResult",
            requestId: msg.requestId,
            result: {
              status: "called",
              commandId: msg.requestId,
              outcome: "ok",
              ...(nextData ? { data: nextData } : {}),
            },
          });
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
      // 禁用系统代理，防止本机代理拦截 127.0.0.1 或离线样例链接返回 403 干扰 CSP 断言。
      args: ["--no-proxy-server"],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
      await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (event) => {
          window.__cspViolations.push({
            violatedDirective: event.violatedDirective,
            effectiveDirective: event.effectiveDirective,
            blockedURI: event.blockedURI,
          });
        });
      });
      const consoleErrors = [];
      const pageErrors = [];
      const failedRequests = [];
      page.on("console", (m) => {
        if (m.type() !== "error") return;
        // 忽略宿主杀毒软件（如 Kaspersky）对本机 127.0.0.1 注入的脚本报错，避免非插件代码污染断言。
        const locUrl = m.location()?.url ?? "";
        if (/kaspersky-labs\.com/i.test(locUrl)) return;
        consoleErrors.push(m.text());
      });
      page.on("pageerror", (e) => pageErrors.push(String(e)));
      page.on("requestfailed", (r) => failedRequests.push(`${r.url()} -> ${r.failure()?.errorText}`));

      await page.goto(appOrigin, { waitUntil: "networkidle" });
      const frame = page.frameLocator("#f");
      await frame.getByText("Verify strict CSP rendering").waitFor({ state: "visible", timeout: 15000 });
      await frame.getByText("flowchart TD; A-->B;").waitFor({ state: "visible", timeout: 15000 });
      await frame.getByText("digraph G { A -> B }").waitFor({ state: "visible", timeout: 15000 });
      await frame.getByText("E = mc^2").waitFor({ state: "visible", timeout: 15000 });
      await frame.getByText("\\sum_{i=1}^n i").waitFor({ state: "visible", timeout: 15000 });
      await frame.getByText("export const ok = true;").waitFor({ state: "visible", timeout: 15000 });

      const iframeHandle = page.frames().find((f) => f !== page.mainFrame());
      assert.ok(iframeHandle, "iframe must be attached");

      // 1. Verify symmetric horizontal centering of the document <article>
      const layoutMetrics = await iframeHandle.evaluate(() => {
        const main = document.querySelector("main");
        const article = document.querySelector("article");
        if (!main || !article) return null;
        const mr = main.getBoundingClientRect();
        const ar = article.getBoundingClientRect();
        return {
          leftGap: ar.left - mr.left,
          rightGap: mr.right - ar.right,
          articleWidth: ar.width,
        };
      });
      assert.ok(layoutMetrics, "<main> and <article> must render");
      assert.ok(
        Math.abs(layoutMetrics.leftGap - layoutMetrics.rightGap) <= 4,
        `expected symmetric centering, got leftGap=${layoutMetrics.leftGap}, rightGap=${layoutMetrics.rightGap}`,
      );

      // 2. Approve with the identity of the plan shown in the viewer.
      const primaryBtn = frame.locator('[data-decision-primary="true"]');
      await primaryBtn.waitFor({ state: "visible" });
      assert.match(await primaryBtn.innerText(), /Approve/);
      await primaryBtn.click();
      await page.waitForTimeout(150);

      let calls = await page.evaluate(() => window.__calls);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, "approve");
      assert.deepEqual(calls[0].params, { planId: "fixture-plan-1", revision: 1 });
      let closeEvents = await page.evaluate(() => window.__closeEvents);
      assert.equal(closeEvents.length, 1);
      assert.deepEqual(closeEvents[0], {
        protocol: "picode-native-plugin-page",
        version: 1,
        channel: token,
        instanceId,
        reason: "approved",
      });

      // 3. Add a global annotation -> primary switches to Send Feedback & caret reveals alternate decisions + composer
      await frame.getByTestId("annotations-toggle").click();
      await frame.getByTestId("add-global-comment").click();
      await frame.locator('[data-decision-note-input="true"]').fill("Please include rollback steps.");
      await frame.getByTestId("global-comment-submit").click();
      await frame.getByTestId("annotations-count").waitFor({ state: "visible" });
      assert.equal(await frame.getByTestId("annotations-count").innerText(), "1");
      assert.match(await primaryBtn.innerText(), /Send/);

      await frame.locator('[data-decision-caret="true"]').click();
      await frame.locator('[data-decision-popover="menu"]').waitFor({ state: "visible" });
      await frame.getByRole("menuitem", { name: /Send with a note/i }).waitFor({ state: "visible" });
      await frame.getByRole("menuitem", { name: /Approve with notes/i }).waitFor({ state: "visible" });
      await frame.getByRole("menuitem", { name: /Dismiss review/i }).waitFor({ state: "visible" });

      // Ensure the decision popover renders above the document <article> (no stacking-context clipping)
      const dismissMenuTopmost = await iframeHandle.evaluate(() => {
        const popover = document.querySelector('[data-decision-popover="menu"]');
        if (!popover) return false;
        const rect = popover.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 12);
        return Boolean(hit && popover.contains(hit));
      });
      assert.equal(dismissMenuTopmost, true, "DecisionControl popover must stack above Viewer card");

      // Morph popover into note composer
      await frame.getByRole("menuitem", { name: /Send with a note/i }).click();
      await frame.locator('[data-decision-popover="composer"]').waitFor({ state: "visible" });
      await frame.locator('[data-decision-popover="composer"] [data-decision-note-input="true"]').waitFor({ state: "visible" });
      await frame.locator('[data-decision-composer-back="true"]').click();
      await frame.locator('[data-decision-caret="true"]').click();

      // 4. Push hostAppearance { theme: "dark", locale: "zh-CN" } -> switches <html class="dark"> & Chinese labels cleanly
      await page.evaluate(() => window.__pushAppearance({ theme: "dark", locale: "zh-CN" }));
      await page.waitForTimeout(150);

      const htmlClassAndLang = await iframeHandle.evaluate(() => ({
        hasDark: document.documentElement.classList.contains("dark"),
        hasLight: document.documentElement.classList.contains("light"),
        lang: document.documentElement.lang,
      }));
      assert.equal(htmlClassAndLang.hasDark, true, "<html> must have dark class");
      assert.equal(htmlClassAndLang.hasLight, false, "<html> must not have light class in dark mode");
      assert.equal(htmlClassAndLang.lang, "zh-CN");
      assert.match(await primaryBtn.innerText(), /发送/);

      // 5. Simulate backend business-level rejection ({ outcome: "ok", data: { ok: false, alreadySettled: true } }):
      //    annotations MUST be preserved, an alert banner must appear, and NO close frame is posted.
      await page.evaluate(() => {
        window.__nextCallData = { ok: false, alreadySettled: true, status: "approved", revision: 1 };
      });
      await primaryBtn.click();
      await frame.getByRole("alert").waitFor({ state: "visible" });
      assert.equal(await frame.getByTestId("annotations-count").innerText(), "1");
      closeEvents = await page.evaluate(() => window.__closeEvents);
      assert.equal(closeEvents.length, 1, "rejected call must not close the review page");

      // 6. Successful Send Feedback clears annotations and posts a standard close frame
      await primaryBtn.click();
      await page.waitForTimeout(150);
      closeEvents = await page.evaluate(() => window.__closeEvents);
      assert.equal(closeEvents.length, 2);
      assert.equal(closeEvents[1].reason, "changes_requested");

      const readyOrigin = await page.evaluate(() => window.__readyOrigin);
      const cspViolations = [];
      for (const f of page.frames()) {
        const frameViolations = await f.evaluate(() => window.__cspViolations || []);
        cspViolations.push(...frameViolations);
      }
      const iframeInlineStyleTags = await iframeHandle.evaluate(
        () => document.querySelectorAll("style").length,
      );

      assert.equal(readyOrigin, "null");
      assert.equal(iframeInlineStyleTags, 0, "iframe must contain zero <style> tags");
      assert.deepEqual(cspViolations, []);
      assert.deepEqual(consoleErrors, []);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(failedRequests, []);
    } finally {
      await browser.close();
      hostServer.close();
      frameServer.close();
    }
  });
});
