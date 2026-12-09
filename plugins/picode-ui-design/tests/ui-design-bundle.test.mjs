import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const { bundleUiDesignPrototype } = await import(
  pathToFileURL(join(ROOT, "src/ui-design-bundle.mjs")).href
);
const { UI_DESIGN_MAX_SOURCE_BYTES, UI_DESIGN_MAX_PAGE_BYTES } = await import(
  pathToFileURL(join(ROOT, "src/ui-design-state.mjs")).href
);

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const scratchDirs = [];

function makeWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "picode-ui-design-bundle-"));
  scratchDirs.push(dir);
  return dir;
}

function writeFile(root, relativePath, contents) {
  const full = join(root, relativePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, contents);
}

after(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

describe("picode-ui-design multi-file bundler", () => {
  it("inlines local CSS/JS/images and collects every linked page", async () => {
    const cwd = makeWorkspace();
    writeFile(cwd, "designs/styles/tokens.css", ":root{--brand:#3355ff}");
    writeFile(
      cwd,
      "designs/styles/app.css",
      '@import "tokens.css";\nbody{color:var(--brand);background:url("../assets/bg.png")}',
    );
    writeFile(cwd, "designs/assets/bg.png", PNG_BYTES);
    writeFile(cwd, "designs/assets/icon.svg", '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    writeFile(cwd, "designs/app.js", 'document.body.dataset.ready = "true";');
    writeFile(
      cwd,
      "designs/index.html",
      [
        "<!doctype html><html><head>",
        '<title>Home</title>',
        '<link rel="stylesheet" href="styles/app.css">',
        '<link rel="preconnect" href="https://example.invalid">',
        "</head><body>",
        '<a href="settings.html">Settings</a>',
        '<a href="./settings.html#tab">Settings tab</a>',
        '<a href="#anchor">In-page</a>',
        '<a href="https://example.invalid/x">External</a>',
        '<img src="assets/bg.png" alt="bg">',
        '<img src="data:image/png;base64,AAAA" alt="inline">',
        '<script src="app.js"></script>',
        "</body></html>",
      ].join("\n"),
    );
    writeFile(
      cwd,
      "designs/settings.html",
      '<!doctype html><html><head><title>Settings</title></head><body><a href="index.html">Home</a><a href="?tab=two#panel">This page</a></body></html>',
    );

    const bundle = await bundleUiDesignPrototype({
      entryPath: "designs/index.html",
      cwd,
    });

    assert.equal(bundle.entryPath, "designs/index.html");
    assert.deepEqual(
      bundle.pages.map((page) => page.path),
      ["designs/index.html", "designs/settings.html"],
    );
    assert.deepEqual(
      bundle.pages.map((page) => page.title),
      ["Home", "Settings"],
    );

    const home = bundle.pages[0].html;
    assert.match(home, /<style data-pn-source="designs\/styles\/app.css">/);
    assert.match(home, /:root\{--brand:#3355ff\}/);
    assert.match(home, /url\("data:image\/png;base64,/);
    assert.match(home, /<script data-pn-source="designs\/app.js">/);
    assert.match(home, /document\.body\.dataset\.ready/);
    assert.match(home, /src="data:image\/png;base64,/);
    assert.match(home, /src="data:image\/png;base64,AAAA"/);
    assert.equal(/<link\b/i.test(home), false);
    assert.equal(/<script[^>]*\ssrc=/i.test(home), false);
    assert.equal(/(?:src|href)\s*=\s*"https:\/\/example\.invalid\/[^"]*\.(?:css|js|png)"/i.test(home), false);
    assert.match(home, /<a href="https:\/\/example\.invalid\/x">External<\/a>/);
    assert.equal(/@import/i.test(home), false);
    assert.equal(bundle.totalBytes > 0, true);
  });

  it("bounds source size for every reachable HTML independently, including multibyte text", async () => {
    const cwd = makeWorkspace();
    writeFile(cwd, "designs/index.html", '<a href="detail.htm">Open</a>');
    writeFile(cwd, "designs/detail.htm", "界".repeat(21846));
    const submit = () => bundleUiDesignPrototype({ entryPath: "designs/index.html", cwd });
    await assert.rejects(submit(), /detail\.htm.*64 KiB.*sibling/);
    writeFile(cwd, "designs/detail.htm", "x".repeat(UI_DESIGN_MAX_SOURCE_BYTES));
    assert.equal((await submit()).pages.length, 2);
  });

  it("enforces post-inline per-page and aggregate budgets separately from HTML source size", async () => {
    const cwd = makeWorkspace();
    writeFile(cwd, "designs/index.html", '<img src="photo.png"><a href="detail.html">Details</a>');
    writeFile(cwd, "designs/detail.html", '<img src="photo.png">');
    writeFile(cwd, "designs/photo.png", Buffer.alloc(1000));
    const opts = { entryPath: "designs/index.html", cwd };
    await assert.rejects(bundleUiDesignPrototype({ ...opts, maxPageBytes: 1200 }), /preview limit/);
    await assert.rejects(bundleUiDesignPrototype({ ...opts, maxPageBytes: 1800, maxBundleBytes: 2000 }), /bundle limit/);
    const ok = await bundleUiDesignPrototype(opts);
    assert.equal(ok.totalBytes, ok.pages.reduce((n, p) => n + Buffer.byteLength(p.html), 0));
    writeFile(cwd, "designs/photo.png", Buffer.alloc(UI_DESIGN_MAX_PAGE_BYTES));
    await assert.rejects(bundleUiDesignPrototype(opts), /preview limit/);
  });

  it("keeps data srcset candidates and asset fragments in HTML and CSS", async () => {
    const cwd = makeWorkspace();
    const inline = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
    writeFile(cwd, "designs/p.png", PNG_BYTES);
    writeFile(cwd, "designs/icons.svg", '<svg xmlns="http://www.w3.org/2000/svg"><view id="focus"/></svg>');
    writeFile(cwd, "designs/index.html", `<style>.icon{background:URL(icons.svg#focus)}</style><img src="icons.svg#focus" srcset="${inline} 1x, p.png 2x"><source srcset="${inline}, p.png 2x">`);
    const { pages: [p] } = await bundleUiDesignPrototype({ entryPath: "designs/index.html", cwd });
    assert.equal((p.html.match(/#focus/g) ?? []).length, 2);
    assert.ok(p.html.includes(inline + " 1x, data:image/png;base64,"));
    assert.ok(p.html.includes(inline + ", data:image/png;base64,"));
  });

  it("inlines diamond CSS imports once-per-branch and rejects real cycles", async () => {
    const cwd = makeWorkspace();
    writeFile(cwd, "designs/styles/base.css", ":root{--x:1}");
    writeFile(cwd, "designs/styles/a.css", '@import "base.css";\n.a{color:red}');
    writeFile(cwd, "designs/styles/b.css", '@import "base.css";\n.b{color:blue}');
    writeFile(cwd, "designs/styles/app.css", '@import "a.css";\n@import "b.css";');
    writeFile(
      cwd,
      "designs/index.html",
      '<!doctype html><html><head><link rel="stylesheet" href="styles/app.css"></head><body></body></html>',
    );
    const bundle = await bundleUiDesignPrototype({ entryPath: "designs/index.html", cwd });
    const html = bundle.pages[0].html;
    assert.equal((html.match(/--x:1/g) || []).length, 2);
    assert.match(html, /\.a\{color:red\}/);
    assert.match(html, /\.b\{color:blue\}/);

    const cyclic = makeWorkspace();
    writeFile(cyclic, "designs/styles/a.css", '@import "b.css";');
    writeFile(cyclic, "designs/styles/b.css", '@import "a.css";');
    writeFile(
      cyclic,
      "designs/index.html",
      '<!doctype html><html><head><link rel="stylesheet" href="styles/a.css"></head><body></body></html>',
    );
    await assert.rejects(
      bundleUiDesignPrototype({ entryPath: "designs/index.html", cwd: cyclic }),
      /Circular CSS @import/,
    );
  });

  it("rejects external references and unsupported embeds", async () => {
    const cases = [
      {
        name: "external stylesheet",
        html: '<link rel="stylesheet" href="https://cdn.invalid/app.css">',
        pattern: /External stylesheet/,
      },
      {
        name: "external script",
        html: '<script src="https://cdn.invalid/app.js"></script>',
        pattern: /External script/,
      },
      {
        name: "external image",
        html: '<img src="https://cdn.invalid/a.png">',
        pattern: /External src/,
      },
      {
        name: "external css import",
        html: "<style>@import url(https://cdn.invalid/a.css);</style>",
        pattern: /External CSS @import/,
      },
      {
        name: "external css url",
        html: "<style>body{background:url(https://cdn.invalid/a.png)}</style>",
        pattern: /External CSS asset/,
      },
      {
        name: "external font in style attribute",
        html: '<div style="background:url(https://cdn.invalid/a.png)"></div>',
        pattern: /External CSS asset/,
      },
      {
        name: "iframe embed",
        html: '<iframe src="inner.html"></iframe>',
        pattern: /Embedded <iframe>/,
      },
      {
        name: "style import escaping designs",
        html: '<style>@import url(../../etc/passwd);</style>',
        pattern: /must stay inside designs\//,
      },
      {
        name: "es module script",
        html: '<script src="esm.js" type="module"></script>',
        moduleFile: 'import "./other.js";',
        pattern: /ES module imports\/exports/,
      },
    ];

    for (const testCase of cases) {
      const cwd = makeWorkspace();
      writeFile(cwd, "designs/index.html", `<!doctype html><html><head></head><body>${testCase.html}</body></html>`);
      if (testCase.moduleFile) writeFile(cwd, "designs/esm.js", testCase.moduleFile);
      await assert.rejects(
        bundleUiDesignPrototype({ entryPath: "designs/index.html", cwd }),
        testCase.pattern,
        testCase.name,
      );
    }
  });

  it("rejects missing assets, whitespace-only entry, oversized pages, and entry paths outside designs/", async () => {
    const missingAsset = makeWorkspace();
    writeFile(missingAsset, "designs/index.html", '<!doctype html><html><body><img src="missing.png"></body></html>');
    await assert.rejects(
      bundleUiDesignPrototype({ entryPath: "designs/index.html", cwd: missingAsset }),
      /Missing prototype asset/,
    );

    const blank = makeWorkspace();
    writeFile(blank, "designs/index.html", "   \n");
    await assert.rejects(
      bundleUiDesignPrototype({ entryPath: "designs/index.html", cwd: blank }),
      /whitespace/,
    );

    const huge = makeWorkspace();
    writeFile(huge, "designs/index.html", `<html><body>${"x".repeat(UI_DESIGN_MAX_SOURCE_BYTES + 1)}</body></html>`);
    await assert.rejects(
      bundleUiDesignPrototype({ entryPath: "designs/index.html", cwd: huge }),
      /64 KiB HTML source limit/,
    );

    const outside = makeWorkspace();
    writeFile(outside, "index.html", "<html><head></head><body></body></html>");
    await assert.rejects(
      bundleUiDesignPrototype({ entryPath: "index.html", cwd: outside }),
      /Invalid UI prototype path/,
    );
    await assert.rejects(
      bundleUiDesignPrototype({ entryPath: "designs/../index.html", cwd: outside }),
      /Invalid UI prototype path/,
    );
    await assert.rejects(
      bundleUiDesignPrototype({ entryPath: "designs/note.txt", cwd: outside }),
      /Invalid UI prototype path/,
    );
  });
});
