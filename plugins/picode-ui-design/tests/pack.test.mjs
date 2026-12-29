import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { chromium } from "playwright-core";
import { bundleUiDesignPrototype } from "../src/ui-design-bundle.mjs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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

function browserExecutable(t) {
  const override = process.env.PICODE_BROWSER_EXECUTABLE_PATH;
  const candidates = override ? [override] : [
    chromium.executablePath(),
    ...(process.platform === "win32" ? [join(process.env.PROGRAMFILES || "C:/Program Files", "Google/Chrome/Application/chrome.exe")] : []),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome",
  ];
  const found = candidates.find(p => existsSync(p));
  if (found) return found;
  const message = "Install Chromium with npx playwright-core install chromium or set PICODE_BROWSER_EXECUTABLE_PATH";
  if (override || process.env.CI === "true" || process.env.PICODE_REQUIRE_BROWSER === "1") throw new Error(message);
  t.skip(message);
  return null;
}

const scratch = [];
function packInto(label) {
  const out = mkdtempSync(join(tmpdir(), `picode-ui-design-pack-${label}-`));
  scratch.push(out);
  execFileSync("python", [PACK, "--out", out], { encoding: "utf8" });
  const zip = join(out, `picode-ui-design-${version}.zip`);
  const sha256 = readFileSync(`${zip}.sha256`, "utf8").trim().split(/\s+/)[0];
  return { out, zip, sha256 };
}

