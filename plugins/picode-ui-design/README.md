# picode-ui-design

A native PiCode plugin for creating and reviewing interactive, offline HTML prototypes under `designs/`. Approval does **not** start implementation.

## Using UI Design Mode

1. Enable **Isolated Offline HTML Preview** in Settings → Plugins. The host must support session modes (M1+) and isolated previews (M2+).
2. Enter `/ui-design` and describe a screen or workflow. Give each distinct screen its own HTML. For example:

   ```text
   designs/shop/
     index.html      product list, <a href="detail.html">View product</a>
     detail.html     product details, <a href="cart.html">Add to cart</a>
     cart.html       cart, <a href="index.html">Continue shopping</a>
     app.css         shared styles
     app.js          local interactions
   ```

3. Submit **once**, e.g. `ui_design_submit({ path: "designs/shop/index.html" })`. The review includes the entry and every page reachable through relative `<a href>` or `<area href>` links, including nested paths and return links. JavaScript-only routes are not discovered. The tool reports HTML edited this run but not linked. A small, single-screen HTML is valid: there is **no minimum page count**.
4. Switch to **Interact** to follow links and try controls, or **Annotate** to mark elements and text. Each page keeps its own annotations and unfinished notes across page switches and reopening the panel in the same running session. Settling the review, replacing its revision, switching branches or restarting the host clears these temporary drafts.
5. The review has one primary button. With no annotations, **Finish** approves the prototype and exits UI Design Mode without starting implementation. Add an annotation on any page and the same button becomes **Send back**: it sends feedback grouped by page and keeps the mode active. Removing the last annotation switches it back to **Finish**. For text-only feedback, open **Annotations → Global comment**, type your note and click **Add**. **Dismiss** ends just the review. If an approved review cannot exit the mode, retry the exit without approving again. Manually leaving the mode makes a pending review read-only.

### Built-in design guidance

`/ui-design` automatically guides the model on both initial designs and revisions. Describe the audience, main task and any required style in your own language. For example: “Design a compact order queue for dispatchers. Keep delayed shipments easy to spot and let me clear filters on mobile.” No separate skill, settings or extra model call is needed.

The model is instructed to respect explicit requirements and existing product conventions, share design tokens and components across screens, make the main interaction work offline and keep unrelated areas stable during annotation-driven edits. It should review the source for layout, accessibility and flow before submitting. This is guidance, not a visual validation gate: use **Interact** and the viewport presets to check the rendered result.

To verify which build ran, start a fresh `/ui-design` conversation and check the system message’s `sections.picode_ui_design` in the session JSONL. Its first content line should identify the installed version, e.g. `[picode-ui-design@0.4.6 design-guidance]`, followed by the guidance including `Source self-review before submission`. The marker confirms prompt injection, not the quality of the result.

### If a submitted review does not appear

Open the review from the **original conversation’s toolbar**. The panel reads that session’s review directly if the initial state is missing; **Refresh review** is read-only and does not submit a new revision. If the panel reports a lost connection, close the review tab and any other plugin tabs in the same PiCode window, then reopen it from the toolbar. This matters on desktop 5.0.0-beta.4, where another mounted plugin tab can close the new tab’s communication port. Do not exit the mode or ask the model to regenerate the prototype.

If a draft **could not be loaded**, click **Retry** before annotating. If edits are **only in this panel**, keep it open: retry the save, or use **Send back** once the feedback is ready. Closing or updating the plugin can lose edits that have not been saved.

### Size and offline rules

| Limit | Scope |
| --- | --- |
| 64 KiB UTF-8 | Each HTML **source**, before resource inlining. Writes and growing edits are checked; each page gets a split reminder at 48 KiB once per turn. Every linked page is checked again at submit. Split screens or move CSS and JS to shared files instead of minifying the entry. |
| 1.8 MiB | Each self-contained **bundled page**, including inline resources. |
| 4 MiB | All bundled pages in a revision combined (a shared asset embedded on two pages counts twice). |
| 512 / 4096 UTF-8 bytes | Optional submit title / summary. |
| 64 KiB | Each serialized page-draft save or feedback call (UTF-8, including metadata). Oversized edits stay in the open panel. Drafts share a 512 KiB budget per review. |

Keep stylesheets, classic scripts, images, fonts and media in `designs/`. At submit time the bundler resolves local references, embeds assets, preserves local script scheduling and SVG fragments, and rejects missing files, external resource references it encounters, disallowed embeds and over-budget pages. External hyperlinks are not fetched. This is **not a static audit of arbitrary JavaScript**: runtime network requests such as `fetch`/XHR and workers are unsupported and blocked by the isolated frame's CSP. Do not rely on dynamic module loading, storage, uploads, a backend, or shell execution.

Desktop, tablet and mobile viewport presets give the preview real 1280, 768 and 390 CSS-pixel widths; a narrower review pane scrolls horizontally. Use **Full** to fit the pane.

## Development

Requires Node 24.14+ (24.x), npm, and Python 3 for packaging.

```sh
npm ci
npx playwright-core install chromium
npm run build:ui
npm test
npm run pack
```

`dist/` contains the installable ZIP, SHA-256 and local marketplace catalogue. Browser tests use the project's pinned Playwright and a managed Chromium or system Chrome; set `PICODE_BROWSER_EXECUTABLE_PATH` for another installation. The CI job requires browser tests to run (`PICODE_REQUIRE_BROWSER=1`), builds and tests the shipped UI, then packages it. The real SDK manifest validator additionally runs when a built PiCode checkout is available (set `PICODE_REPO_ROOT`); the plugin's own manifest contract tests always run. See [SPEC.md](SPEC.md) for runtime contracts.
