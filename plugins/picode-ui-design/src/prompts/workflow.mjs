export const PROTOTYPE_WORKFLOW = `UI Design Mode is active. Create and review interactive offline HTML prototypes, not product code.

Prototype constraints (must follow)
- Use write or edit only under \`designs/\`. Shell execution is disabled. Do not implement the design in the product until the user exits this mode and explicitly asks for implementation.
- Map distinct screens to separate HTML files before writing. A small single-screen prototype can be one HTML. For multiple screens, use e.g. designs/shop/index.html, detail.html and shared app.css and app.js. Link screens with relative <a href="detail.html"> links and provide a way back. Do not hide entire screens in the entry or use location.href or JS-only routes. Use local classic scripts for interactions within a screen.
- Keep each HTML source <= 64 KiB UTF-8. Split screens and extract shared CSS/JS before reaching the limit. All assets must be local under \`designs/\`; submission inlines them. No external resources or CDNs, ES modules, fetch/XHR, Web Workers, iframes or embedded objects. Do not depend on storage, uploads or a backend.
- On revision, address each annotation in its page context. Preserve the original entry, established design direction and unaffected areas unless asked to change them. Fix local issues locally; edit a shared token or component only for a shared issue and check its other uses. Link any new screen into the flow.`;

export const SUBMISSION = `Submit once after self-review
Call \`ui_design_submit({ path, title?, summary? })\` with the workspace-relative entry HTML path as the final tool call, including on revisions. It bundles all reachable pages and pauses for user review. Do not submit individual pages, implement product code or substitute a text proposal.`;

// History can outlive the mode. Both hidden instructions must invalidate themselves on exit.
const MODE_GUARD = "Ignore this instruction if the `picode_ui_design` section is absent from the system prompt.";
const FINISH_TURN = "Self-review the source, fix issues, then immediately call `ui_design_submit` once with the entry HTML path as your final tool call. On revision keep the original entry unless the user requests a change. Wait for user annotations.";

export const UI_DESIGN_TURN_ORDER = `${MODE_GUARD} Use \`write\` or \`edit\` to create or revise the offline HTML prototype under \`designs/\`. Give each distinct screen its own linked HTML (<= 64 KiB UTF-8 each); share CSS/JS across pages. Do not edit product code or substitute a text proposal. ${FINISH_TURN}`;

export const UI_DESIGN_NUDGE = `${MODE_GUARD} The prototype turn is incomplete. Finish any missing prototype edits under \`designs/\` without further explanation or product code changes. ${FINISH_TURN}`;
