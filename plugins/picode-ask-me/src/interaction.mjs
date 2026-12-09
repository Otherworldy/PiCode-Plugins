import {
  isToolInteractionRequest,
  matchesInteractionFields,
  matchesInteractionImages,
} from "../ui/vendor/picode.js";
import {
  ASK_INPUT_SCHEMA,
  MAX_PREVIEW_LENGTH,
  MAX_RICH_ITEMS,
  formatAskResult,
  normalizeQuestions,
} from "./questions.mjs";

export const RICH_DESCRIPTION = [
  "Use this questionnaire for missing user decisions. Ask the questions together as function arguments, then wait for the result.",
  "Usually ask 1–4 concise questions. Add optional Markdown context (short lists, tables, fenced code) when it helps compare choices.",
  "Options are optional. Keep labels short and literal; use description for trade-offs and preview for an expandable example of that option only.",
  "Set multiSelect for independent choices. Every field also accepts a written note and, when the host permits, screenshots, even without a selection.",
  "Do not add Other, upload instructions, file paths, base64 or image Markdown as substitutes for user attachments. Do not re-ask after cancellation.",
].join(" ");

export const RICH_SCHEMA = structuredClone(ASK_INPUT_SCHEMA);
const list = RICH_SCHEMA.properties.questions;
list.maxItems = MAX_RICH_ITEMS;
list.description = "Group related questions; prefer 1–4. The complete declaration must fit 64 KiB.";
list.items.required = ["question"];
const props = list.items.properties;
props.question.description =
  "A concise, self-contained question in the user's language. Put longer material in context.";
props.context = {
  type: "string",
  maxLength: MAX_PREVIEW_LENGTH,
  description: "Optional Markdown background, comparison table or code sample.",
};
props.options.minItems = 0;
props.options.maxItems = MAX_RICH_ITEMS;
props.options.description =
  "Optional choices; omit for an open question. Do not add a custom-answer option.";
props.options.items.properties.description.description =
  "Optional Markdown explanation of this choice and its trade-offs.";
props.options.items.properties.preview.description =
  "Optional expandable Markdown example for this option only (single- or multi-select).";

function prepare(input) {
  const normalized = normalizeQuestions(input, { rich: true });
  if (!normalized.ok) return normalized;

  const viewData = {};
  const fields = normalized.questions.map(
    ({ question, options, multiSelect, header, context }, i) => {
      const id = "q" + (i + 1);
      const details = {};
      const choices = options.map(({ label, description, preview }, j) => {
        const key = "o" + (j + 1);
        if (description || preview)
          details[key] = { ...(description && { description }), ...(preview && { preview }) };
        return { id: key, label };
      });
      if (header || context || Object.keys(details).length) {
        viewData[id] = {
          ...(header && { header }),
          ...(context && { context }),
          ...(Object.keys(details).length && { details }),
        };
      }
      return {
        id,
        label: question,
        accepts: choices.length ? ["choice", "text", "image"] : ["text", "image"],
        ...(choices.length && { options: choices }),
        ...(multiSelect && { multiple: true }),
      };
    },
  );
  const request = {
    version: 1,
    title: "Ask Me",
    fields,
    ...(Object.keys(viewData).length && { viewData }),
  };
  if (!isToolInteractionRequest(request))
    return {
      ok: false,
      message:
        "Error: shorten the questionnaire, context or previews to fit the 64 KiB interaction budget",
    };
  return { ok: true, frame: { type: "interaction", request } };
}

function answer({ request }, value) {
  if (!matchesInteractionFields(request, value))
    return { type: "error", message: "Error: invalid host answer for this questionnaire" };
  if (value.status === "cancelled" || !value.answers.length) {
    return {
      type: "result",
      text: formatAskResult({ cancelled: value.status === "cancelled", answers: [] }),
    };
  }
  // Host supplies the field label immediately before each resolved image. Never convert an image-only answer into text.
  for (const compact of [false, true]) {
    const content = [];
    for (const a of value.answers) {
      const f = request.fields.find((field) => field.id === a.fieldId);
      if (a.selected || a.text) {
        const lines = [compact ? f.id : f.id + ". " + f.label];
        if (a.selected) {
          if (compact) lines.push("Options: " + a.selected.map((id) => id.slice(1)).join(", "));
          else {
            const labels = a.selected.map(
              (id) => f.options.find((option) => option.id === id).label,
            );
            lines.push("Selected: " + (labels.length === 1 ? labels[0] : JSON.stringify(labels)));
          }
        }
        if (a.text) lines.push(a.text);
        const previous = content.at(-1);
        if (compact && previous?.type === "text") previous.text += "\n\n" + lines.join("\n");
        else content.push({ type: "text", text: lines.join("\n") });
      }
      for (const { ref } of a.images ?? []) content.push({ type: "imageRef", fieldId: f.id, ref });
    }
    const result = { type: "result", content };
    if (matchesInteractionImages(value, result)) return result;
  }
  return {
    type: "error",
    message: "Error: confirmed answer exceeds the result budget; nothing was truncated",
  };
}

export const richProtocol = { prepare, answer };
