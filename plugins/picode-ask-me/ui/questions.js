import { renderMarkdown } from "./markdown.js";
import { message } from "./messages.js";

export function renderQuestions(root, api, draft, imageStatus) {
  const doc = root.ownerDocument;
  function add(parent, tag, className) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    parent.append(el);
    return el;
  }
  function button(parent, key, action, style) {
    const el = add(parent, "button", style);
    el.type = "button";
    message(el, key);
    el.addEventListener("click", action);
    return el;
  }

  root.replaceChildren();
  const images = imageStatus === "enabled";
  message(
    add(root, "p", "guide"),
    images ? "guide" : imageStatus === "not_granted" ? "noGrant" : "noImages",
  );
  const cards = add(root, "div", "cards");
  const footer = add(root, "footer");
  const review = button(footer, "review", showReview, "primary");
  const status = add(footer, "p", "status");
  status.setAttribute("role", "status");
  const retry = button(footer, "retry", () => {
    for (const [id, value] of failed) pending.set(id, value);
    failed.clear();
    void drain();
  });

  // setField REPLACES both text and selected IDs. Serialize writes and coalesce only superseded
  // snapshots of the same field; a slow receipt must not roll the visible controls back.
  const pending = new Map(),
    failed = new Map();
  let writing = false,
    reviewing = false,
    notice = "";
  function update() {
    const key = failed.size ? "failed" : writing ? "saving" : notice;
    if (key) message(status, key);
    else {
      delete status.dataset.msg;
      status.textContent = "";
    }
    status.hidden = !key;
    retry.hidden = !failed.size;
    review.disabled = writing || reviewing || failed.size > 0;
  }
  async function drain() {
    if (writing) return;
    writing = true;
    update();
    try {
      while (pending.size) {
        const [id, value] = pending.entries().next().value;
        pending.delete(id);
        try {
          if ((await api.setField(value)).kind !== "draft") throw Error("Not saved");
        } catch {
          if (!pending.has(id)) failed.set(id, value);
        }
      }
    } finally {
      writing = false;
      update();
    }
  }
  async function showReview() {
    if (writing || reviewing || failed.size) return;
    reviewing = true;
    update();
    try {
      notice = (await api.review()).kind === "ok" ? "confirm" : "reviewError";
    } catch {
      notice = "reviewError";
    } finally {
      reviewing = false;
      update();
    }
  }

  const { fields, viewData } = draft.request;
  fields.forEach((f, index) => {
    const meta = viewData?.[f.id] ?? {};
    const previous = draft.fields.find((item) => item.fieldId === f.id);
    const card = add(cards, "section", "card");
    const top = add(card, "div", "eyebrow");
    add(top, "span", "number").textContent =
      String(index + 1).padStart(2, "0") + " / " + fields.length;
    if (meta.header) add(top, "span", "chip").textContent = meta.header;
    const mode = f.options ? (f.multiple ? "multi" : "single") : "open";
    message(add(top, "span", "mode"), mode);
    const prompt = add(card, "div", "prompt");
    prompt.id = f.id + "-prompt";
    card.setAttribute("aria-labelledby", prompt.id);
    renderMarkdown(prompt, f.label);
    if (meta.context) renderMarkdown(add(card, "div", "context"), meta.context);

    const inputs = [];
    let clear;
    function changed() {
      const selected = inputs.filter((input) => input.checked).map((input) => input.value);
      if (clear) clear.hidden = !selected.length;
      pending.set(f.id, { fieldId: f.id, ...(f.options && { selected }), text: note.value });
      failed.delete(f.id);
      notice = "";
      void drain();
    }
    if (f.options) {
      const choices = add(card, "fieldset", "choices");
      message(add(choices, "legend", "sr-only"), mode);
      for (const opt of f.options) {
        const row = add(choices, "div", "choice");
        const label = add(row, "label", "pick");
        const input = add(label, "input");
        input.type = f.multiple ? "checkbox" : "radio";
        input.name = f.id;
        input.value = opt.id;
        input.checked = previous?.selected?.includes(opt.id) ?? false;
        inputs.push(input);
        add(label, "span").textContent = opt.label;
        input.addEventListener("change", changed);
        const detail = meta.details?.[opt.id];
        if (detail?.description) {
          const desc = add(row, "div", "description");
          desc.id = f.id + "-" + opt.id + "-desc";
          renderMarkdown(desc, detail.description);
          input.setAttribute("aria-describedby", desc.id);
        }
        if (detail?.preview) {
          const fold = add(row, "details");
          message(add(fold, "summary"), "preview");
          renderMarkdown(add(fold, "div", "preview"), detail.preview);
        }
      }
      clear = button(
        choices,
        "clear",
        () => {
          for (const input of inputs) input.checked = false;
          changed();
        },
        "quiet",
      );
      clear.hidden = !inputs.some((input) => input.checked);
    }
    const noteLabel = add(card, "label", "note-label");
    const note = add(card, "textarea");
    note.id = f.id + "-note";
    noteLabel.htmlFor = note.id;
    message(noteLabel, "note");
    note.rows = 2;
    note.value = previous?.text ?? "";
    note.addEventListener("input", changed);

    if (images)
      button(
        card,
        "attach",
        async () => {
          try {
            notice = (await api.focusImage(f.id)).kind === "ok" ? "imageHint" : "noImages";
          } catch {
            notice = "noImages";
          }
          update();
        },
        "attach",
      );
  });
  update();
}
