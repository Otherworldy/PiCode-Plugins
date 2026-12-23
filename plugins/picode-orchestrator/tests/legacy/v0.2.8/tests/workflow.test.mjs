import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkflow } from '../src/workflow.mjs';

const tools = { outcome: 'completed', hasTools: true, failedTools: 0 };
const prose = { ...tools, hasTools: false, hasFinalText: true, verdict: { status: 'passed' } };
const failedBatch = { ...tools, failedTools: 2 };

function start(options) {
  const workflow = createWorkflow(options);
  workflow.start();
  return workflow;
}

function enterExecution(workflow, handoff = {}) {
  assert.equal(workflow.handoffToExecutor(handoff), true);
  const turn = workflow.finishTurn(tools);
  assert.equal(turn.continue, true);
  assert.equal(workflow.phase, 'execute');
  return turn;
}

const lastReason = workflow => workflow.records.at(-1).reason;

test('starts idle and exposes read-only state and records', () => {
  const workflow = createWorkflow();
  assert.equal(workflow.phase, 'idle');
  assert.equal(workflow.pending, null);
  assert.deepEqual(workflow.records, []);
  assert.equal(workflow.handoffToExecutor(), false);
  assert.equal(workflow.handoffToPlanner(), false);
  assert.deepEqual(workflow.finishTurn(prose), { continue: false });

  workflow.start();
  assert.equal(workflow.phase, 'plan');
  assert.throws(() => { workflow.phase = 'done'; }, TypeError);
  assert.throws(() => { workflow.pending = {}; }, TypeError);
  assert.throws(() => { workflow.records = []; }, TypeError);
  assert.throws(() => { workflow.records[0].phase = 'done'; }, TypeError);
  assert.throws(() => workflow.records.pop(), TypeError);
  assert.equal(workflow.handoffToExecutor(), true);
  assert.throws(() => { workflow.pending.phase = 'done'; }, TypeError);
  workflow.start();
  assert.equal(workflow.pending.phase, 'execute');
  assert.deepEqual(workflow.records, [{ phase: 'plan', reason: 'started' }]);
});

test('queues both handoffs until the tool batch ends and settles a verified Review response', () => {
  const workflow = start();
  assert.equal(workflow.handoffToPlanner(), false);
  assert.deepEqual(workflow.finishTurn(tools), { continue: true });
  assert.equal(workflow.handoffToExecutor({
    goal: 'Fix search', plan: ['Inspect results', 'Update rendering'],
    verification: 'Run search tests', escalateWhen: 'The API contract changes',
  }), true);
  assert.equal(workflow.handoffToExecutor({ goal: 'Replace the plan' }), false);
  assert.equal(workflow.phase, 'plan');
  assert.deepEqual(workflow.pending, {
    phase: 'execute', reason: 'implementation',
    contract: { constraints: [], checks: [] },
    summary: 'Goal: Fix search\nPlan: Inspect results\nUpdate rendering\nVerification: Run search tests\nEscalate when: The API contract changes',
  });
  assert.deepEqual(workflow.records, [{ phase: 'plan', reason: 'started' }]);

  const executorTurn = workflow.finishTurn(tools);
  assert.equal(executorTurn.continue, true);
  assert.match(executorTurn.instruction, /Run search tests/);
  assert.equal(executorTurn.suppressResponse, undefined);
  assert.equal(workflow.phase, 'execute');
  assert.equal(workflow.pending, null);
  assert.equal(workflow.handoffToExecutor(), false);

  assert.equal(workflow.handoffToPlanner({
    reason: 'completed', summary: 'Search tests passed', changedFiles: ['src/search.mjs'],
  }), true);
  assert.equal(workflow.handoffToPlanner(), false);
  assert.equal(workflow.phase, 'execute');
  assert.equal(workflow.pending.phase, 'review');
  const reviewTurn = workflow.finishTurn(tools);
  assert.equal(reviewTurn.continue, true);
  assert.match(reviewTurn.instruction, /^Review:/);
  assert.match(reviewTurn.instruction, /Search tests passed/);
  assert.match(reviewTurn.instruction, /src\/search\.mjs/);
  assert.equal(workflow.phase, 'review');
  assert.equal(workflow.pending, null);
  assert.deepEqual(workflow.finishTurn(tools), { continue: true });
  assert.equal(workflow.phase, 'review');
  assert.deepEqual(workflow.finishTurn(prose), { continue: false });
  workflow.settle();
  assert.equal(workflow.phase, 'done');
  assert.deepEqual(workflow.records.map(({ phase }) => phase), ['plan', 'execute', 'review', 'done']);
});

