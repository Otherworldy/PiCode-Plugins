import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { extname, posix } from "node:path";
import {
  UI_DESIGN_MAX_BUNDLE_BYTES,
  UI_DESIGN_MAX_PAGE_BYTES,
  UI_DESIGN_MAX_SOURCE_BYTES,
  sourceSizeError,
  deriveTitleFromPath,
  resolveUiDesignHtmlPath,
  resolveUiDesignPath,
} from "./ui-design-state.mjs";

const HTML_EXTENSIONS = new Set([".html", ".htm"]);

const MIME_BY_EXTENSION = new Map([
  [".avif", "image/avif"],
  [".bmp", "image/bmp"],
  [".css", "text/css"],
  [".eot", "application/vnd.ms-fontobject"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".json", "application/json"],
  [".mp3", "audio/mpeg"],
  [".mp4", "video/mp4"],
  [".ogg", "audio/ogg"],
  [".otf", "font/otf"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".ttf", "font/ttf"],
  [".wav", "audio/wav"],
  [".webm", "video/webm"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);

function escapeAttribute(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function unescapeAttribute(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function escapeStyleContent(css) {
  return css.replace(/<\/style/gi, "<\\/style");
}

function escapeScriptContent(js) {
  return js.replace(/<\/script/gi, "<\\/script");
}

function isExternalUrl(reference) {
  const value = String(reference || "").trim();
  if (!value) return false;
  if (/^(?:data|blob|about):/i.test(value)) return false;
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value);
}

function isInlineUrl(reference) {
  const value = String(reference || "").trim();
  return !value || value.startsWith("#") || /^(?:data|blob|about):/i.test(value);
}

function splitReference(reference) {
  const value = String(reference || "").trim();
  const hashIndex = value.indexOf("#");
  const queryIndex = value.indexOf("?");
  let cut = value.length;
  if (hashIndex >= 0) cut = Math.min(cut, hashIndex);
  if (queryIndex >= 0) cut = Math.min(cut, queryIndex);
  return value.slice(0, cut);
}

function resolveReference(reference, fromPath, cwd) {
  const rawPath = splitReference(reference);
  if (!rawPath) return null;
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    decoded = rawPath;
  }
  if (decoded.startsWith("/")) {
    return resolveUiDesignPath(`designs/${decoded.slice(1)}`, cwd);
  }
  if (decoded === "designs" || decoded.startsWith("designs/")) {
    return resolveUiDesignPath(decoded, cwd);
  }
  const baseDir = posix.dirname(fromPath);
  const combined = posix.normalize(posix.join(baseDir === "." ? "" : baseDir, decoded));
  if (combined.startsWith("../") || combined === "..") return null;
  return resolveUiDesignPath(combined, cwd);
}

function budgetError(context) {
  return new Error(`Bundled page ${context.pagePath} exceeds the ${context.limitLabel}. Split linked screens or reduce their assets.`);
}

async function readBounded(file, limit, kind, tooLarge, signal) {
  signal?.throwIfAborted();
  let handle;
  try {
    handle = await open(file.absolutePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    throw new Error(`Missing prototype ${kind}: ${file.relativePath}`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`Not a regular prototype ${kind}: ${file.relativePath}`);
    if (info.size > limit) throw tooLarge(info.size);
    // Do not let a growing file defeat the stat check.
    const bytes = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > info.size) throw new Error(`File changed during submission, retry: ${file.relativePath}`);
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function readTextFile(file, context) {
  return (await readBounded(file, context.remaining, "file", () => budgetError(context), context.signal)).toString("utf8");
}

function fragmentOf(reference) {
  const i = reference.indexOf("#");
  return i < 0 ? "" : reference.slice(i);
}

async function inlineFileAsDataUri(resolved, context, reference = "") {
  const mime = MIME_BY_EXTENSION.get(extname(resolved.relativePath).toLowerCase()) || "application/octet-stream";
  const prefix = `data:${mime};base64,`;
  const fragment = fragmentOf(reference);
  const limit = 3 * Math.floor((context.remaining - prefix.length - Buffer.byteLength(fragment)) / 4);
  const bytes = await readBounded(resolved, limit, "asset", () => budgetError(context), context.signal);
  return prefix + bytes.toString("base64") + fragment;
}

async function replaceAsync(input, pattern, context, replacer) {
  const parts = [];
  let length = 0;
  let end = 0;
  const append = (part) => {
    length += Buffer.byteLength(part);
    if (length > context.remaining) throw budgetError(context);
    parts.push(part);
  };
  for (const match of input.matchAll(pattern)) {
    append(input.slice(end, match.index));
    append(await replacer(...match, { ...context, remaining: context.remaining - length }));
    end = match.index + match[0].length;
  }
  append(input.slice(end));
  return parts.join("");
}

async function rewriteCss(css, basePath, context, ancestors = []) {
  if (/@import/i.test(css)) {
    css = await replaceAsync(
      css,
      /@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^'")\s;]+))\s*\)?\s*([^;]*);/gi,
      context,
      async (match, doubleQuoted, singleQuoted, bare, media, rest) => {
        const reference = doubleQuoted ?? singleQuoted ?? bare ?? "";
        if (!reference || isInlineUrl(reference)) return match;
        if (isExternalUrl(reference)) {
          throw new Error(
            `External CSS @import is not allowed in offline prototypes: ${reference} (${basePath})`,
          );
        }
        const imported = resolveReference(reference, basePath, context.cwd);
        if (!imported) {
          throw new Error(`CSS @import must stay inside designs/: ${reference} (${basePath})`);
        }
        const nested = await loadCssFile(imported, rest, ancestors);
        const mediaQuery = String(media || "").trim();
        return mediaQuery && mediaQuery !== "all" ? `@media ${mediaQuery}{${nested}}` : nested;
      },
    );
  }

  if (/url\(/i.test(css)) {
    css = await replaceAsync(
      css,
      /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")]*))\s*\)/gi,
      context,
      async (match, doubleQuoted, singleQuoted, bare, rest) => {
        const reference = (doubleQuoted ?? singleQuoted ?? bare ?? "").trim();
        if (!reference || isInlineUrl(reference)) return match;
        if (isExternalUrl(reference)) {
          throw new Error(
            `External CSS asset is not allowed in offline prototypes: ${reference} (${basePath})`,
          );
        }
        const asset = resolveReference(reference, basePath, context.cwd);
        if (!asset) {
          throw new Error(`CSS asset must stay inside designs/: ${reference} (${basePath})`);
        }
        return `url("${await inlineFileAsDataUri(asset, rest, reference)}")`;
      },
    );
  }

  return css;
}

// Branch-local ancestry permits diamond imports while rejecting true cycles.
async function loadCssFile(cssFile, context, ancestors = []) {
  if (ancestors.includes(cssFile.relativePath)) {
    throw new Error(`Circular CSS @import: ${cssFile.relativePath}`);
  }
  if (ancestors.length >= 64) throw new Error(`CSS @import nesting exceeds 64 files: ${cssFile.relativePath}`);
  return rewriteCss(await readTextFile(cssFile, context), cssFile.relativePath, context, [
    ...ancestors,
    cssFile.relativePath,
  ]);
}

function findTagEnd(html, start) {
  let quote = "";
  for (let index = start + 1; index < html.length; index += 1) {
    const char = html[index];
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ">") return index;
  }
  return -1;
}

function parseAttributes(text) {
  const attributes = [];
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = pattern.exec(text))) {
    attributes.push({
      name: match[1].toLowerCase(),
      value:
        match[2] !== undefined
          ? unescapeAttribute(match[2])
          : match[3] !== undefined
            ? unescapeAttribute(match[3])
            : match[4] !== undefined
              ? unescapeAttribute(match[4])
              : undefined,
    });
  }
  return attributes;
}

function parseTag(raw) {
  const match = /^<\s*(\/?)\s*([A-Za-z][A-Za-z0-9:-]*)([\s\S]*?)(\/?)\s*>$/.exec(raw);
  if (!match) return null;
  return {
    closing: Boolean(match[1]),
    name: match[2].toLowerCase(),
    attributes: parseAttributes(match[3]),
    selfClosing: Boolean(match[4]),
  };
}

function getAttribute(attributes, name) {
  const target = name.toLowerCase();
  const found = attributes.find((attribute) => attribute.name === target);
  return found ? found.value : undefined;
}

function setAttribute(attributes, name, value) {
  const target = name.toLowerCase();
  const found = attributes.find((attribute) => attribute.name === target);
  if (found) {
    found.value = value;
    return;
  }
  attributes.push({ name: target, value });
}

function removeAttribute(attributes, name) {
  const target = name.toLowerCase();
  for (let index = attributes.length - 1; index >= 0; index -= 1) {
    if (attributes[index].name === target) attributes.splice(index, 1);
  }
}

function renderTag(tag) {
  const attributes = tag.attributes
    .map((attribute) =>
      attribute.value === undefined
        ? attribute.name
        : `${attribute.name}="${escapeAttribute(attribute.value)}"`,
    )
    .join(" ");
  const body = `${tag.name}${attributes ? ` ${attributes}` : ""}`;
  if (tag.closing) return `</${body}>`;
  return `<${body}${tag.selfClosing ? " /" : ""}>`;
}

function extractTitle(html) {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match) return "";
  return unescapeAttribute(match[1].replace(/<[^>]+>/g, "").trim());
}

function enqueuePage(reference, context) {
  if (isInlineUrl(reference) || isExternalUrl(reference) || !splitReference(reference)) return;
  const resolved = resolveReference(reference, context.pagePath, context.cwd);
  if (!resolved) throw new Error(`Page link must stay inside designs/: ${reference} (${context.pagePath})`);
  if (!HTML_EXTENSIONS.has(extname(resolved.relativePath).toLowerCase())) return;
  if (context.queued.has(resolved.relativePath)) return;
  context.queued.add(resolved.relativePath);
  context.queue.push(resolved);
}

async function inlineResourceAttribute(tag, attributeName, context) {
  const attribute = tag.attributes.find((item) => item.name === attributeName.toLowerCase());
  if (!attribute || attribute.value === undefined) return;
  const reference = attribute.value.trim();
  if (!reference || isInlineUrl(reference)) return;
  if (isExternalUrl(reference)) {
    throw new Error(
      `External ${attributeName} is not allowed in offline prototypes: ${reference} (${context.pagePath})`,
    );
  }
  const resolved = resolveReference(reference, context.pagePath, context.cwd);
  if (!resolved) {
    throw new Error(
      `${attributeName} must stay inside designs/: ${reference} (${context.pagePath})`,
    );
  }
  attribute.value = await inlineFileAsDataUri(resolved, context, reference);
}

async function inlineSrcset(tag, context) {
  const attribute = tag.attributes.find((item) => item.name === "srcset");
  if (!attribute || attribute.value === undefined) return;
  const source = attribute.value;
  const output = [];
  let pos = 0, used = 0;
  while (pos < source.length) {
    while (pos < source.length && /[,\s]/.test(source[pos])) pos++;
    if (pos === source.length) break;
    const start = pos;
    const data = source.slice(pos, pos + 5).toLowerCase() === "data:";
    while (pos < source.length && !/\s/.test(source[pos]) && (data || source[pos] !== ",")) pos++;
    let url = source.slice(start, pos);
    const trailingComma = data && url.endsWith(",");
    if (trailingComma) url = url.slice(0, -1);
    const descriptorStart = pos;
    if (!trailingComma) while (pos < source.length && source[pos] !== ",") pos++;
    const descriptor = source.slice(descriptorStart, pos).trim();
    if (!isInlineUrl(url)) {
      if (isExternalUrl(url)) throw new Error(`External srcset is not allowed in offline prototypes: ${url} (${context.pagePath})`);
      const resolved = resolveReference(url, context.pagePath, context.cwd);
      if (!resolved) throw new Error(`srcset must stay inside designs/: ${url} (${context.pagePath})`);
      url = await inlineFileAsDataUri(resolved, { ...context, remaining: context.remaining - used }, url);
    }
    const candidate = descriptor ? `${url} ${descriptor}` : url;
    used += Buffer.byteLength(candidate) + (output.length ? 2 : 0);
    if (used > context.remaining) throw budgetError(context);
    output.push(candidate);
  }
  attribute.value = output.join(", ");
}

async function inlineCssText(css, cssPath, context) {
  return rewriteCss(css, cssPath, context, [cssPath]);
}

async function processLink(tag, raw, context) {
  const rel = String(getAttribute(tag.attributes, "rel") || "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const href = getAttribute(tag.attributes, "href");
  if (!href) return raw;

  if (rel.includes("stylesheet")) {
    if (isInlineUrl(href)) return raw;
    if (isExternalUrl(href)) {
      throw new Error(
        `External stylesheet is not allowed in offline prototypes: ${href} (${context.pagePath})`,
      );
    }
    const resolved = resolveReference(href, context.pagePath, context.cwd);
    if (!resolved) {
      throw new Error(`Stylesheet must stay inside designs/: ${href} (${context.pagePath})`);
    }
    const css = await loadCssFile(resolved, context);
    const media = getAttribute(tag.attributes, "media");
    const source = escapeAttribute(resolved.relativePath);
    return `<style data-pn-source="${source}"${media ? ` media="${escapeAttribute(media)}"` : ""}>${escapeStyleContent(css)}</style>`;
  }

  if (rel.includes("icon")) {
    if (isInlineUrl(href)) return raw;
    await inlineResourceAttribute(tag, "href", context);
    removeAttribute(tag.attributes, "integrity");
    removeAttribute(tag.attributes, "crossorigin");
    return renderTag(tag);
  }

  if (
    rel.some((value) =>
      ["preconnect", "dns-prefetch", "prefetch", "preload", "modulepreload", "manifest"].includes(
        value,
      ),
    )
  ) {
    return "";
  }

  return raw;
}

async function processScript(tag, content, context) {
  const src = getAttribute(tag.attributes, "src");
  const isModule = String(getAttribute(tag.attributes, "type") || "").trim().toLowerCase() === "module";
  const checkModule = (code) => {
    if (isModule && /\b(?:import\s*(?:[({*'"]|[\w$]+\s+from\b)|export\s*(?:[\w$*{]))/.test(code)) {
      throw new Error(`ES module imports/exports are not supported in offline prototypes: ${src || context.pagePath}. Use a classic local script.`);
    }
  };
  if (!src) {
    checkModule(content);
    return `${renderTag(tag)}${content}</script>`;
  }
  if (isInlineUrl(src)) return `${renderTag(tag)}${content}</script>`;
  if (isExternalUrl(src)) {
    throw new Error(
      `External script is not allowed in offline prototypes: ${src} (${context.pagePath})`,
    );
  }
  const resolved = resolveReference(src, context.pagePath, context.cwd);
  if (!resolved) {
    throw new Error(`Script must stay inside designs/: ${src} (${context.pagePath})`);
  }
  const code = await readTextFile(resolved, context);
  checkModule(code);
  removeAttribute(tag.attributes, "src");
  removeAttribute(tag.attributes, "integrity");
  removeAttribute(tag.attributes, "crossorigin");
  setAttribute(tag.attributes, "data-pn-source", resolved.relativePath);
  if (tag.attributes.some(({ name }) => name === "defer" || name === "async")) {
    // These flags have native scheduling semantics only on an external classic script.
    const bytes = Buffer.from(code);
    if (4 * Math.ceil(bytes.length / 3) + 28 > context.remaining) throw budgetError(context);
    setAttribute(tag.attributes, "src", "data:text/javascript;base64," + bytes.toString("base64"));
    return `${renderTag(tag)}</script>`;
  }
  return `${renderTag(tag)}${escapeScriptContent(code)}</script>`;
}

async function processTag(tag, raw, context) {
  if (tag.closing) return raw;
  const name = tag.name;

  if (name === "base") return "";
  if (name === "meta") {
    const httpEquiv = String(getAttribute(tag.attributes, "http-equiv") || "").toLowerCase();
    if (httpEquiv === "refresh") return "";
  }
  if (name === "link") return processLink(tag, raw, context);
  if (name === "iframe" || name === "frame" || name === "object" || name === "embed") {
    throw new Error(
      `Embedded <${name}> elements are not supported in offline prototypes (${context.pagePath})`,
    );
  }

  let changed = false;

  for (const attributeName of ["src", "poster"]) {
    const attribute = tag.attributes.find((item) => item.name === attributeName);
    if (!attribute || attribute.value === undefined) continue;
    const before = attribute.value;
    await inlineResourceAttribute(tag, attributeName, context);
    if (attribute.value !== before) changed = true;
  }

  if (name === "img" || name === "source") {
    const attribute = tag.attributes.find((item) => item.name === "srcset");
    if (attribute && attribute.value !== undefined) {
      const before = attribute.value;
      await inlineSrcset(tag, context);
      if (attribute.value !== before) changed = true;
    }
  }

  if (name === "use" || name === "image") {
    for (const attributeName of ["href", "xlink:href"]) {
      const attribute = tag.attributes.find((item) => item.name === attributeName);
      if (!attribute || attribute.value === undefined) continue;
      const before = attribute.value;
      await inlineResourceAttribute(tag, attributeName, context);
      if (attribute.value !== before) {
        changed = true;
        if (name === "use" && attribute.value.startsWith("data:image/svg+xml;base64,")) {
          setAttribute(tag.attributes, "data-pn-svg", attribute.value);
          removeAttribute(tag.attributes, attributeName);
          context.hasSprite = true;
        }
      }
    }
  }

  if (name === "a" || name === "area") {
    const href = getAttribute(tag.attributes, "href");
    if (href) enqueuePage(href, context);
  }

  const styleAttribute = tag.attributes.find((item) => item.name === "style");
  if (styleAttribute && styleAttribute.value !== undefined) {
    const before = styleAttribute.value;
    styleAttribute.value = await inlineCssText(before, context.pagePath, context);
    if (styleAttribute.value !== before) changed = true;
  }

  return changed ? renderTag(tag) : raw;
}

// This code belongs to the isolated child, never the plugin page. Keeping the sprite
// an external image avoids importing its markup into the active document.
const RESTORE_SPRITES = `<script>(function () {
  const urls = new Map();
  for (const use of document.querySelectorAll("use[data-pn-svg]")) {
    const src = use.getAttribute("data-pn-svg");
    const hash = src.indexOf("#");
    const data = hash < 0 ? src : src.slice(0, hash);
    if (!data.startsWith("data:image/svg+xml;base64,")) continue;
    let url = urls.get(data);
    if (!url) {
      const bytes = Uint8Array.from(atob(data.slice(data.indexOf(",") + 1)), c => c.charCodeAt(0));
      url = URL.createObjectURL(new Blob([bytes], { type: "image/svg+xml" }));
      urls.set(data, url);
    }
    use.setAttribute("href", url + (hash < 0 ? "" : src.slice(hash)));
    use.removeAttribute("data-pn-svg");
  }
})();</script>`;

async function rewriteHtml(html, context) {
  const parts = [];
  const append = (part) => {
    context.remaining -= Buffer.byteLength(part);
    if (context.remaining < 0) throw budgetError(context);
    parts.push(part);
  };
  let index = 0;

  while (index < html.length) {
    const tagStart = html.indexOf("<", index);
    if (tagStart < 0) {
      append(html.slice(index));
      break;
    }
    append(html.slice(index, tagStart));

    if (html.startsWith("<!--", tagStart)) {
      const end = html.indexOf("-->", tagStart + 4);
      const stop = end < 0 ? html.length : end + 3;
      append(html.slice(tagStart, stop));
      index = stop;
      continue;
    }

    const tagEnd = findTagEnd(html, tagStart);
    if (tagEnd < 0) {
      append(html.slice(tagStart));
      break;
    }
    const raw = html.slice(tagStart, tagEnd + 1);

    const tag = /^<[!?]/.test(raw) ? null : parseTag(raw);
    if (!tag) {
      append(raw);
      index = tagEnd + 1;
      continue;
    }

    if (!tag.closing && !tag.selfClosing && (tag.name === "script" || tag.name === "style")) {
      const closingPattern = new RegExp(`</${tag.name}\\s*>`, "i");
      const rest = html.slice(tagEnd + 1);
      const closingMatch = closingPattern.exec(rest);
      const content = closingMatch ? rest.slice(0, closingMatch.index) : rest;
      if (tag.name === "style") {
        const css = await inlineCssText(content, context.pagePath, context);
        append(`${raw}${escapeStyleContent(css)}</style>`);
      } else {
        append(await processScript(tag, content, context));
      }
      index = tagEnd + 1 + content.length + (closingMatch ? closingMatch[0].length : 0);
      continue;
    }

    if (tag.closing && tag.name === "body" && context.hasSprite) {
      append(RESTORE_SPRITES);
      context.hasSprite = false;
    }
    append(await processTag(tag, raw, context));
    index = tagEnd + 1;
  }

  if (context.hasSprite) append(RESTORE_SPRITES);
  return parts.join("");
}

/**
 * Bundle a multi-file prototype into offline-ready HTML pages.
 *
 * The entry page and every HTML page reachable through <a href> / <area href>
 * links are rewritten so that stylesheets, scripts, images, fonts, and media
 * from `designs/` are inlined. External resources and unsupported embeds fail
 * loudly so the model can fix the prototype instead of silently shipping a
 * broken preview.
 */
export async function bundleUiDesignPrototype({
  entryPath,
  cwd,
  maxPageBytes = UI_DESIGN_MAX_PAGE_BYTES,
  maxBundleBytes = UI_DESIGN_MAX_BUNDLE_BYTES,
  signal,
} = {}) {
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw new Error("A workspace directory is required to bundle the prototype.");
  }
  const entry = resolveUiDesignHtmlPath(entryPath, cwd);
  if (!entry) {
    throw new Error(
      "Invalid UI prototype path: the entry must resolve strictly inside workspace designs/ and end with .html or .htm.",
    );
  }

  const context = {
    cwd,
    queue: [entry],
    queued: new Set([entry.relativePath]),
    signal,
  };
  const pages = [];
  let totalBytes = 0;

  for (let i = 0; i < context.queue.length; i++) {
    const page = context.queue[i];
    const source = (await readBounded(page, UI_DESIGN_MAX_SOURCE_BYTES, "page",
      (bytes) => new Error(sourceSizeError(page.relativePath, bytes)), signal)).toString("utf8");

    if (!source.trim()) {
      throw new Error(`UI prototype file contains only whitespace: ${page.relativePath}`);
    }

    const remaining = Math.min(maxPageBytes, maxBundleBytes - totalBytes);
    const limitLabel = remaining === maxPageBytes
      ? `${(maxPageBytes / 1048576).toFixed(1)} MiB preview limit`
      : `${(maxBundleBytes / 1048576).toFixed(1)} MiB bundle limit`;
    const pageContext = { ...context, pagePath: page.relativePath, remaining, limitLabel };
    const html = await rewriteHtml(source, pageContext);
    const bytes = Buffer.byteLength(html, "utf8");
    if (bytes > maxPageBytes) {
      throw new Error(
        `Bundled page ${page.relativePath} is ${(bytes / (1024 * 1024)).toFixed(2)} MiB, over the ${(maxPageBytes / (1024 * 1024)).toFixed(1)} MiB preview limit. Split large assets or reduce inline data.`,
      );
    }
    totalBytes += bytes;
    if (totalBytes > maxBundleBytes) {
      throw new Error(
        `Bundled prototype is over the ${(maxBundleBytes / (1024 * 1024)).toFixed(0)} MiB review limit. Reduce pages or asset sizes.`,
      );
    }

    pages.push({
      path: page.relativePath,
      title: extractTitle(html) || deriveTitleFromPath(page.relativePath),
      html,
    });
  }

  if (pages.length === 0) {
    throw new Error("The prototype entry page produced no reviewable pages.");
  }

  return {
    entryPath: entry.relativePath,
    pages,
    totalBytes,
  };
}
