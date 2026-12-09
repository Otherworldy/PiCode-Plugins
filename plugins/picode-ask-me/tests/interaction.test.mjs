import assert from "node:assert/strict";
import { test } from "node:test";
import { RICH_RUNTIME_PATH, withRuntime } from "./native-harness.mjs";
import { richProtocol } from "../src/interaction.mjs";

const questions = [
  {
    question: "Which workflow?",
    header: "Plan",
    context: "Compare **both** options.",
    multiSelect: true,
    options: [{ label: "Fast", description: "Less work", preview: "Example 1" }, { label: "Safe" }],
  },
  { question: "Where is the problem?" },
  { question: "Any other context?" },
];
const image = (n) => ({
  ref: "ti_" + String(n).padStart(32, "0"),
  mime: "image/png",
  displayName: "screenshot.png",
});
const prepare = (qs = questions) => richProtocol.prepare({ questions: qs });
const respond = (frame, answers) => richProtocol.answer(frame, { status: "submitted", answers });

test("no image opt-in from the model; open questions and choice metadata do not duplicate the question body", () => {
  const { ok, frame } = prepare(JSON.stringify(questions));
  assert.ok(ok);
  assert.equal(frame.type, "interaction");
  assert.deepEqual(frame.request.fields[0], {
    id: "q1",
    label: questions[0].question,
    accepts: ["choice", "text", "image"],
    options: [
      { id: "o1", label: "Fast" },
      { id: "o2", label: "Safe" },
    ],
    multiple: true,
  });
  assert.deepEqual(frame.request.fields[1], {
    id: "q2",
    label: questions[1].question,
    accepts: ["text", "image"],
  });
  assert.deepEqual(frame.request.viewData.q1, {
    header: "Plan",
    context: questions[0].context,
    details: { o1: { description: "Less work", preview: "Example 1" } },
  });
});

test("real child returns each confirmed image at its own field, in order and only once", async () => {
  await withRuntime(async (rt) => {
    rt.send({ type: "invoke", version: 1, args: { questions } });
    assert.deepEqual(await rt.nextMessage(() => true), prepare().frame);
    rt.send({
      type: "answer",
      result: {
        status: "submitted",
        answers: [
          { fieldId: "q1", selected: ["o2", "o1"], text: "keep both, please", images: [image(1)] },
          { fieldId: "q2", images: [image(2), image(3)] },
        ],
      },
    });
    assert.deepEqual(await rt.nextMessage(() => true), {
      type: "result",
      content: [
        { type: "text", text: 'q1. Which workflow?\nSelected: ["Safe","Fast"]\nkeep both, please' },
        { type: "imageRef", fieldId: "q1", ref: image(1).ref },
        { type: "imageRef", fieldId: "q2", ref: image(2).ref },
        { type: "imageRef", fieldId: "q2", ref: image(3).ref },
      ],
    });
    assert.equal(await rt.exited, 0);
  }, RICH_RUNTIME_PATH);
});

test("only an image, empty, omitted questions and cancelled stay distinct", () => {
  const { frame } = prepare();
  assert.deepEqual(respond(frame, [{ fieldId: "q2", images: [image(1)] }]), {
    type: "result",
    content: [{ type: "imageRef", fieldId: "q2", ref: image(1).ref }],
  });
  assert.match(respond(frame, []).text, /submitted no answers/i);
  assert.match(richProtocol.answer(frame, { status: "cancelled" }).text, /declined/i);
  const onlyThird = respond(frame, [{ fieldId: "q3", text: "one note" }]);
  assert.deepEqual(onlyThird.content, [{ type: "text", text: "q3. Any other context?\none note" }]);
});

test("keeps comma-bearing labels atomic and preserves a near-budget note with its image", () => {
  const { frame } = prepare([
    { question: "Q".repeat(3900), multiSelect: true, options: [{ label: "A, B" }, { label: "C" }] },
  ]);
  const answer = { fieldId: "q1", selected: ["o1", "o2"], images: [image(1)] };
  assert.match(respond(frame, [answer]).content[0].text, /Selected: \["A, B","C"\]/);
  const note = "a".repeat(64_000);
  const result = respond(frame, [{ ...answer, text: note }]);
  assert.deepEqual(result.content, [
    { type: "text", text: "q1\nOptions: 1, 2\n" + note },
    { type: "imageRef", fieldId: "q1", ref: image(1).ref },
  ]);
});

test("rejects legacy envelopes, unknown choices/fields, out-of-order fields, duplicates and draft references", () => {
  const { frame } = prepare();
  for (const value of [
    { answers: { answer_0: "Safe" } },
    { cancelled: true },
    ...[
      [{ fieldId: "q2", selected: ["o1"] }],
      [{ fieldId: "q1", selected: ["wrong"] }],
      [{ fieldId: "q9", text: "?" }],
      [
        { fieldId: "q2", text: "a" },
        { fieldId: "q1", text: "b" },
      ],
      [
        { fieldId: "q1", images: [image(2)] },
        { fieldId: "q2", images: [image(2)] },
      ],
      [{ fieldId: "q2", images: [{ ...image(2), ref: "td_" + "1".repeat(32) }] }],
    ].map((answers) => ({ status: "submitted", answers })),
  ])
    assert.equal(richProtocol.answer(frame, value).type, "error");
});

test("declaration budgets count UTF-8 including metadata; invalid input never opens either questionnaire", async () => {
  assert.equal(prepare([{ question: "Only?", multiSelect: true }]).ok, false);
  assert.equal(prepare([{ question: "Only?", context: {} }]).ok, false);
  assert.equal(prepare([{ question: "Only?", options: "bad" }]).ok, false);
  assert.ok(prepare(Array.from({ length: 32 }, (_, i) => ({ question: "Q" + i }))).ok);
  assert.equal(prepare(Array.from({ length: 33 }, (_, i) => ({ question: "Q" + i }))).ok, false);
  const large = [
    { question: "A?", context: "字".repeat(12_000) },
    { question: "B?", context: "字".repeat(12_000) },
  ];
  await withRuntime(async (rt) => {
    rt.send({ type: "invoke", version: 1, args: { questions: large } });
    const message = await rt.nextMessage(() => true);
    assert.equal(message.type, "error");
    assert.match(message.message, /64 KiB/);
    assert.equal(await rt.exited, 0);
  }, RICH_RUNTIME_PATH);
});