test('a queued handoff cannot commit without a completed tool batch', () => {
  for (const [turn, phase] of [
    [prose, 'blocked'],
    [{ ...tools, outcome: 'aborted' }, 'idle'],
    [{ ...tools, outcome: 'failed' }, 'blocked'],
  ]) {
    const workflow = start();
    workflow.handoffToExecutor();
    assert.equal(workflow.finishTurn(turn).continue, false);
    assert.equal(workflow.phase, phase);
    assert.equal(workflow.pending, null);
    assert.equal(workflow.records.some(record => record.phase === 'execute'), false);
    workflow.start();
    enterExecution(workflow);
  }
});

test('a blocked Executor returns to planning and Planner can request revisions from review', () => {
  const workflow = start();
  enterExecution(workflow);
  assert.equal(workflow.handoffToPlanner({ reason: 'blocked', blockers: ['Fixture is unavailable'] }), true);
  assert.equal(workflow.pending.phase, 'plan');
  const replan = workflow.finishTurn(tools);
  assert.equal(replan.continue, true);
  assert.match(replan.instruction, /Fixture is unavailable/);
  assert.equal(workflow.phase, 'plan');

  enterExecution(workflow);
  workflow.handoffToPlanner({ reason: 'completed', blockers: [] });
  workflow.finishTurn(tools);
  assert.equal(workflow.phase, 'review');
  enterExecution(workflow, { goal: 'Address review feedback' });
});

test('an implicit return retains the Executor note and a legacy flag cannot skip Review', () => {
  for (const requireReview of [true, false]) {
    const workflow = start();
    enterExecution(workflow, { requireReview });
    const turn = workflow.finishTurn(prose);
    assert.equal(turn.continue, true);
    assert.equal(turn.suppressResponse, undefined);
    assert.match(turn.instruction, /^Review:/);
    assert.equal(workflow.phase, 'review');
    assert.deepEqual(workflow.finishTurn(prose), { continue: false });
    workflow.settle();
    assert.equal(workflow.phase, 'done');
  }
});

test('return reasons route to planning without requiring blockers', () => {
  for (const reason of ['verification_failed', 'unexpected_interface', 'design_choice', 'blocked', 'completed']) {
    const w = start();
    enterExecution(w);
    w.handoffToPlanner({ reason, summary: 'fixture' });
    w.finishTurn(tools);
    assert.equal(w.phase, reason === 'completed' ? 'review' : 'plan', reason);
  }
  const w = start();
  enterExecution(w);
  w.handoffToPlanner({ reason: 'completed', blockers: ['unresolved'] });
  w.finishTurn(tools);
  assert.equal(w.phase, 'plan');
});

test('mixed completion goes to Review explicitly marked unverified', () => {
  const w = start();
  enterExecution(w);
  w.handoffToPlanner({ reason: 'completed' });
  assert.match(w.finishTurn(failedBatch).instruction, /unverified/);
  assert.equal(w.phase, 'review');
});

test('empty Review gets one correction; error and truncation cannot finalize a stale answer', () => {
  const empty = { ...prose, hasFinalText: false };
  const w = start();
  enterExecution(w);
  w.finishTurn(prose);
  assert.match(w.finishTurn(empty).instruction, /^Review:/);
  assert.ok(w.finishTurn(empty).notice);
  w.settle();
  assert.equal(lastReason(w), 'empty-review');
  for (const interrupted of [{ ...prose, outcome: 'error' }, { ...prose, truncated: true }]) {
    const w = start();
    enterExecution(w);
    w.finishTurn(prose);
    w.finishTurn(prose);
    w.finishTurn(interrupted);
    assert.equal(w.phase, 'review');
    w.settle();
    assert.equal(w.phase, 'blocked');
  }
});

test('guidance pending during prose stays with the current role', () => {
  const w = start();
  for (const role of ['plan', 'execute', 'review']) {
    assert.equal(w.phase, role);
    assert.deepEqual(w.finishTurn({ ...prose, pendingUser: true }), { continue: true });
    assert.equal(w.phase, role);
    if (role === 'plan') enterExecution(w);
    else w.finishTurn(prose);
  }
  w.settle();
  assert.equal(w.phase, 'done');
});

test('Planner can answer directly only before implementation', () => {
  const w = start();
  assert.deepEqual(w.finishTurn({ ...prose, verdict: undefined }), { continue: false });
  w.settle();
  assert.equal(w.phase, 'done');
  w.start();
  enterExecution(w);
  w.handoffToPlanner({ reason: 'blocked' });
  w.finishTurn(tools);
  assert.equal(w.finishTurn(prose).continue, true);
  assert.equal(w.phase, 'review');
  assert.equal(w.finishTurn({ ...prose, verdict: undefined }).suppressResponse, true);
  assert.ok(w.finishTurn({ ...prose, verdict: undefined }).notice);
  assert.equal(w.phase, 'blocked');
});

