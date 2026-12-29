import pkg from "../../package.json" with { type: "json" };
import { PROTOTYPE_WORKFLOW, SUBMISSION } from "./workflow.mjs";
import { DESIGN_THINKING, CONTEXTUAL_DESIGN } from "./design-thinking.mjs";
import { VISUAL_DESIGN } from "./visual-design.mjs";
import { INTERACTION_DESIGN } from "./interaction-design.mjs";
import { ANTI_PATTERNS, QUALITY_REVIEW } from "./quality-review.mjs";

export { UI_DESIGN_TURN_ORDER, UI_DESIGN_NUDGE } from "./workflow.mjs";

// Only the mode section carries the full guidance. Hidden messages survive in session history.
export const UI_DESIGN_SYSTEM_PROMPT = [
  `[${pkg.name}@${pkg.version} design-guidance]`,
  PROTOTYPE_WORKFLOW,
  DESIGN_THINKING,
  CONTEXTUAL_DESIGN,
  VISUAL_DESIGN,
  INTERACTION_DESIGN,
  ANTI_PATTERNS,
  QUALITY_REVIEW,
  SUBMISSION,
].join("\n\n");
