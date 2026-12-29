export const ANTI_PATTERNS = `Avoid unthinking defaults
- Do not add welcome banners, KPI cards, decorative charts, badges, icons or marketing copy to fill space. Do not hide the user's actual work below an oversized introduction.
- Avoid nested cards, identical rounded tiles, gradients, glass effects, heavy shadows and repeated entrance animations as automatic styling. Use them when the brief, brand or information structure warrants them.
- Do not add key controls that look functional but lead nowhere. Don't conceal missing content through clipping, tiny text or unexplained disabled controls.`;

export const QUALITY_REVIEW = `Source self-review before submission
Silently inspect the authored source and correct issues within scope before submitting. Do not output a checklist or claim browser testing, user testing or accessibility certification based on source alone.
- Trace the main task and a relevant edge case, including keyboard access, recovery and return. Verify each enabled action has a working target or handler and each dialog has a reachable trigger. Check that menus stay usable after scrolling and feedback matches the resulting state.
- For lists with drill-down or row actions, trace two different items. Do details, related records and confirmations match the selected object and scope? Never silently route different items to the same fixed example.
- Cut redundant copy: if removing a sentence changes nothing about what users understand or can do, omit it. Preserve requested content, accessible labels, critical conditions, risks and recovery steps.
- Check hierarchy, alignment, type, contrast, spacing, component states and consistency across screens. Remove unrelated decoration and check that requested changes did not alter unrelated work.
- Reason through layouts at the review presets (1280, 768 and 390 CSS px) and the requested target sizes. Check long text, dense and sparse content, wrapping, overlap, clipping and sticky elements obscuring actions or focus.
- Check that the entry reaches every intended screen, references resolve to local assets and the source stays within the prototype limits.`;