after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("picode-ui-design UI CSP & packaging", () => {
  it("built ui/index.html has zero inline scripts, zero inline styles, bridge-script asset, and only allowed local assets", () => {
    const htmlPath = join(UI_DIR, "index.html");
    const bridgeAssetPath = join(UI_DIR, "bridge-script.asset.js");
    assert.ok(existsSync(htmlPath), "ui/index.html must exist (run npm run build:ui)");
    assert.ok(existsSync(bridgeAssetPath), "ui/bridge-script.asset.js must exist");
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
    assert.ok(files.includes("bridge-script.asset.js"));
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
    assert.equal(readFileSync(`${first.zip}.sha256`, "utf8"), `${first.sha256}  picode-ui-design-${version}.zip\n`);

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
    assert.ok(listing.includes("extensions/ui-design.ts"));
    assert.ok(listing.includes("src/ui-design-state.mjs"));
    assert.ok(listing.includes("src/ui-design-bundle.mjs"));
    assert.ok(listing.includes("ui/index.html"));
    assert.ok(listing.includes("ui/bridge-script.asset.js"));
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

  it("imports the built-in UI design prompt from the packaged src directory", {
    skip: !hasPython() && "python is unavailable",
  }, async () => {
    const { out, zip, sha256 } = packInto("prompts");
    const catalogue = JSON.parse(readFileSync(join(out, "marketplace.json"), "utf8"));
    const plugin = catalogue.plugins.find(({ name }) => name === "picode-ui-design");
    assert.equal(plugin.version, version);
    assert.equal(plugin.source.sha256, sha256);
    assert.equal(new URL(plugin.source.url).pathname, `/picode-ui-design-${version}.zip`);
    execFileSync("python", [
      "-c",
      [
        "import sys, zipfile",
        "with zipfile.ZipFile(sys.argv[1]) as archive:",
        "    archive.extractall(sys.argv[2])",
      ].join("\n"),
      zip,
      out,
    ]);

    const packaged = await import(pathToFileURL(join(out, "src", "prompts", "index.mjs")).href);
    const local = await import("../src/prompts/index.mjs");
    assert.equal(typeof packaged.UI_DESIGN_SYSTEM_PROMPT, "string");
    const manifest = JSON.parse(readFileSync(join(out, ".picode-plugin/plugin.json"), "utf8"));
    assert.equal(manifest.version, version);
    const marker = `[${manifest.name}@${manifest.version} design-guidance]`;
    assert.equal(packaged.UI_DESIGN_SYSTEM_PROMPT.split("\n", 1)[0], marker);
    assert.equal(packaged.UI_DESIGN_SYSTEM_PROMPT, local.UI_DESIGN_SYSTEM_PROMPT);
  });

  it("renders inside strict-CSP nested iframes with offline preview, annotations, plannotator-frame-gone recovery, and approval", async (t) => {
    const chromePath = browserExecutable(t);
    if (!chromePath) return;

    const token = "C".repeat(43);
    const bridgeToken = "B".repeat(43);
    const instanceId = "inst-ui-design-csp-test";
    const mime = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".svg": "image/svg+xml",
      ".json": "application/json; charset=utf-8",
    };

    const previewDocs = new Map();
    const goneTokens = new Set();
    let previewSeq = 0;

    let appOrigin = "";
    let previewOrigin = "";

    const previewServer = http.createServer((req, res) => {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      if (parsed.pathname === "/preview/gone.js") {
        res.writeHead(200, {
          "Content-Type": "text/javascript; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'",
          "Cross-Origin-Resource-Policy": "cross-origin",
        });
        res.end('try{window.parent.postMessage({type:"plannotator-frame-gone"},"*");}catch{}\n');
        return;
      }
      const match = parsed.pathname.match(
        /^\/preview\/window-1\/1\/([^/]+)\/([^/]+)\/(doc|bridge\.js)$/,
      );
      if (!match || decodeURIComponent(match[1]) !== instanceId) {
        return res.writeHead(404).end();
      }
      const reqToken = decodeURIComponent(match[2]);
      const asset = match[3];
      if (asset === "bridge.js") {
        if (reqToken !== bridgeToken) return res.writeHead(404).end();
        res.writeHead(200, {
          "Content-Type": "text/javascript; charset=utf-8",
          "Cross-Origin-Resource-Policy": "cross-origin",
          "Cache-Control": "no-store",
        });
        res.end(readFileSync(join(UI_DIR, "bridge-script.asset.js")));
        return;
      }
      const previewCsp = [
        "sandbox allow-scripts allow-modals",
        "default-src 'none'",
        `script-src 'unsafe-inline' ${previewOrigin} data: blob:`,
        "style-src 'unsafe-inline' data:",
        "img-src data: blob:",
        "font-src data:",
        "media-src data: blob:",
        "connect-src 'none'",
        "worker-src 'none'",
        "frame-src 'none'",
        "child-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
      ].join("; ");
      if (goneTokens.has(reqToken)) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": `default-src 'none'; script-src ${previewOrigin}; object-src 'none'; base-uri 'none'`,
          "Cache-Control": "no-store",
        });
        res.end('<!doctype html><meta charset="utf-8"><script src="/preview/gone.js"></script>');
        return;
      }
      const docHtml = previewDocs.get(reqToken);
      if (!docHtml) return res.writeHead(404).end();
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": previewCsp,
        "Cache-Control": "no-store",
      });
      res.end(docHtml);
    });
    await new Promise((r) => previewServer.listen(0, "127.0.0.1", r));
    previewOrigin = `http://127.0.0.1:${previewServer.address().port}`;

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
        `frame-src ${previewOrigin}`,
        `child-src ${previewOrigin}`,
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
    const heroSource = `<!doctype html>
<html>
<head>
<style>
  body { font-family: sans-serif; padding: 24px; background: #101218; color: #f4f4f6; }
  .hero { padding: 16px; border: 1px solid #334; border-radius: 10px; }
  #cta-btn { padding: 8px 14px; border-radius: 6px; background: #2563eb; color: #fff; border: 0; }
</style>
</head>
<body>
  <section class="hero">
    <h1 id="hero-title">Offline Design Prototype</h1>
    <p id="hero-desc">Self-contained prototype content for annotation.</p>
    <button id="cta-btn" type="button">Launch Demo</button>
    <a href="settings.html?view=full#settings-title">Settings</a>
    <!-- runtime-policy-probe -->
  </section>
  <script>
    document.getElementById("cta-btn").addEventListener("click", function () {
      this.textContent = "Clicked!";
    });
  </script>
</body>
</html>`;

    const settingsSource = `<!doctype html>
<html>
<head>
<style>
  body { font-family: sans-serif; padding: 24px; background: #101218; color: #f4f4f6; }
</style>
</head>
<body>
  <h2 id="settings-title">Settings Page</h2>
  <button id="save">Save</button><span id="query"></span>
  <svg width="32" height="32"><use id="sprite-icon" href="icons.svg#square"></use></svg>
  <img id="responsive-icon" srcset="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw== 1x" alt="">
  <a id="back-link" href="hero.html">Back to hero</a>
</body>
</html>`;

    // Exercise real bundled pages, not a handwritten approximation of the inliner.
    const ws = mkdtempSync(join(tmpdir(), "picode-browser-prototype-"));
    scratch.push(ws);
    mkdirSync(join(ws, "designs"));
    writeFileSync(join(ws, "designs/hero.html"), heroSource);
    writeFileSync(join(ws, "designs/settings.html"), settingsSource.replace("<head>", '<head><script defer src="settings.js"></script>'));
    writeFileSync(join(ws, "designs/settings.js"), 'document.querySelector("#save").onclick = e => { e.target.textContent = "Saved"; }; document.querySelector("#query").textContent = location.search + location.hash;');
    writeFileSync(join(ws, "designs/icons.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="square" viewBox="0 0 16 16"><rect width="16" height="16"/></symbol></svg>');
    const bundled = await bundleUiDesignPrototype({ cwd: ws, entryPath: "designs/hero.html" });
    assert.equal(bundled.pages.length, 2);
    // A runtime network attempt must still be blocked independently of submit-time checks.
    const sampleHtml = bundled.pages[0].html.replace("<!-- runtime-policy-probe -->", '<img id="blocked-remote" src="https://example.invalid/blocked.png">');
    const sampleHtmlSettings = bundled.pages[1].html;
    const sampleState = {
      status: "pending",
      revision: 1,
      reviewKey: "hero-review-1",
      filePath: "designs/hero.html",
      title: "Hero Redesign",
      summary: "Initial draft",
      pages: [
        { path: "designs/hero.html", title: "Hero Redesign" },
        { path: "designs/settings.html", title: "Settings" },
      ],
      pageCount: 2,
      hasPrototype: true,
      badge: "1",
      modeActive: true,
      locale: "en-US",
    };

    const directory = { ...sampleState, pages: sampleState.pages.slice(0, 1) };
    const hostServer = http.createServer((req, res) => {
      if ((req.url || "/").startsWith("/register-preview")) {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          previewSeq += 1;
          const pToken = `P-${previewSeq}-${"R".repeat(32)}`;
          if (previewSeq === 1) {
            goneTokens.add(pToken);
          } else {
            previewDocs.set(pToken, body.html);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              previewUrl: `${previewOrigin}/preview/window-1/1/${instanceId}/${pToken}/doc`,
              bridgeScriptUrl: `${previewOrigin}/preview/window-1/1/${instanceId}/${bridgeToken}/bridge.js`,
            }),
          );
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="margin:0;height:100vh">
<iframe id="f" sandbox="allow-scripts" src="${iframeUrl}" style="width:100%;height:100%;border:0"></iframe>
<script>
  window.__calls = [];
  window.__drafts = {};
  window.__failExit = false;
  window.__closeEvents = [];
  window.__registerCount = 0;
  window.__port = null;
  window.__sendPreviewConfig = true;
  window.__stateRevision = 0;
  window.__snapshotReads = 0;
  window.__pushState = (st, snapshot = false) => {
    window.__port?.postMessage({
      protocol: "picode-native-plugin-page",
      version: 1,
      channel: ${JSON.stringify(token)},
      instanceId: ${JSON.stringify(instanceId)},
      type: "guiState",
      surfaceId: "ui-design-review",
      stateRevision: ++window.__stateRevision,
      state: st,
      ...(snapshot ? { streams: [] } : {}),
    });
  };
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
    if (event.data?.type === "close") {
      window.__closeEvents.push(event.data);
      return;
    }
    if (event.data?.type === "ready" && event.data.guiBridge && event.ports[0]) {
      const p = event.ports[0];
      window.__port = p;
      if (window.__dropReviewPort) { p.close(); return; }
      p.onmessage = async (pe) => {
        const msg = pe.data;
        if (msg?.type === "guiSubscribe") {
          p.postMessage({
            protocol: "picode-native-plugin-page",
            version: 1,
            channel: ${JSON.stringify(token)},
            instanceId: ${JSON.stringify(instanceId)},
            type: "hostAppearance",
            theme: "dark",
            locale: "en-US",
          });
          if (window.__sendPreviewConfig) {
            p.postMessage({
              protocol: "picode-native-plugin-page",
              version: 1,
              channel: ${JSON.stringify(token)},
              instanceId: ${JSON.stringify(instanceId)},
              type: "guiPreviewConfig",
              available: true,
              bridgeScriptUrl: ${JSON.stringify(`${previewOrigin}/preview/window-1/1/${instanceId}/${bridgeToken}/bridge.js`)},
            });
          }
          // The toolbar received the submission before the side pane mounted; the
          // newly subscribed pane has no cached surface snapshot. No new submit follows.
          window.__pushState(null, true);
        }
        if (msg?.type === "guiRegisterHtmlPreview") {
          window.__registerCount += 1;
          const resp = await fetch("/register-preview", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ html: msg.html }),
          });
          const data = await resp.json();
          p.postMessage({
            protocol: "picode-native-plugin-page",
            version: 1,
            channel: ${JSON.stringify(token)},
            instanceId: ${JSON.stringify(instanceId)},
            type: "guiRegisterHtmlPreviewResult",
            requestId: msg.requestId,
            ok: true,
            previewUrl: data.previewUrl,
            bridgeScriptUrl: data.bridgeScriptUrl,
          });
        }
        if (msg?.type === "guiCall") {
          // MessagePort preserves undefined properties; PiCode's JSON validator rejects them.
          const hasUndefined = value => value === undefined || (value !== null && typeof value === "object" && Object.values(value).some(hasUndefined));
          if (msg.params && hasUndefined(msg.params)) {
            window.__invalidGuiCall = msg.method;
            p.postMessage({ ...msg, type: "guiCallResult", result: { outcome: "error", code: "call_failed" } });
            return;
          }
          if (msg.method === "getReviewState") {
            window.__snapshotReads++;
            p.postMessage({ ...msg, type: "guiCallResult", result: { status: "called", commandId: msg.requestId, outcome: "ok", data: ${JSON.stringify(directory).replace(/</g, "\\u003c")} } });
            return;
          }
          if (msg.method === "getPages") {
            p.postMessage({ ...msg, type: "guiCallResult", result: { outcome: "ok", data: { ok: true, pages: ${JSON.stringify(sampleState.pages)}.slice(msg.params.offset) } } });
            return;
          }
          if (msg.method === "saveDraft" || msg.method === "getDrafts") {
            if (msg.method === window.__failDraftMethod) {
              p.postMessage({ ...msg, type: "guiCallResult", result: { outcome: "error", code: "call_failed" } });
              return;
            }
            if (msg.method === "getDrafts" && window.__draftGate) await window.__draftGate;
            if (msg.method === "saveDraft") {
              if (msg.params.draft) window.__drafts[msg.params.path] = msg.params.draft;
              else delete window.__drafts[msg.params.path];
            }
            p.postMessage({ ...msg, type: "guiCallResult", result: { outcome: "ok", data: { ok: true, pages: window.__drafts } } });
            return;
          }
          if (msg.method === "getPage") {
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
                data: {
                  ok: true,
                  revision: msg.params?.revision,
                  path: msg.params?.path,
                  html: ${JSON.stringify({ hero: sampleHtml, settings: sampleHtmlSettings }).replace(/</g, "\\u003c")}[String(msg.params?.path || "").endsWith("settings.html") ? "settings" : "hero"],
                },
              },
            });
            return;
          }
          window.__calls.push({ method: msg.method, params: msg.params });
          if (["approve", "requestChanges", "dismiss"].includes(msg.method)) window.__drafts = {};
          if (msg.method === "approve" && window.__failExit) {
            window.__failExit = false;
            window.__pushState({ ...${JSON.stringify(sampleState)}, revision: 2, reviewKey: "hero-review-2", status: "approved", exitPending: true });
            p.postMessage({ ...msg, type: "guiCallResult", result: { outcome: "ok", data: { ok: false, code: "mode_exit_failed" } } });
            return;
          }
          p.postMessage({
            protocol: "picode-native-plugin-page",
            version: 1,
            channel: ${JSON.stringify(token)},
            instanceId: ${JSON.stringify(instanceId)},
            type: "guiCallResult",
            requestId: msg.requestId,
            result: { status: "called", commandId: msg.requestId, outcome: "ok", data: { ok: true } },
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

    const browser = await chromium.launch({ headless: true, executablePath: chromePath });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      page.setDefaultTimeout(8000);
      const pageErrors = [];
      const completedExternal = [];
      const blockedExternal = [];
      page.on("console", (m) => {
        if (m.type() === "error" && !m.text().includes("https://example.invalid/blocked.png")) {
          console.error(`[chrome console.${m.type()}]`, m.text());
        }
      });
      page.on("pageerror", (e) => {
        pageErrors.push(String(e));
      });
      page.on("requestfinished", (req) => {
        if (req.url().includes("example.invalid")) completedExternal.push(req.url());
      });
      page.on("requestfailed", (r) => {
        if (r.url().includes("example.invalid")) {
          blockedExternal.push({ url: r.url(), errorText: r.failure()?.errorText });
        }
      });
      await page.addInitScript(() => {
        window.addEventListener("securitypolicyviolation", (event) => {
          window.__outerViolations = window.__outerViolations || [];
          window.__outerViolations.push({
            directive: event.violatedDirective,
            blockedURI: event.blockedURI,
          });
        });
      });

      await page.goto(appOrigin, { waitUntil: "networkidle" });
      const outerFrame = page.frameLocator("#f");

      // Wait for plannotator-frame-gone recovery (first register returned gone, second returned live doc)
      await outerFrame.locator('[data-testid="prototype-viewport-frame"]').waitFor({
        state: "visible",
        timeout: 15000,
      });

      const previewFrame = outerFrame
        .locator('[data-testid="prototype-viewport-frame"] iframe')
        .contentFrame();
      await previewFrame.getByText("Offline Design Prototype").waitFor({
        state: "visible",
        timeout: 15000,
      });

      assert.equal(await page.evaluate(() => window.__snapshotReads), 1);
      const registerCount = await page.evaluate(() => window.__registerCount);
      assert.ok(registerCount >= 2, `expected plannotator-frame-gone re-register (>=2), got ${registerCount}`);
      assert.deepEqual(completedExternal, [], "offline preview must not complete external requests");
      assert.ok(
        blockedExternal.length >= 1 && blockedExternal.every((r) => r.errorText === "csp"),
        `expected external image to be blocked by CSP, got ${JSON.stringify(blockedExternal)}`,
      );
      const naturalWidth = await previewFrame.locator("#blocked-remote").evaluate((el) => el.naturalWidth);
      assert.equal(naturalWidth, 0);

      // Multi-page prototypes: the switcher lists every reviewed page.
      const pageSwitcher = outerFrame.getByTestId("page-switcher");
      await pageSwitcher.waitFor({ state: "visible", timeout: 5000 });
      assert.deepEqual(
        await pageSwitcher.locator("option").allTextContents(),
        ["Hero Redesign", "Settings"],
      );
      const decision = outerFrame.getByTestId("review-decision");
      const expectDecision = async (name) => {
        await decision.getByText(name, { exact: true }).waitFor();
        assert.equal(await outerFrame.getByRole("button", { name: /^(Finish|Send back|完成|打回)$/ }).count(), 1);
      };
      await expectDecision("Finish");
      const originalButton = await decision.elementHandle();
      await outerFrame.getByTestId("annotations-toggle").click();
      await outerFrame.getByTestId("add-global-comment").click();
      const commentInput = outerFrame.locator('[data-testid="annotations-sidebar"] textarea');
      const largeNote = "注".repeat(22_000);
      await commentInput.fill(largeNote);
      await outerFrame.getByRole("alert").getByText(/64 KiB save limit/).waitFor();
      assert.equal(await commentInput.inputValue(), largeNote, "oversized text must remain editable");
      await commentInput.fill("A text-only correction");
      await outerFrame.getByRole("alert").waitFor({ state: "hidden" });
      await expectDecision("Finish"); // an unfinished draft is not an added annotation
      assert.match(await outerFrame.locator("#draft-choice-hint").innerText(), /Finish will discard the draft/);
      await outerFrame.getByTestId("global-comment-submit").click();
      await expectDecision("Send back");
      assert.ok(await decision.evaluate((button, original) => button === original, originalButton));
      await originalButton.dispose();
      await outerFrame.getByRole("button", { name: "Clear this page’s annotations" }).click();
      await expectDecision("Finish");
      assert.deepEqual(await page.evaluate(() => window.__calls), []);
      await outerFrame.getByRole("button", { name: "Close panel" }).click();

      // Interact mode follows links, keeps the query/hash, and runs the deferred local script.
      await outerFrame.getByTestId("annotate-mode-toggle").click();
      await previewFrame.getByRole("link", { name: "Settings" }).click();
      await previewFrame.getByText("Settings Page").waitFor({ state: "visible", timeout: 8000 });
      await previewFrame.getByText("?view=full#settings-title", { exact: true }).waitFor({ timeout: 8000 });
      await previewFrame.locator("#save").click();
      await previewFrame.getByText("Saved", { exact: true }).waitFor({ timeout: 8000 });
      assert.ok(await previewFrame.locator("#sprite-icon").evaluate(el => el.getBBox().width > 0), "the referenced SVG symbol must actually render");
      assert.equal(await previewFrame.locator("#responsive-icon").evaluate(el => el.naturalWidth), 1);
      await previewFrame.locator("#back-link").click();
      await previewFrame.getByText("Offline Design Prototype").waitFor({
        state: "visible",
        timeout: 8000,
      });
      assert.equal(await pageSwitcher.inputValue(), "designs/hero.html");
      // Back to Annotate so the interaction check below starts from the same state.
      await outerFrame.getByTestId("annotate-mode-toggle").click();

      // Test Interact mode (clicks inside prototype JS button)
      await outerFrame.getByTestId("annotate-mode-toggle").click();
      await previewFrame.locator("#cta-btn").click();
      await previewFrame.getByText("Clicked!").waitFor({ state: "visible", timeout: 5000 });

      // Switch back to Annotate mode and pinpoint an element to create an annotation
      await outerFrame.getByTestId("annotate-mode-toggle").click();
      await previewFrame.locator("#hero-title").click();
      const commentPopover = outerFrame.locator("[data-comment-popover]");
      const commentBox = commentPopover.locator("textarea");
      await commentBox.waitFor({ state: "visible", timeout: 8000 });
      await commentBox.fill("Increase heading contrast");
      await commentPopover.getByRole("button", { name: "Save" }).click();

      await outerFrame.getByTestId("annotations-count").getByText("1").waitFor({ timeout: 5000 });

      await page.waitForFunction(() => window.__invalidGuiCall || window.__drafts["designs/hero.html"]?.annotations.length);
      assert.equal(await page.evaluate(() => window.__invalidGuiCall), undefined, "the real pinpoint draft must pass host JSON validation");
      const savedPin = await page.evaluate(() => window.__drafts["designs/hero.html"].annotations[0]);
      assert.equal(savedPin.text, "Increase heading contrast");
      assert.ok(savedPin.htmlAnchor.selector);

      // Open annotations sidebar and add a global comment
      await outerFrame.getByTestId("annotations-toggle").click();
      await outerFrame.getByTestId("add-global-comment").click();
      await outerFrame
        .locator('[data-testid="annotations-sidebar"] textarea')
        .fill("Use higher-contrast surface border");
      await outerFrame.getByTestId("global-comment-submit").click();
      await outerFrame.getByTestId("annotations-count").getByText("2").waitFor({ timeout: 5000 });

      // Viewport preset toggle
      await outerFrame.getByTestId("viewport-mobile").click();
      assert.equal(
        await outerFrame.getByTestId("prototype-viewport-frame").getAttribute("data-viewport"),
        "mobile",
      );

      // Drafts belong to the page, not the switcher or the iframe document.
      await outerFrame.getByTestId("add-global-comment").click();
      await outerFrame.locator('[data-testid="annotations-sidebar"] textarea').fill("Still drafting on Home");
      await pageSwitcher.selectOption("designs/settings.html");
      await previewFrame.getByText("Settings Page").waitFor();
      await expectDecision("Send back"); // annotations on Home still govern this unmarked page
      await page.evaluate(() => { window.__failDraftMethod = "saveDraft"; });
      await outerFrame.getByTestId("add-global-comment").click();
      await commentInput.fill("Clarify the Save button");
      await outerFrame.getByTestId("global-comment-submit").click();
      const alert = outerFrame.getByRole("alert");
      await alert.getByText(/only in this panel/).waitFor();
      assert.equal(await decision.isEnabled(), true);
      assert.equal(await page.evaluate(() => window.__drafts["designs/settings.html"]), undefined);
      await page.evaluate(() => { window.__failDraftMethod = null; });
      await alert.getByRole("button", { name: "Retry" }).click();
      await alert.waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => window.__drafts["designs/settings.html"].annotations[0].text), "Clarify the Save button");
      await pageSwitcher.selectOption("designs/hero.html");
      assert.equal(await outerFrame.locator('[data-testid="annotations-sidebar"] textarea').inputValue(), "Still drafting on Home");
      await page.waitForFunction(() => window.__drafts["designs/hero.html"]?.globalComment === "Still drafting on Home");
      await page.evaluate(() => { window.__failDraftMethod = "getDrafts"; });
      await page.locator("#f").evaluate(frame => { frame.src = frame.src; });
      await alert.getByText(/Could not load this review’s saved drafts/).waitFor();
      assert.equal(await decision.isDisabled(), true);
      assert.equal(await page.evaluate(() => window.__drafts["designs/hero.html"].annotations.length), 2);
      await page.evaluate(() => { window.__failDraftMethod = null; });
      await alert.getByRole("button", { name: "Retry" }).click();
      await outerFrame.getByTestId("annotations-count").getByText("3").waitFor();
      await expectDecision("Send back");
      await outerFrame.getByTestId("annotations-toggle").click();
      assert.equal(await outerFrame.locator('[data-testid="annotations-sidebar"] textarea').inputValue(), "Still drafting on Home");
      await outerFrame.getByRole("button", { name: "Close panel" }).click();

      // A preset is a real layout viewport even when the side pane is narrower.
      await page.setViewportSize({ width: 620, height: 860 });
      for (const [preset, width] of [["desktop", 1280], ["tablet", 768], ["mobile", 390]]) {
        await outerFrame.getByTestId("viewport-" + preset).click();
        assert.equal(await previewFrame.locator("body").evaluate(el => el.ownerDocument.defaultView.innerWidth), width);
      }
      await page.setViewportSize({ width: 1280, height: 860 });

      // Host appearance sync -> zh-CN light theme
      await page.evaluate(() => window.__pushAppearance({ theme: "light", locale: "zh-CN" }));
      await expectDecision("打回");

      // The same primary button sends the entire review, not just the active page.
      await decision.click();
      await page.waitForFunction(() => window.__closeEvents.some(e => e.reason === "changes_requested"));
      let calls = await page.evaluate(() => window.__calls);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, "requestChanges");
      assert.equal(calls[0].params.annotationCount, 3);
      assert.match(calls[0].params.feedback, /designs\/settings\.html[\s\S]*Clarify the Save button/);
      assert.match(calls[0].params.feedback, /Increase heading contrast/);
      assert.match(calls[0].params.feedback, /Use higher-contrast surface border/);
      assert.match(calls[0].params.feedback, /Still drafting on Home/);

      // A declined mode exit keeps the panel open; retry must not start implementation.
      await page.evaluate((next) => {
        window.__draftGate = new Promise(resolve => { window.__releaseDrafts = resolve; });
        window.__pushState(next);
      }, { ...sampleState, revision: 2, reviewKey: "hero-review-2" });
      await outerFrame.getByTestId("revision-badge").getByText("v2").waitFor({ timeout: 5000 });
      assert.equal(await decision.isDisabled(), true, "never approve before this revision’s drafts arrive");
      await page.evaluate(() => { window.__failExit = true; window.__releaseDrafts(); });
      await expectDecision("完成");
      await decision.click();
      await outerFrame.getByTestId("action-retry-exit").click();
      await page.waitForFunction(() => window.__closeEvents.some(e => e.reason === "approved"));
      calls = await page.evaluate(() => window.__calls);
      assert.equal(calls.length, 3);
      assert.equal(calls[1].method, "approve");
      assert.deepEqual(calls[1], calls[2]);
      assert.equal(calls[1].params.revision, 2);
      assert.equal("implement" in calls[1].params, false);

      // Reopen while a sibling desktop listener closes the newly transferred port.
      // Chromium does not always notify the peer of an explicit close.
      await page.evaluate(() => {
        window.__dropReviewPort = true;
        const f = document.getElementById("f");
        f.replaceWith(f.cloneNode(false));
      });
      await outerFrame.locator('[data-testid="review-closed-state"], [data-testid="review-unavailable-state"]').waitFor({ timeout: 8000 });
      assert.equal(await outerFrame.getByTestId("design-empty-state").count(), 0);
      assert.equal(await outerFrame.getByTestId("action-retry-exit").count(), 0);
      assert.equal(await page.evaluate(() => window.__calls.length), 3);

      // Verify outer plugin frame zero CSP violations
      const outerHandle = page.frames().find((f) => f.url().startsWith(frameOrigin));
      const outerViolations = await outerHandle?.evaluate(() => window.__outerViolations || []);
      assert.deepEqual(outerViolations || [], []);
      assert.deepEqual(pageErrors, []);
    } finally {
      await browser.close();
      previewServer.close();
      frameServer.close();
      hostServer.close();
    }
  });

  it("shows preview-unavailable state when host does not authorize untrusted HTML preview", async (t) => {
    const chromePath = browserExecutable(t);
    if (!chromePath) return;

    const token = "D".repeat(43);
    const instanceId = "inst-ui-design-unauth";
    const mime = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
    };

    const frameServer = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      const prefix = `/page/1/${instanceId}/${token}/ui/`;
      if (!urlPath.startsWith(prefix)) return res.writeHead(404).end();
      const filePath = join(UI_DIR, urlPath.slice(prefix.length));
      if (!existsSync(filePath)) return res.writeHead(404).end();
      const frameOrigin = `http://127.0.0.1:${frameServer.address().port}`;
      res.writeHead(200, {
        "Content-Type": mime[extname(filePath)] || "application/octet-stream",
        "Content-Security-Policy": `default-src 'none'; script-src 'self' ${frameOrigin}; style-src 'self' ${frameOrigin}; connect-src 'none'; frame-src 'none'; child-src 'none'`,
        "Access-Control-Allow-Origin": "null",
      });
      res.end(readFileSync(filePath));
    });
    await new Promise((r) => frameServer.listen(0, "127.0.0.1", r));
    const frameOrigin = `http://127.0.0.1:${frameServer.address().port}`;
    const iframeUrl = `${frameOrigin}/page/1/${instanceId}/${token}/ui/index.html`;

    const hostServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="margin:0;height:100vh">