test('repeated failing batches recover to Planner and a clean batch resets the streak', () => {
  const workflow = start();
  enterExecution(workflow);
  assert.deepEqual(workflow.finishTurn(failedBatch), { continue: true });
  assert.equal(workflow.phase, 'execute');
  assert.deepEqual(workflow.finishTurn(tools), { continue: true });
  assert.deepEqual(workflow.finishTurn(failedBatch), { continue: true });
  const recovery = workflow.finishTurn(failedBatch);
  assert.equal(recovery.continue, true);
  assert.match(recovery.instruction, /Planner.*tool failures/);
  assert.equal(workflow.phase, 'plan');
  assert.equal(lastReason(workflow), 'tool-failures');
  assert.deepEqual(workflow.finishTurn(failedBatch), { continue: true });
  assert.deepEqual(workflow.finishTurn(failedBatch), { continue: false });
  assert.equal(workflow.phase, 'blocked');
});

test('repeated failures while reviewing block instead of completing', () => {
  const workflow = start({ maxConsecutiveFailures: 1 });
  enterExecution(workflow);
  workflow.finishTurn(prose);
  assert.deepEqual(workflow.finishTurn(failedBatch), { continue: false });
  assert.equal(workflow.phase, 'blocked');
});

test('long execution checks in without spending rework budget', () => {
  const workflow = start({ maxRevisions: 1 });
  enterExecution(workflow);
  for (let i = 1; i <= 30; i++) {
    assert.equal(workflow.finishTurn({ ...tools, didWork: true }).continue, true);
    assert.equal(workflow.phase, i % 12 ? 'execute' : 'plan');
    if (workflow.phase === 'plan') {
      assert.equal(workflow.checking, true);
      assert.equal(workflow.decideProgress({ action: 'continue', summary: 'Continue reading' }), true);
      workflow.finishTurn(tools);
      assert.equal(workflow.phase, 'execute');
    }
  }
  assert.equal(workflow.checkpoint.revisions, 0);
  assert.equal(workflow.handoffToPlanner({ reason: 'completed' }), true);
  assert.equal(workflow.finishTurn(tools).continue, true);
  assert.equal(workflow.phase, 'review');
  assert.deepEqual(workflow.finishTurn(prose), { continue: false });
  workflow.settle();
  assert.equal(workflow.phase, 'done');
});

test('explicit handoffs, automatic reclaim and failure recovery share the handoff limit', () => {
  for (const returnToPlanner of [
    workflow => {
      workflow.handoffToPlanner();
      return workflow.finishTurn(tools);
    },
    workflow => workflow.finishTurn(prose),
    workflow => workflow.finishTurn(failedBatch),
  ]) {
    const workflow = start({ maxHandoffs: 1, maxConsecutiveFailures: 1 });
    enterExecution(workflow);
    assert.equal(returnToPlanner(workflow).continue, false);
    assert.equal(workflow.phase, 'blocked');
    assert.equal(workflow.pending, null);
    assert.equal(lastReason(workflow), 'handoff-limit');
  }

  const workflow = start({ maxHandoffs: 0 });
  workflow.handoffToExecutor();
  assert.deepEqual(workflow.finishTurn(tools), { continue: false });
  assert.equal(lastReason(workflow), 'handoff-limit');
});

test('suspend, stop and fail clear pending state and permit a fresh start', () => {
  for (const [method, phase, reason] of [
    ['suspend', 'blocked', 'suspended'], ['stop', 'idle', 'stopped'], ['fail', 'blocked', 'failed'],
  ]) {
    const workflow = start({ maxHandoffs: 1 });
    enterExecution(workflow, { goal: 'Private goal', plan: 'Private plan' });
    workflow.handoffToPlanner({ reason: 'Private reason', summary: 'Private summary' });
    workflow[method]('Private diagnostic');
    assert.equal(workflow.phase, phase);
    assert.equal(workflow.pending, null);
    assert.equal(lastReason(workflow), reason);
    assert.doesNotMatch(JSON.stringify(workflow.records), /Private/);
    assert.deepEqual(workflow.finishTurn(tools), { continue: false });
    assert.equal(workflow.handoffToExecutor(), false);
    workflow.start();
    assert.deepEqual(workflow.records, [{ phase: 'plan', reason: 'started' }]);
    enterExecution(workflow);
  }
});

test('records omit the reason and details from committed handoffs', () => {
  const workflow = start();
  enterExecution(workflow, { goal: 'Private goal', verification: 'Private command' });
  workflow.handoffToPlanner({ reason: 'Private reason', changedFiles: ['Private path'] });
  workflow.finishTurn(tools);
  assert.doesNotMatch(JSON.stringify(workflow.records), /Private/);
});
