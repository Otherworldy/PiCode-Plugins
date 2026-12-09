import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate as tick } from "node:timers/promises";
import { MessageChannel } from "node:worker_threads";
import { JSDOM } from "jsdom";

// Both the unit harness and the Host smoke exercise the bundled page and its actual outbound messages.
export async function mountPanel(onReady, ui = new URL("../ui/", import.meta.url)) {
  const asset = (path) => readFile(new URL(path, ui), "utf8");
  const dom = new JSDOM(await asset("index.html"), {
    url: "http://localhost/page/1/inst/" + "z".repeat(43) + "/ui/index.html",
    runScripts: "outside-only",
  });
  const w = dom.window,
    d = w.document;
  Object.defineProperty(w, "MessageChannel", { value: MessageChannel });
  Object.defineProperty(w, "parent", {
    value: {
      postMessage(msg, _origin, [port]) {
        assert.equal(msg.type, "ready");
        assert.equal(msg.guiBridge, true);
        onReady(msg, port, w);
      },
    },
  });
  w.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  w.HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  const close = () => {
    w.dispatchEvent(new w.Event("pagehide"));
    w.close();
  };
  try {
    for (const file of ["vendor/marked.umd.js", "vendor/purify.min.js", "app.js"])
      w.eval(await asset(file));
  } catch (error) {
    close();
    throw error;
  }
  async function until(fn) {
    const end = Date.now() + 2500;
    while (!fn() && Date.now() < end) await tick();
    assert.ok(fn(), "expected page condition");
  }
  const byText = (selector, s) =>
    [...d.querySelectorAll(selector)].find((n) => n.textContent.trim() === s);
  const click = async (s) => {
    await until(() => byText("button", s) && !byText("button", s).disabled);
    byText("button", s).click();
  };
  return { d, w, until, byText, click, close };
}