<iframe id="f" sandbox="allow-scripts" src="${iframeUrl}" style="width:100%;height:100%;border:0"></iframe>
<script>
  window.addEventListener("message", (event) => {
    const f = document.getElementById("f");
    if (event.source !== f.contentWindow) return;
    if (event.data?.type === "ready" && event.data.guiBridge && event.ports[0]) {
      const p = event.ports[0];
      p.onmessage = (pe) => {
        if (pe.data?.type === "guiSubscribe") {
          p.postMessage({
            protocol: "picode-native-plugin-page",
            version: 1,
            channel: ${JSON.stringify(token)},
            instanceId: ${JSON.stringify(instanceId)},
            type: "guiState",
            surfaceId: "ui-design-review",
            stateRevision: 1,
            state: {
              status: "pending",
              revision: 1,
              filePath: "designs/a.html",
              title: "Draft",
              summary: "",
              pages: [{ path: "designs/a.html", title: "Draft" }],
              pageCount: 1,
              hasPrototype: true,
              badge: "1",
              modeActive: true
            }
          });
        }
      };
      p.start();
    }
  });
</script></body></html>`);
    });
    await new Promise((r) => hostServer.listen(0, "127.0.0.1", r));
    const appOrigin = `http://127.0.0.1:${hostServer.address().port}`;

    const browser = await chromium.launch({ headless: true, executablePath: chromePath });
    try {
      const page = await browser.newPage();
      await page.goto(appOrigin, { waitUntil: "networkidle" });
      await page
        .frameLocator("#f")
        .getByTestId("preview-unavailable-state")
        .waitFor({ state: "visible", timeout: 10000 });
    } finally {
      await browser.close();
      frameServer.close();
      hostServer.close();
    }
  });
});
