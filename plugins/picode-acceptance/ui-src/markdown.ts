import { t } from "./dom.ts";
// Pinned offline UMD builds shipped in ui/vendor, loaded before the panel script.
declare const marked: {
  Marked: new (options: {
    gfm: boolean;
    renderer: Record<"html" | "image", (token: { text: string }) => string>;
  }) => { parse: (src: string) => string };
};
declare const DOMPurify: {
  isSupported: boolean;
  sanitize: (html: string, options: Record<string, unknown>) => DocumentFragment;
};
function escapeText(text: string) {
  const el = document.createElement("span");
  el.textContent = text;
  return el.innerHTML;
}
const parser = new marked.Marked({
  gfm: true,
  renderer: { html: ({ text }) => escapeText(text), image: ({ text }) => escapeText(text) },
});
export function renderMarkdown(target: HTMLElement, source: string) {
  if (!DOMPurify.isSupported) {
    target.textContent = source;
    return;
  }
  const fragment = DOMPurify.sanitize(parser.parse(source), {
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
      "td",
    ],
    ALLOWED_ATTR: ["start"],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
  });
  for (const table of fragment.querySelectorAll("table")) {
    const wrap = document.createElement("div");
    wrap.className = "md-table";
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", t("核验说明表格", "Verification notes table"));
    table.replaceWith(wrap);
    wrap.append(table);
  }
  target.replaceChildren(fragment);
}
