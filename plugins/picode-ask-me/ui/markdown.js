import { lexer } from "./vendor/marked.js";

// Tokens, not HTML: no model-provided element name, attribute, URL or style enters the DOM.
export function renderMarkdown(target, source) {
  const doc = target.ownerDocument;
  const fragment = doc.createDocumentFragment();
  let remaining = 2500;
  const node = (parent, tag) => {
    if (--remaining < 0) throw Error("display budget");
    const child = doc.createElement(tag);
    parent.append(child);
    return child;
  };
  function draw(parent, tokens) {
    for (const t of tokens) {
      switch (t.type) {
        case "space":
        case "def":
          break;
        case "heading":
          draw(node(parent, "h" + Math.min(6, t.depth + 1)), t.tokens);
          break;
        case "paragraph":
          draw(node(parent, "p"), t.tokens);
          break;
        case "strong":
        case "em":
        case "del":
        case "blockquote":
          draw(node(parent, t.type), t.tokens);
          break;
        case "hr":
        case "br":
          node(parent, t.type);
          break;
        case "code":
          node(node(parent, "pre"), "code").textContent = t.text;
          break;
        case "codespan":
          node(parent, "code").textContent = t.text;
          break;
        case "list": {
          const list = node(parent, t.ordered ? "ol" : "ul");
          if (t.ordered && Number.isSafeInteger(t.start)) list.start = t.start;
          for (const item of t.items) draw(node(list, "li"), item.tokens);
          break;
        }
        case "checkbox":
          parent.append(t.checked ? "☑ " : "☐ ");
          break;
        case "table": {
          const scroll = node(parent, "div");
          scroll.className = "table-scroll";
          scroll.tabIndex = 0;
          const table = node(scroll, "table");
          const header = node(node(table, "thead"), "tr");
          for (const cell of t.header) draw(node(header, "th"), cell.tokens);
          const body = node(table, "tbody");
          for (const row of t.rows) {
            const tr = node(body, "tr");
            for (const cell of row) draw(node(tr, "td"), cell.tokens);
          }
          break;
        }
        case "link":
          draw(parent, t.tokens);
          break;
        case "image":
          parent.append(t.text || "▧");
          break;
        case "text":
          if (t.tokens) draw(parent, t.tokens);
          else parent.append(t.text);
          break;
        default:
          parent.append(t.text ?? t.raw ?? "");
      }
    }
  }
  target.classList.add("md");
  try {
    draw(fragment, lexer(source, { gfm: true, breaks: true }));
    target.replaceChildren(fragment);
  } catch {
    target.textContent = source;
    target.classList.add("literal");
  }
}
