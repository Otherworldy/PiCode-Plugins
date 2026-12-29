import assert from "node:assert/strict";
import { it } from "node:test";
import { UI_DESIGN_NUDGE, UI_DESIGN_SYSTEM_PROMPT, UI_DESIGN_TURN_ORDER } from "../src/prompts/index.mjs";
import { UI_DESIGN_MAX_SOURCE_BYTES } from "../src/ui-design-state.mjs";

it("keeps the offline, single-screen and linked-screen contracts ahead of one final entry submission", () => {
  const prompt = UI_DESIGN_SYSTEM_PROMPT;
  assert.match(prompt, /`designs\/`/);
  assert.match(prompt, /single-screen.*one HTML/i);
  assert.match(prompt, /relative <a href=/);
  assert.match(prompt, /shared app\.css and app\.js/);
  assert.match(prompt, /No external resources.*fetch\/XHR/);
  assert.ok(prompt.includes(`${UI_DESIGN_MAX_SOURCE_BYTES / 1024} KiB UTF-8`));
  assert.match(prompt, /original entry.*unaffected areas/i);
  assert.match(prompt, /ui_design_submit.*entry HTML path.*final tool call/);
});

it("includes task, contextual, visual and UX guidance once, then a source check before submission", () => {
  const prompt = UI_DESIGN_SYSTEM_PROMPT;
  for (const topic of [
    "explicit requirements", "established design system", "developer tools", "Commerce:",
    "CSS custom properties", "keyboard-operable", "prefers-reduced-motion", "nested cards",
    "Source self-review", "ui_design_submit",
  ]) {
    assert.equal(prompt.split(topic).length - 1, 1, topic);
  }
  assert.match(prompt, /1280.*768.*390 CSS px/);
  assert.match(prompt, /Do not .*claim browser testing/);
  assert.ok(prompt.indexOf("Source self-review") < prompt.indexOf("ui_design_submit"));
});

it("keeps hidden turn orders and nudges scoped, short and consistent about review before submission", () => {
  for (const instruction of [UI_DESIGN_TURN_ORDER, UI_DESIGN_NUDGE]) {
    assert.match(instruction, /Ignore .*`picode_ui_design`.*absent/);
    assert.match(instruction, /self-review.*fix.*`ui_design_submit` once.*entry HTML.*final tool call/i);
    assert.match(instruction, /original entry unless the user requests a change/i);
    assert.doesNotMatch(instruction, /CSS custom properties|WCAG|multi-file offline HTML/);
  }
});
