import { createVerification, validChecks, validReports } from './verification.mjs';

const returnReasons = new Set(['completed', 'verification_failed', 'unexpected_interface', 'design_choice', 'blocked']);

function text(value) {
  if (Array.isArray(value)) {
    return value.filter(item => typeof item === 'string' && item.trim()).join('\n');
  }
  return typeof value === 'string' ? value.trim() : '';
}

function details(fields) {
  return Object.entries(fields).flatMap(([label, value]) => {
    const content = text(value);
    return content ? [`${label}: ${content}`] : [];
  }).join('\n');
}

export function createWorkflow({ maxHandoffs = 6, maxConsecutiveFailures = 2 } = {}) {
  for (const [name, value, minimum] of [
    ['maxHandoffs', maxHandoffs, 0],
    ['maxConsecutiveFailures', maxConsecutiveFailures, 1],
  ]) {
    if (!Number.isSafeInteger(value) || value < minimum) {
      throw new RangeError(`${name} must be a safe integer >= ${minimum}`);
    }
  }

  let phase = 'idle';
  let pending = null;
  let records = [];
  let handoffs = 0;
  let consecutiveFailures = 0;
  let corrected = false;
  let reviewAnswered = false;
  let checks = [], revision = 0, ledger = createVerification();
  let lastTransition = null, caveat = null, recentRefs = [];

  const active = () => phase === 'plan' || phase === 'execute' || phase === 'review';
  const record = reason => records.push(Object.freeze({ phase, reason }));

  function move(nextPhase, reason) {
    phase = nextPhase;
    pending = null;
    reviewAnswered = false;
    record(reason);
  }

  function nextTurn(instruction, suppressResponse, transition, reason, cause = reason, checkId) {
    if (transition && handoffs >= maxHandoffs) {
      move('blocked', 'handoff-limit');
      return suppressResponse ? { continue: false, suppressResponse: true } : { continue: false };
    }
    if (transition) {
      lastTransition = Object.freeze({ from: phase, to: transition, cause, ...(checkId ? { checkId } : {}) });
      ledger.resetStreaks();
      handoffs++;
      consecutiveFailures = 0;
      corrected = false;
      move(transition, reason);
    }
    return {
      continue: true,
      ...(instruction ? { instruction } : {}),
      ...(suppressResponse ? { suppressResponse: true } : {}),
    };
  }

  function forgetEvidence() {
    checks = []; recentRefs = [];
    ledger.release();
  }
  const reviewInstruction = 'Review: Inspect cited evidence against the requested verification. A successful inspection or an Executor claim is not proof by itself. State what is supported and what remains unverified. If a check failed, use handoff_to_executor for revisions or explain the blocker; do not claim success.';

  return Object.freeze({
    get phase() { return phase; },
    get pending() { return pending; },
    get records() { return Object.freeze(records.slice()); },
    get hasChecks() { return checks.length > 0; },
    get verification() { return { ...ledger.snapshot(), caveat }; },
    get lastTransition() { return lastTransition; },
    get evidenceHint() {
      return active() && recentRefs.length ? 'Recent evidence refs: ' + JSON.stringify(recentRefs) + '. ' + ledger.summary() : '';
    },

    start() {
      if (active()) return;
      records = [];
      checks = []; revision = 0; ledger = createVerification();
      lastTransition = null; caveat = null; recentRefs = [];
      handoffs = 0;
      consecutiveFailures = 0;
      corrected = false;
      move('plan', 'started');
    },

    // Caller diagnostics can include secrets. Records only use fixed reason codes.
    suspend(_reason) { if (active()) move('blocked', 'suspended'); forgetEvidence(); },
    stop(_reason) { if (phase !== 'idle') move('idle', 'stopped'); forgetEvidence(); },
    fail(_reason) { if (phase !== 'blocked') move('blocked', 'failed'); forgetEvidence(); },

    settle() {
      if (phase === 'review' && reviewAnswered) move('done', 'completed');
      else if (active()) move('blocked', 'failed');
      forgetEvidence();
    },

    handoffToExecutor({ goal, plan, verification, escalateWhen, checks: proposed } = {}, callId) {
      if ((phase !== 'plan' && phase !== 'review') || pending || (proposed !== undefined && !validChecks(proposed))) return false;
      pending = Object.freeze({
        phase: 'execute',
        reason: 'implementation', ...(callId && { callId }),
        ...(proposed && { checks: structuredClone(proposed) }),
        summary: details({ Goal: goal, Plan: plan, Verification: verification, 'Escalate when': escalateWhen }),
      });
      return true;
    },

    handoffToPlanner({ reason, summary, changedFiles, blockers, results } = {}, callId) {
      if (phase !== 'execute' || pending || (results !== undefined && !validReports(results))) return false;
      pending = Object.freeze({
        phase: reason === 'completed' && !text(blockers) ? 'review' : 'plan',
        reason: text(reason) || 'executor-return', ...(callId && { callId }),
        ...(results && { results: structuredClone(results) }),
        summary: details({ Summary: summary, 'Changed files': changedFiles, Blockers: blockers }),
      });
      return true;
    },

    finishTurn({ outcome, hasTools = false, failedTools = 0, hasFinalText = false, pendingUser = false, truncated = false, evidence = [], handoffConfirmed = true } = {}) {
      if (!active()) return { continue: false };
      reviewAnswered = false;
      // The SDK owns retry and overflow recovery. Do not switch roles on a failed attempt.
      if (outcome === 'error' || (outcome === 'completed' && truncated)) {
        pending = null;
        return { continue: false };
      }
      if (outcome !== 'completed') {
        move(outcome === 'aborted' ? 'idle' : 'blocked', outcome === 'aborted' ? 'stopped' : 'turn-failed');
        return { continue: false };
      }

      const observed = checks.length && (phase === 'execute' || phase === 'review')
        ? ledger.observe(evidence, maxConsecutiveFailures) : {};

      if (hasTools) recentRefs = observed.refs ?? [];
      if (pending) {
        if (!hasTools) {
          move('blocked', 'missing-tool-batch');
          return { continue: false, suppressResponse: true };
        }
        if (!handoffConfirmed) {
          move('blocked', 'unconfirmed-handoff');
          return { continue: false, notice: '交接工具没有返回匹配的成功结果，编排已暂停。' };
        }
        const { phase: target, reason, summary } = pending;
        if (target === 'execute') {
          const proposed = pending.checks ?? checks;
          const turn = nextTurn('', false, target, 'handoff-to-executor');
          if (!turn.continue) return turn;
          checks = proposed;
          ledger = createVerification(checks, ++revision);
          caveat = null; recentRefs = [];
          const criteria = checks.map(c => c.id + ': ' + c.expect);
          return { ...turn, instruction: ['Executor: Implement and verify the plan.', summary, ...criteria,
            ...(checks.length ? ['Use results with current-revision tool call IDs; do not invent evidence.'] : [])].filter(Boolean).join('\n') };
        }
        const reportOK = ledger.report(pending.results);
        if (!reportOK) caveat = 'invalid-evidence';
        if (target === 'review' && failedTools > 0) caveat = 'mixed-batch';
        const instruction = target === 'plan'
          ? 'Planner: Resolve the reported issue and revise the plan, then use handoff_to_executor.'
          : reviewInstruction;
        const conflict = target === 'review' && failedTools > 0
          ? 'Completion is unverified: the same tool batch contains failed results. Inspect them before accepting the work.'
          : '';
        const context = [instruction, conflict, !reportOK && 'Some evidence references were unavailable or did not match; do not rely on them.',
          `Reason: ${reason}`, summary, ledger.summary()].filter(Boolean).join('\n');
        const cause = reason === 'completed' && target === 'plan' ? 'blocked' : returnReasons.has(reason) ? reason : 'executor-return';
        return nextTurn(context, false, target, 'handoff-to-planner', cause);
      }

      if (observed.failedCheck || observed.stalled) {
        const cause = observed.failedCheck ? 'check-failed' : 'execution-stalled';
        if (phase === 'execute') {
          const issue = observed.failedCheck ? observed.failedCheck + ' failed in separate verification batches.' : 'The same unassigned operation repeatedly failed without progress (not a failed acceptance check).';
          return nextTurn('Planner: Control has already returned to you. ' + issue + ' Inspect the tool results, revise the plan and use handoff_to_executor. ' + ledger.summary(),
            false, 'plan', cause, cause, observed.failedCheck);
        }
        move('blocked', cause);
        return { continue: false, notice: '验收连续受阻，编排已暂停；请检查验证结果后继续。' };
      }
      // A new Planner is diagnosing the old plan, not executing its checks. Legacy plans retain the batch fallback.
      consecutiveFailures = (!checks.length || phase === 'plan') && hasTools && failedTools > 0 ? consecutiveFailures + 1 : 0;
      if (consecutiveFailures >= maxConsecutiveFailures) {
        if (phase === 'execute') {
          return nextTurn('Planner: Control has already returned to you after repeated Executor tool failures. Inspect the failures and revise the plan, then use handoff_to_executor to resume implementation.', false, 'plan', 'tool-failures');
        }
        move('blocked', 'tool-failures');
        return { continue: false };
      }
      if (hasTools || pendingUser) return nextTurn();

      // Keep the original Executor note in context; only Review delivers the final answer.
      if (phase === 'execute') return nextTurn([reviewInstruction, ledger.summary()].filter(Boolean).join('\n'), false, 'review', 'executor-finished');
      if (phase === 'review') {
        if (!hasFinalText) {
          if (corrected) {
            move('blocked', 'empty-review');
            return { continue: false, notice: '验收模型在提示后仍未给出最终答复。编排已暂停；请检查验收模型后重新发送。' };
          }
          corrected = true;
          record('review-correction');
          return nextTurn('Review: Give the user a non-empty final response with your verification result, or use handoff_to_executor if work remains.', true);
        }
        if (ledger.snapshot().failed > 0) {
          move('blocked', 'unresolved-check');
          return { continue: false, notice: '仍有验收项失败，本轮未通过；请查看验收结果并安排修订。' };
        }
        // A late guide can still arrive before settlement; keep Review as its receiver.
        reviewAnswered = true;
        return { continue: false };
      }
      if (corrected) {
        move('blocked', 'missing-handoff');
        return { continue: false, suppressResponse: true };
      }
      const correction = nextTurn('Planner: Hand off the plan using the Executor handoff tool before giving a final response.', true);
      if (correction.continue) {
        corrected = true;
        record('planner-correction');
      }
      return correction;
    },
  });
}
