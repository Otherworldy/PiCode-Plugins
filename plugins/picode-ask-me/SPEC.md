# Ask Me 0.4 — question and answer contract

The default tool, `ask_user_question`, is a native `toolInteraction` v1 entry paired
with this package's isolated `session.interaction` page. The host owns the active
call, grants, media, review, confirmation and lifetime. No MCP, network service,
clipboard reader, filesystem attachment picker or secondary user message.

## Questions and presentation

- One call, one questionnaire. Keep questions short; use optional Markdown
  `context` for background, examples and comparisons. Preserve the established
  `question/header/options[].label/description/preview/multiSelect` input shape.
  Options can be omitted for an open question. Aim for 1–4 questions; allow up to
  32 fields and 32 choices per field, subject to the SDK's 64 KiB UTF-8 declaration.
- Assign stable positional field/option IDs. Each field accepts text and an image
  (and choice when options exist), independently; no answer is required. Do not
  require a model flag to let the user include a screenshot.
- Short labels are literal text. Question, context, option description and per-option
  preview render a local Markdown subset: headings, emphasis, lists, quotes, code and
  tables. No executable HTML, active links, remote resources or model-supplied CSS.
  Previews belong to one option and are independently expandable.
- The isolated page queries the two v1 capabilities and reads the host's active
  draft. It updates a complete field (selection **and** text) via the public SDK.
  It can focus a field's host image input or request review, never read image bytes,
  mint references, or confirm/cancel on a user's behalf. Non-image routes remain
  usable for choice and text; never substitute a path for an attachment.

## Transport and result

One Node child per invocation, stdin/stdout JSONL. The rich entry validates
`invoke.version === 1` and normalizes arguments before sending a single
`{type:"interaction",request:{version:1,title,fields,viewData}}`. Shared legacy
repairs for stringified arrays and whitespace still apply. No waiting timeout;
abort or EOF does not manufacture an answer.

An answer is `{status:"submitted",answers:[{fieldId,selected?,text?,images?}]}`
or `{status:"cancelled"}` in `answer.result`. Validate against the actual
declaration. Map option IDs back to their labels. Return text and confirmed
`{type:"imageRef",fieldId,ref}` blocks in field order; name every confirmed image
exactly once. No base64, paths, guessed choices, blank placeholders or second
tool call. Cancellation and accepted-empty are distinct. Never silently clip
user content to satisfy the result budget.

## Compatibility

`ask_user_question_text` is a separate native `ask` v2 contribution with its own
`ask` grant. Its 1–4 questions, 2–4 choices, reserved labels, single-select
previews, indexed-first answer mapping and legacy result wording are unchanged.
It is for initial text-only/tool-policy-constrained calls, not an automatic retry.
Do not register two tools with the same name. Hosts predating the new manifest
contract should use the existing 0.3.0 release; a mixed manifest is not a promise
of old-host installation compatibility.

Only the plugin and its offline, allowlisted ZIP change. The packaged browser
assets include the public SDK with the interaction API and the Markdown lexer;
installation and packing do not build or alter PiCode.
