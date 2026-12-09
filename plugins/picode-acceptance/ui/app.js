"use strict";
(() => {
  // ui-src/bridge.ts
  function connect(onState, onAppearance, onDisconnect) {
    const path = /^\/page\/[1-9]\d*\/([^/]+)\/([A-Za-z0-9_-]{43})\/.+/u.exec(location.pathname);
    if (window.parent === window || !path) return;
    const instanceId = decodeURIComponent(path[1]), channel = path[2];
    const env = { protocol: "picode-native-plugin-page", version: 1, instanceId, channel };
    const { port1: port, port2 } = new MessageChannel();
    const prefix = Array.from(
      crypto.getRandomValues(new Uint8Array(16)),
      (b) => b.toString(16).padStart(2, "0")
    ).join("");
    let seq = 0, closed = false, revision = -1, received = false;
    const pending = /* @__PURE__ */ new Map();
    function close(reason) {
      if (closed) return;
      closed = true;
      clearTimeout(hello);
      port.close();
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.err(new Error(reason));
      }
      pending.clear();
      onDisconnect(reason);
    }
    const hello = window.setTimeout(() => close("disconnected"), 15e3);
    port.onmessage = ({ data: f2 }) => {
      if (closed || !f2 || f2.protocol !== env.protocol || f2.version !== 1 || f2.instanceId !== instanceId || f2.channel !== channel)
        return;
      if (f2.type === "hostAppearance") {
        if (f2.theme === "light" || f2.theme === "dark")
          onAppearance(f2.theme, typeof f2.locale === "string" ? f2.locale : void 0);
      } else if (f2.type === "guiState" && f2.surfaceId === "acceptance-sheet" && Number.isSafeInteger(f2.stateRevision) && f2.stateRevision >= revision) {
        revision = f2.stateRevision;
        received = true;
        clearTimeout(hello);
        onState(f2.state);
      } else if (f2.type === "guiCallResult") {
        const item = pending.get(f2.requestId);
        if (!item) return;
        clearTimeout(item.timer);
        pending.delete(f2.requestId);
        if (f2.result?.status === "called" && f2.result.outcome === "ok" && f2.result.data?.ok === true)
          item.ok(f2.result.data);
        else
          item.err(
            new Error(typeof f2.result?.message === "string" ? f2.result.message : "request_failed")
          );
      }
    };
    port.onmessageerror = () => close("disconnected");
    port.addEventListener("close", () => close("disconnected"));
    window.addEventListener("pagehide", () => close("disconnected"), { once: true });
    port.start();
    window.parent.postMessage({ ...env, type: "ready", guiBridge: true }, "*", [port2]);
    port.postMessage({ ...env, type: "guiSubscribe", surfaceId: "acceptance-sheet" });
    return {
      call(method2, params) {
        if (!received || closed) return Promise.reject(new Error("disconnected"));
        const requestId = "accept:" + prefix + ":" + ++seq;
        return new Promise((ok, err) => {
          const timer = window.setTimeout(() => {
            pending.delete(requestId);
            err(new Error("unknown_outcome"));
          }, 15e3);
          pending.set(requestId, { ok, err, timer });
          try {
            port.postMessage({ ...env, type: "guiCall", requestId, method: method2, params });
          } catch {
            pending.delete(requestId);
            clearTimeout(timer);
            err(new Error("disconnected"));
          }
        });
      }
    };
  }

  // ui-src/dom.ts
  var at = (id) => document.getElementById(id);
  var make = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (text !== void 0) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  };
  var lang = navigator.language.startsWith("zh") ? "zh" : "en";
  var setLocale = (locale) => {
    lang = locale.toLowerCase().startsWith("zh") ? "zh" : "en";
  };
  var t = (zh, en) => lang === "zh" ? zh : en;
  var statusText = (s) => ({
    draft: t("\u5F85\u786E\u8BA4", "Draft"),
    gap: t("\u7F3A\u5C11\u9A8C\u8BC1", "Coverage gap"),
    manual: t("\u5F85\u4EBA\u5DE5\u9A8C\u8BC1", "Manual test needed"),
    untested: t("\u672A\u6267\u884C", "Not run"),
    running: t("\u6267\u884C\u4E2D", "Running"),
    no_receipt: t("\u65E0\u6267\u884C\u56DE\u6267", "No execution receipt"),
    no_tests: t("\u6CA1\u6709\u6267\u884C\u7528\u4F8B", "No tests executed"),
    no_case_evidence: t("\u7F3A\u5C11\u76EE\u6807\u7528\u4F8B\u8BC1\u636E", "Target case not verified"),
    needs_review: t("\u5F85\u6838\u9A8C", "Needs review"),
    run_failed: t("\u547D\u4EE4\u5931\u8D25", "Command failed"),
    passed: t("\u5DF2\u901A\u8FC7", "Passed"),
    failed: t("\u672A\u901A\u8FC7", "Failed"),
    skipped: t("\u672A\u6267\u884C / \u8DF3\u8FC7", "Skipped")
  })[s];
  function icon(id, cls = "mini") {
    const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), use = document.createElementNS(ns, "use");
    svg.setAttribute("class", "icon " + cls);
    svg.setAttribute("aria-hidden", "true");
    use.setAttribute("href", "#i-" + id);
    svg.append(use);
    return svg;
  }

  // ui-src/detail.ts
  var platform = (r) => ({
    win32: "Windows",
    darwin: "macOS",
    linux: "Linux",
    external: t("\u5916\u90E8\u73AF\u5883", "External environment")
  })[r.targetPlatform];
  var method = (r) => !r.check ? t("\u5F85\u5173\u8054\u6838\u9A8C", "No check linked") : r.check.kind === "shell" ? t("\u5173\u8054\u5355\u6D4B", "Linked test") : r.check.kind === "manual" ? t("\u4EBA\u5DE5\u9A8C\u8BC1", "Manual check") : t("\u6D4B\u8BD5\u7F3A\u53E3", "Coverage gap");
  var returned = (r) => !r.locked && !!r.feedback;
  function badge(parent, r) {
    parent.dataset.state = r.status;
    parent.dataset.returned = String(returned(r));
    const el = make("span", void 0, "badge text-ui-xs");
    el.append(
      icon(
        returned(r) ? "contrast" : r.status === "passed" ? "check" : ["failed", "run_failed"].includes(r.status) ? "x" : "clock"
      ),
      make("span", returned(r) ? t("\u5DF2\u9000\u56DE", "Returned") : statusText(r.status))
    );
    return el;
  }
  function decision(r) {
    if (returned(r))
      return ["revision", "contrast", t("\u5DF2\u9000\u56DE\u4FEE\u6539", "Revision requested"), r.feedback];
    if (!r.locked) return null;
    if (r.review) {
      const [tone, glyph, label] = r.review.verdict === "passed" ? ["success", "check", t("\u4EBA\u5DE5\u6838\u9A8C\u901A\u8FC7", "Accepted by reviewer")] : r.review.verdict === "failed" ? ["failure", "x", t("\u4EBA\u5DE5\u6838\u9A8C\u672A\u901A\u8FC7", "Rejected by reviewer")] : ["neutral", "minus", t("\u5DF2\u767B\u8BB0\u8DF3\u8FC7", "Recorded as skipped")];
      return [tone, glyph, label, r.review.observation];
    }
    switch (r.status) {
      case "needs_review":
        return [
          "waiting",
          "clock",
          t("\u547D\u4EE4\u6210\u529F \xB7 \u5F85\u4EBA\u5DE5\u6838\u9A8C", "Command succeeded \xB7 review needed"),
          t(
            "\u5DF2\u547D\u4E2D\u76EE\u6807\u7528\u4F8B\uFF0C\u5C1A\u672A\u786E\u8BA4\u5B9E\u9645\u884C\u4E3A\u7B26\u5408\u9884\u671F\u3002",
            "The named case passed. The behavior has not been signed off."
          )
        ];
      case "running":
        return [
          "info",
          "clock",
          t("\u6B63\u5728\u8FD0\u884C", "Check running"),
          t("\u7B49\u5F85\u5F53\u524D\u547D\u4EE4\u7684\u8FD0\u884C\u56DE\u6267\u3002", "Waiting for the current execution receipt.")
        ];
      case "run_failed":
        return [
          "failure",
          "x",
          t("\u547D\u4EE4\u6267\u884C\u5931\u8D25", "Command failed"),
          t(
            "\u8BF7\u67E5\u770B\u672C\u6B21\u56DE\u6267\uFF0C\u4E0D\u80FD\u636E\u6B64\u7B7E\u6536\u3002",
            "Inspect this run. A failed command cannot support acceptance."
          )
        ];
      case "no_case_evidence":
      case "no_tests":
      case "no_receipt":
        return [
          "revision",
          "minus",
          statusText(r.status),
          t(
            "\u7F3A\u5C11\u672C\u6B21\u76EE\u6807\u7528\u4F8B\u7684\u6709\u6548\u8BC1\u636E\uFF0C\u4E0D\u80FD\u7B7E\u6536\u3002",
            "No valid evidence for the target case; cannot sign off."
          )
        ];
      default:
        return [
          "info",
          "list",
          t("\u5DF2\u786E\u8BA4\u9884\u671F", "Expectation confirmed"),
          r.status === "manual" ? t("\u7B49\u5F85\u4EBA\u5DE5\u5B9E\u6D4B\uFF0C\u5C1A\u672A\u7B7E\u6536\u3002", "Awaiting a manual check; not signed off.") : r.status === "untested" ? t("\u5173\u8054\u7528\u4F8B\u5C1A\u672A\u6267\u884C\uFF0C\u5C1A\u672A\u7B7E\u6536\u3002", "The linked case has not run; not signed off.") : t("\u8FD8\u7F3A\u5C11\u9A8C\u8BC1\u65B9\u5F0F\uFF0C\u5C1A\u672A\u7B7E\u6536\u3002", "A check is still needed; not signed off.")
        ];
    }
  }
  function fold(title, open = false) {
    const el = make("details", void 0, "fold");
    el.open = open;
    const s = make("summary", void 0, "text-ui-sm");
    s.append(icon("chevron", "mini caret"), document.createTextNode(title));
    el.append(s);
    const body = make("div", void 0, "inside text-ui-caption");
    el.append(body);
    return { el, body };
  }
  function field(parent, title, value) {
    if (!value) return;
    const p = make("p");
    p.append(make("span", title + ": ", "label"), document.createTextNode(value));
    parent.append(p);
  }
  var date = (s) => new Date(s).toLocaleString(document.documentElement.lang);
  function paintDetail(r) {
    at("back").querySelector("span").textContent = t("\u8FD4\u56DE\u5217\u8868", "Back to list");
    at("subject").textContent = r.target;
    at("detail-status").replaceChildren(badge(at("detail-head"), r));
    at("meta").replaceChildren(
      icon("monitor"),
      document.createTextNode(platform(r) + " \xB7 " + method(r))
    );
    at("expect-label").textContent = r.locked ? t("\u5DF2\u786E\u8BA4\u7684\u9884\u671F", "Confirmed expectation") : t("\u5F85\u786E\u8BA4\u7684\u9884\u671F", "Proposed expectation");
    at("behavior").textContent = r.behavior;
    const result = decision(r), box = at("decision-result");
    box.hidden = !result;
    if (result) {
      const [tone, glyph, title, description] = result;
      box.dataset.tone = tone;
      box.querySelector("use").setAttribute("href", "#i-" + glyph);
      at("decision-title").textContent = title;
      at("decision-message").textContent = description;
    }
    const checks = at("checks");
    checks.replaceChildren();
    const scenario = fold(t("\u6838\u9A8C\u7EC6\u8282", "Distinguishing scenario"), !r.hasMarkdown);
    field(scenario.body, t("\u4E0D\u7B97\u901A\u8FC7", "False positive"), r.counterexample);
    field(scenario.body, t("\u64CD\u4F5C\u4E0E\u65AD\u8A00", "Action and assertion"), r.scenario);
    checks.append(scenario.el);
    if (r.check) {
      const c = r.check, link = fold(
        c.kind === "shell" ? t("\u5173\u8054\u7528\u4F8B\u4E0E\u547D\u4EE4", "Linked case and command") : c.kind === "manual" ? t("\u4EBA\u5DE5\u6B65\u9AA4", "Manual steps") : t("\u6D4B\u8BD5\u7F3A\u53E3", "Coverage gap")
      );
      link.body.append(make("p", c.assertions));
      if (c.kind === "shell") {
        field(link.body, t("\u76EE\u6807\u7528\u4F8B", "Target case"), c.testName || t("\u672A\u5173\u8054", "Not linked"));
        link.body.append(
          make("p", c.platform + " / " + c.shell, "label text-ui-sm"),
          make("pre", c.command, "text-ui-sm")
        );
      }
      checks.append(link.el);
    }
    if (r.locked && r.feedback) {
      const old = fold(t("\u4E0A\u4E00\u6B21\u9000\u56DE\u610F\u89C1", "Previous revision request"));
      old.body.textContent = r.feedback;
      checks.append(old.el);
    }
    const evidence = at("evidence");
    evidence.replaceChildren();
    if (r.run || r.review || !result)
      evidence.append(make("h2", t("\u672C\u6B21\u7ED3\u679C\u4E0E\u8BC1\u636E", "Result and evidence")));
    if (r.run) {
      const run = r.run, receipt = fold(t("\u67E5\u770B\u8FD0\u884C\u56DE\u6267", "Inspect execution receipt"));
      for (const [label, value] of [
        [t("\u5DE5\u4F5C\u533A\u8FD0\u884C\u73AF\u5883", "Workspace host"), run.environment],
        [t("\u5DE5\u4F5C\u533A Git \u7248\u672C", "Workspace Git revision"), run.build || t("\u672A\u53D6\u5F97", "Unavailable")],
        [t("\u5F00\u59CB", "Started"), date(run.started)],
        [t("\u7ED3\u675F", "Ended"), run.ended ? date(run.ended) : ""],
        [t("\u8C03\u7528 ID", "Call ID"), run.callId],
        [t("\u547D\u4E2D\u7684\u7528\u4F8B\u8BB0\u5F55", "Matched case"), run.caseLine || ""],
        [t("\u8017\u65F6", "Duration"), run.durationMs === null ? "" : run.durationMs + " ms"],
        [t("\u9000\u51FA\u7801", "Exit code"), run.exitCode === null ? "" : String(run.exitCode)]
      ])
        field(receipt.body, label, value);
      receipt.body.append(
        make("pre", run.output || t("\u6CA1\u6709\u6587\u672C\u8F93\u51FA", "No text output"), "text-ui-sm")
      );
      evidence.append(receipt.el);
    } else if (!result)
      evidence.append(
        make("p", t("\u5C1A\u65E0\u672C\u6B21\u9A8C\u8BC1\u8BC1\u636E\u3002", "No evidence from this run."), "muted text-ui-caption")
      );
    if (r.review) {
      field(evidence, t("\u4EBA\u5DE5\u767B\u8BB0", "Human review"), date(r.review.at));
      field(evidence, t("\u5B9E\u6D4B\u73AF\u5883", "Tested environment"), r.review.environment);
      field(evidence, t("\u88AB\u6D4B\u7248\u672C", "Tested version"), r.review.build);
      field(evidence, t("\u8BC1\u636E\u51FA\u5904", "Evidence reference"), r.review.reference);
    }
    at("secondary").textContent = t("\u9000\u56DE\u4FEE\u6539", "Request revision");
    at("primary").textContent = !r.locked ? t("\u786E\u8BA4\u9884\u671F", "Confirm expectation") : r.status === "running" ? t("\u6267\u884C\u4E2D", "Running") : t("\u767B\u8BB0\u6838\u9A8C", "Record verification");
  }

  // ui-src/editor.ts
  var dialog = at("entry-dialog");
  var f = at("entry-form");
  var save = at("save");
  var cancel = at("cancel");
  var active;
  var editing = () => active;
  var setDialogBusy = (busy2) => {
    save.disabled = cancel.disabled = busy2;
  };
  function dialogError(text) {
    const e = at("dialog-error");
    e.textContent = text;
    e.hidden = !text;
  }
  function closeEditor(focus = true) {
    if (!active) return;
    const { opener } = active;
    active = void 0;
    dialog.close();
    f.replaceChildren();
    save.onclick = null;
    dialogError("");
    if (focus && opener.isConnected && !opener.disabled) opener.focus({ preventScroll: true });
  }
  cancel.onclick = () => closeEditor();
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    if (!cancel.disabled) closeEditor();
  });
  f.onsubmit = (e) => e.preventDefault();
  function openEditor(mode, r, viewId, opener, send) {
    if (active) return;
    active = { id: r.id, token: r.token, viewId, opener };
    f.dataset.kind = mode;
    at("dialog-title").textContent = mode === "revise" ? t("\u9000\u56DE\u4FEE\u6539", "Request revision") : t("\u767B\u8BB0\u6838\u9A8C", "Record verification");
    at("dialog-item").textContent = r.target;
    cancel.textContent = t("\u53D6\u6D88", "Cancel");
    save.textContent = mode === "revise" ? t("\u63D0\u4EA4\u610F\u89C1", "Submit revision") : t("\u4FDD\u5B58\u6838\u9A8C", "Save verification");
    setDialogBusy(false);
    const controls = {};
    function control(name, label, input, required = false) {
      const l = make("label");
      input.name = name;
      input.required = required;
      l.append(make("span", label, "field-label"), input);
      f.append(l);
      controls[name] = input;
    }
    if (mode === "revise") {
      control(
        "feedback",
        t(
          "\u5E94\u4FEE\u8BA2\u4EC0\u4E48\uFF1F\u9000\u56DE\u5C06\u6E05\u9664\u5F53\u524D\u9879\u7684\u6D4B\u8BD5\u5173\u8054\u548C\u6838\u9A8C\u7ED3\u679C\u3002",
          "What must change? Returning to draft clears the current check and verdict."
        ),
        make("textarea"),
        true
      );
    } else {
      const select2 = make("select");
      const choices = [["", t("\u9009\u62E9\u6838\u9A8C\u7ED3\u8BBA", "Choose a verdict")]];
      if (r.check?.kind === "manual" || r.check?.kind === "shell" && r.run?.outcome === "ok")
        choices.push([
          "passed",
          t("\u6211\u5DF2\u6838\u5BF9\u5B9E\u9645\u884C\u4E3A\uFF0C\u7B26\u5408\u9884\u671F", "I verified the actual behavior and it matches")
        ]);
      choices.push(
        ["failed", t("\u5B9E\u9645\u884C\u4E3A\u4E0D\u7B26\u5408\u9884\u671F", "Observed behavior does not match")],
        ["skipped", t("\u672A\u6267\u884C / \u8DF3\u8FC7", "Not run / skipped")]
      );
      for (const [v, label] of choices) {
        const op = make("option", label);
        op.value = v;
        select2.append(op);
      }
      control("verdict", t("\u6838\u9A8C\u7ED3\u8BBA", "Verdict"), select2, true);
      control(
        "observation",
        t("\u5177\u4F53\u770B\u5230\u4E86\u4EC0\u4E48\uFF1F\u672A\u6D4B\u5219\u8BF4\u660E\u539F\u56E0\u3002", "What did you observe? If skipped, say why."),
        make("textarea"),
        true
      );
      control(
        "environment",
        t("\u5B9E\u9645\u6D4B\u8BD5\u73AF\u5883\uFF08\u4E0D\u662F\u8BA1\u5212\u6D4B\u8BD5\u7684\u73AF\u5883\uFF09", "Actual test environment, not the intended one"),
        make("input")
      );
      control("build", t("\u88AB\u6D4B\u7248\u672C / \u6784\u5EFA\u6807\u8BC6", "Version / build actually tested"), make("input"));
      control(
        "reference",
        t(
          "\u53EF\u590D\u6838\u8BC1\u636E\uFF1A\u62A5\u544A\u3001trace \u6B65\u9AA4\u6216\u4EBA\u5DE5\u64CD\u4F5C\u8BB0\u5F55",
          "Evidence: report, trace step or manual procedure record"
        ),
        make("textarea")
      );
      if (r.run?.ended)
        f.append(
          make(
            "p",
            t(
              "\u5DF2\u6709\u547D\u4EE4\u56DE\u6267\uFF1B\u8BF7\u6838\u5BF9\u76EE\u6807\u7528\u4F8B\u786E\u5B9E\u6267\u884C\uFF0C\u96F6\u6D4B\u8BD5\u6216\u8DF3\u8FC7\u4E0D\u662F\u901A\u8FC7\u3002",
              "A receipt is attached. Verify the target test actually ran; zero or skipped tests are not a pass."
            ),
            "small"
          )
        );
      const requirements = () => {
        const measured = Boolean(select2.value) && select2.value !== "skipped";
        controls.environment.required = measured;
        controls.build.required = measured;
        controls.reference.required = measured && !(r.check?.kind === "shell" && r.run?.ended);
      };
      select2.addEventListener("change", requirements);
      requirements();
    }
    const owner = active;
    save.onclick = () => {
      if (active !== owner || save.disabled) return;
      for (const el of Object.values(controls)) el.value = el.value.trim();
      if (f.reportValidity())
        send(Object.fromEntries(Object.entries(controls).map(([k, el]) => [k, el.value])));
    };
    dialog.showModal();
    Object.values(controls)[0]?.focus();
  }

  // ui-src/markdown.ts
  function escapeText(text) {
    const el = document.createElement("span");
    el.textContent = text;
    return el.innerHTML;
  }
  var parser = new marked.Marked({
    gfm: true,
    renderer: { html: ({ text }) => escapeText(text), image: ({ text }) => escapeText(text) }
  });
  function renderMarkdown(target, source2) {
    if (!DOMPurify.isSupported) {
      target.textContent = source2;
      return;
    }
    const fragment = DOMPurify.sanitize(parser.parse(source2), {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: [
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "p",
        "br",
        "hr",
        "em",
        "strong",
        "del",
        "code",
        "pre",
        "blockquote",
        "ul",
        "ol",
        "li",
        "table",
        "thead",
        "tbody",
        "tr",
        "th",
        "td"
      ],
      ALLOWED_ATTR: ["start"],
      ALLOW_ARIA_ATTR: false,
      ALLOW_DATA_ATTR: false
    });
    for (const table of fragment.querySelectorAll("table")) {
      const wrap = document.createElement("div");
      wrap.className = "md-table";
      wrap.tabIndex = 0;
      wrap.setAttribute("role", "region");
      wrap.setAttribute("aria-label", t("\u6838\u9A8C\u8BF4\u660E\u8868\u683C", "Verification notes table"));
      table.replaceWith(wrap);
      wrap.append(table);
    }
    target.replaceChildren(fragment);
  }

  // ui-src/panel.ts
  var button = (id) => at(id);
  var list = at("rows");
  var assist = button("assist");
  var primary = button("primary");
  var secondary = button("secondary");
  var sheet;
  var bridge;
  var selected = "";
  var onlyOpen = false;
  var offline = false;
  var detailKey = "";
  var readEpoch = 0;
  var source = false;
  var listY = 0;
  var busy = /* @__PURE__ */ new Set();
  var row = () => sheet?.rows.find((r) => r.id === selected);
  var scopeKey = (view, id) => view + ":" + id;
  var guiRowRef = (r) => ({ id: r.id, rowRevision: r.token });
  function notice(text = "") {
    const el = at(selected ? "detail-notice" : "list-notice");
    el.textContent = text;
    el.hidden = !text;
  }
  function buttons() {
    const active2 = !!sheet?.ready && !offline;
    assist.disabled = !active2 || busy.has(scopeKey(sheet?.viewId ?? "", "assist"));
    const r = row(), blocked = !r || !active2 || busy.has(scopeKey(sheet?.viewId ?? "", selected));
    secondary.disabled = blocked;
    primary.disabled = blocked || r?.status === "running";
    if (editing()) setDialogBusy(blocked);
  }
  async function invoke(method2, viewId, r, params = {}) {
    const key = scopeKey(viewId, r?.id ?? "assist");
    if (!bridge || busy.has(key) || offline || !sheet?.ready || sheet.viewId !== viewId || r && row()?.token !== r.token)
      return;
    const draft = editing();
    notice();
    dialogError("");
    busy.add(key);
    buttons();
    try {
      await bridge.call(method2, {
        ...params,
        viewId,
        ...r ? guiRowRef(r) : { locale: lang }
      });
      if (sheet.viewId !== viewId) return;
      if (method2 === "assist") notice(t("\u5DF2\u53D1\u5230\u5F53\u524D\u4F1A\u8BDD\u3002", "Sent to this session."));
      if (draft && editing() === draft) closeEditor();
    } catch (err) {
      if (sheet?.viewId !== viewId || r && row()?.token !== r.token) return;
      const msg = err instanceof Error ? err.message : String(err);
      const info = msg === "unknown_outcome" ? t(
        "\u672A\u6536\u5230\u56DE\u6267\uFF0C\u64CD\u4F5C\u53EF\u80FD\u5DF2\u7ECF\u751F\u6548\u3002\u8BF7\u91CD\u5F00\u9762\u677F\u6838\u5BF9\uFF0C\u4E0D\u4F1A\u81EA\u52A8\u91CD\u53D1\u3002",
        "No receipt. Reopen the panel to check before retrying."
      ) : t("\u672A\u53D6\u5F97\u56DE\u6267\uFF1A", "No confirmed result: ") + msg;
      if (draft && draft === editing() && msg !== "unknown_outcome") dialogError(info);
      else {
        if (draft && draft === editing()) closeEditor();
        notice(info);
      }
    } finally {
      busy.delete(key);
      buttons();
      if (draft && !editing() && selected === draft.id && sheet?.viewId === draft.viewId && document.activeElement === document.body && !draft.opener.disabled)
        draft.opener.focus({ preventScroll: true });
    }
  }
  function edit(mode, r, trigger) {
    if (!sheet || !sheet.ready || offline || trigger.disabled) return;
    const view = sheet.viewId;
    openEditor(mode, r, view, trigger, (data) => void invoke(mode, view, r, data));
  }
  secondary.onclick = () => {
    const r = row();
    if (r) edit("revise", r, secondary);
  };
  primary.onclick = () => {
    const r = row();
    if (!r || !sheet) return;
    if (r.locked) {
      if (r.status !== "running") edit("review", r, primary);
    } else void invoke("confirm", sheet.viewId, r);
  };
  assist.onclick = () => {
    if (sheet) void invoke("assist", sheet.viewId);
  };
  var filter = (value) => {
    onlyOpen = value;
    render();
  };
  button("filter").onclick = () => filter(true);
  button("all").onclick = () => filter(false);
  function clearDetail() {
    selected = "";
    detailKey = "";
    readEpoch++;
    closeEditor(false);
    for (const id of [
      "doc-source",
      "doc-reading",
      "subject",
      "detail-status",
      "meta",
      "behavior",
      "decision-title",
      "decision-message",
      "checks",
      "evidence",
      "dialog-item",
      "detail-notice"
    ])
      at(id).replaceChildren();
    at("detail-notice").hidden = true;
  }
  function select(id) {
    if (id === selected) return;
    const previous = selected;
    if (id) listY = document.documentElement.scrollTop;
    notice();
    clearDetail();
    selected = id;
    render();
    if (id) {
      at("scroller").scrollTop = 0;
      at("subject").focus({ preventScroll: true });
    } else {
      document.documentElement.scrollTop = listY;
      const trigger = Array.from(list.querySelectorAll("button")).find(
        (b) => b.dataset.id === previous
      );
      (trigger ?? button("all")).focus({ preventScroll: true });
    }
  }
  button("back").onclick = () => select("");
  function drawList() {
    const hadFocus = list.contains(document.activeElement) ? document.activeElement?.dataset.id : void 0;
    const rows = sheet?.rows ?? [], done = rows.filter((r) => r.status === "passed").length, active2 = !!sheet?.ready && !offline;
    at("title").textContent = t("\u672C\u6B21\u9A8C\u6536", "Current sheet");
    assist.hidden = !active2;
    assist.querySelector("span").textContent = t("\u8BF7 Agent \u534F\u52A9", "Ask the agent");
    at("tools").hidden = !active2;
    for (const [id, label, count, pressed] of [
      ["all", t("\u5168\u90E8", "All"), rows.length, !onlyOpen],
      ["filter", t("\u5F85\u5904\u7406", "Pending"), rows.length - done, onlyOpen]
    ]) {
      const b = button(id);
      b.querySelector("span").textContent = label;
      b.querySelector(".count").textContent = String(count);
      b.setAttribute("aria-pressed", String(pressed));
      b.disabled = !active2 || !rows.length;
    }
    const progress = at("progress");
    progress.max = rows.length || 1;
    progress.value = done;
    const counts = done + " / " + rows.length + t(" \u5DF2\u901A\u8FC7", " passed");
    progress.setAttribute("aria-label", counts);
    at("counts").textContent = counts;
    const fragment = document.createDocumentFragment();
    if (active2)
      rows.forEach((r, i) => {
        if (onlyOpen && r.status === "passed") return;
        const el = make("div", void 0, "item"), b = make("button", void 0, "item-head");
        b.type = "button";
        b.dataset.id = r.id;
        const caption = make("span", void 0, "caption"), meta = make("span", void 0, "meta text-ui-sm");
        meta.append(icon("monitor"), document.createTextNode(platform(r) + " \xB7 " + method(r)));
        caption.append(make("span", r.target, "row-title text-ui-base"), meta);
        b.append(
          make("span", String(i + 1).padStart(2, "0"), "index mono text-ui-sm"),
          caption,
          badge(el, r),
          icon("chevron", "mini caret")
        );
        b.onclick = () => select(r.id);
        el.append(b);
        fragment.append(el);
      });
    list.replaceChildren(fragment);
    list.setAttribute("aria-label", t("\u9A8C\u6536\u9879", "Acceptance criteria"));
    if (hadFocus)
      Array.from(list.querySelectorAll("button")).find((b) => b.dataset.id === hadFocus)?.focus({ preventScroll: true });
    const summary = at("summary");
    summary.hidden = active2 && !!list.childElementCount;
    summary.textContent = offline ? t(
      "\u672A\u8FDE\u63A5 PiCode \u4F1A\u8BDD\u3002\u8BF7\u4ECE\u4F1A\u8BDD\u5DE5\u5177\u680F\u91CD\u65B0\u6253\u5F00\u3002",
      "Disconnected. Reopen from the session toolbar."
    ) : !sheet ? t("\u6B63\u5728\u8FDE\u63A5 PiCode\u2026", "Connecting to PiCode\u2026") : !sheet.ready ? t(
      "\u9A8C\u6536\u6A21\u5F0F\u672A\u5F00\u542F\u3002\u8BF7\u5728\u5F53\u524D\u4F1A\u8BDD\u7684\u6A21\u5F0F\u83DC\u5355\u9009\u62E9\u300C\u9700\u6C42\u9A8C\u6536\u300D\u3002",
      "Acceptance mode is off. Choose Acceptance in the session mode menu."
    ) : rows.length ? t("\u6CA1\u6709\u5F85\u5904\u7406\u7684\u9A8C\u6536\u9879\u3002", "No outstanding criteria.") : t(
      "\u5C1A\u65E0\u9A8C\u6536\u9879\u3002\u8BF7 Agent \u534F\u52A9\u4E3A\u5F53\u524D\u9700\u6C42\u62DF\u5B9A\u7B2C\u4E00\u9879\u3002",
      "No criteria yet. Ask the agent to propose the first one."
    );
  }
  function docMode(raw) {
    source = raw;
    at("doc-reading").hidden = raw;
    at("doc-source").hidden = !raw;
    button("doc-toggle").setAttribute("aria-pressed", String(raw));
    button("doc-toggle").textContent = raw ? t("\u9605\u8BFB", "Read") : t("\u6E90\u7801", "Source");
  }
  button("doc-toggle").onclick = () => docMode(!source);
  async function documentFor(r, viewId) {
    const epoch = ++readEpoch, section = at("doc-section"), reading = at("doc-reading"), raw = at("doc-source"), toggle = button("doc-toggle");
    section.hidden = !r.hasMarkdown;
    at("doc-title").textContent = t("\u6838\u9A8C\u8BF4\u660E", "Verification notes");
    docMode(false);
    raw.textContent = "";
    reading.replaceChildren();
    toggle.disabled = true;
    if (!r.hasMarkdown || !bridge) return;
    reading.textContent = t("\u6B63\u5728\u8BFB\u53D6\u8BF4\u660E\u2026", "Loading notes\u2026");
    try {
      const data = await bridge.call("readDocument", { viewId, ...guiRowRef(r) });
      if (epoch !== readEpoch) return;
      if (typeof data.markdown !== "string") throw Error("invalid_document");
      raw.textContent = data.markdown;
      renderMarkdown(reading, data.markdown);
      toggle.disabled = false;
    } catch {
      if (epoch === readEpoch)
        reading.textContent = t(
          "\u672A\u8BFB\u53D6\u5230\u6838\u9A8C\u8BF4\u660E\uFF0C\u8BF7\u8FD4\u56DE\u5217\u8868\u540E\u91CD\u65B0\u6253\u5F00\u3002",
          "Could not load notes. Return to the list and reopen this item."
        );
    }
  }
  function render() {
    document.documentElement.lang = lang;
    document.title = t("\u9700\u6C42\u9A8C\u6536\u5355", "Acceptance sheet");
    const r = row();
    if (selected && (!sheet?.ready || !r || offline)) {
      clearDetail();
    }
    at("list-page").hidden = !!selected;
    at("detail-page").hidden = !selected;
    if (!selected) drawList();
    else if (sheet && r) {
      at("ordinal").textContent = String(sheet.rows.indexOf(r) + 1).padStart(2, "0") + " / " + String(sheet.rows.length).padStart(2, "0");
      const key = sheet.viewId + ":" + r.token + ":" + lang;
      if (detailKey !== key) {
        detailKey = key;
        const editor = editing();
        if (editor && (editor.token !== r.token || editor.viewId !== sheet.viewId)) {
          const pending = busy.has(scopeKey(editor.viewId, editor.id));
          closeEditor();
          if (!pending)
            notice(
              t(
                "\u6B64\u9879\u5DF2\u66F4\u65B0\uFF0C\u8BF7\u6838\u5BF9\u540E\u91CD\u65B0\u586B\u5199\u3002",
                "This item changed. Review it before editing again."
              )
            );
        }
        paintDetail(r);
        void documentFor(r, sheet.viewId);
      }
    }
    buttons();
  }
  bridge = connect(
    (value) => {
      const v = value;
      if (v?.viewId !== sheet?.viewId) {
        clearDetail();
        onlyOpen = false;
        listY = 0;
        at("list-notice").hidden = at("detail-notice").hidden = true;
      }
      sheet = v && Array.isArray(v.rows) && typeof v.viewId === "string" ? v : void 0;
      render();
    },
    (theme, locale) => {
      document.documentElement.dataset.theme = theme;
      if (locale) setLocale(locale);
      render();
    },
    () => {
      offline = true;
      readEpoch++;
      render();
    }
  );
  if (!bridge) offline = true;
  render();
})();
