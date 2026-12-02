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
  let requireReview = true;

  const active = () => phase === 'plan' || phase === 'execute' || phase === 'review';
  const record = reason => records.push(Object.freeze({ phase, reason }));

  function move(nextPhase, reason) {
    phase = nextPhase;
    pending = null;
    record(reason);
  }

  function nextTurn(instruction, suppressResponse, transition, reason) {
    if (transition && handoffs >= maxHandoffs) {
      move('blocked', 'handoff-limit');
      return suppressResponse ? { continue: false, suppressResponse: true } : { continue: false };
    }
    if (transition) {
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

  function reviewInstruction() {
    return requireReview
      ? 'Planner: Review the Executor’s changes and verification results before giving the final response.'
      : 'Planner: Summarize the available execution results and give the final response.';
  }

  return Object.freeze({
    get phase() { return phase; },
    get pending() { return pending; },
    get records() { return Object.freeze(records.slice()); },

    start() {
      if (active()) return;
      records = [];
      handoffs = 0;
      consecutiveFailures = 0;
      corrected = false;
      requireReview = true;
      move('plan', 'started');
    },

    // Caller diagnostics can include secrets. Records only use fixed reason codes.
    suspend(_reason) { if (active()) move('blocked', 'suspended'); },
    stop(_reason) { if (phase !== 'idle') move('idle', 'stopped'); },
    fail(_reason) { if (phase !== 'blocked') move('blocked', 'failed'); },

    handoffToExecutor({ goal, plan, verification, escalateWhen, requireReview: review } = {}) {
      if ((phase !== 'plan' && phase !== 'review') || pending) return false;
      requireReview = review !== false;
      pending = Object.freeze({
        phase: 'execute',
        reason: 'implementation',
        summary: details({ Goal: goal, Plan: plan, Verification: verification, 'Escalate when': escalateWhen }),
      });
      return true;
    },

    handoffToPlanner({ reason, summary, changedFiles, blockers } = {}) {
      if (phase !== 'execute' || pending) return false;
      pending = Object.freeze({
        phase: text(blockers) ? 'plan' : 'review',
        reason: text(reason) || 'executor-return',
        summary: details({ Summary: summary, 'Changed files': changedFiles, Blockers: blockers }),
      });
      return true;
    },

    finishTurn({ outcome, hasTools = false, failedTools = 0 } = {}) {
      if (!active()) return { continue: false };
      if (outcome !== 'completed') {
        move(outcome === 'aborted' ? 'idle' : 'blocked', outcome === 'aborted' ? 'stopped' : 'turn-failed');
        return { continue: false };
      }

      if (pending) {
        if (!hasTools) {
          move('blocked', 'missing-tool-batch');
          return { continue: false, suppressResponse: true };
        }
        const { phase: target, reason, summary } = pending;
        if (target === 'execute') {
          const instruction = ['Executor: Implement and verify the plan.', summary].filter(Boolean).join('\n');
          return nextTurn(instruction, false, target, 'handoff-to-executor');
        }
        const instruction = target === 'plan'
          ? 'Planner: Resolve the Executor’s blockers and revise the plan.'
          : reviewInstruction();
        const context = [instruction, `Reason: ${reason}`, summary].filter(Boolean).join('\n');
        return nextTurn(context, false, target, 'handoff-to-planner');
      }

      consecutiveFailures = hasTools && failedTools > 0 ? consecutiveFailures + 1 : 0;
      if (consecutiveFailures >= maxConsecutiveFailures) {
        if (phase === 'execute') {
          return nextTurn('Planner: Control has already returned to you after repeated Executor tool failures. Inspect the failures and revise the plan, then use handoff_to_executor to resume implementation.', false, 'plan', 'tool-failures');
        }
        move('blocked', 'tool-failures');
        return { continue: false };
      }
      if (hasTools) return nextTurn();

      if (phase === 'execute') return nextTurn(reviewInstruction(), true, 'review', 'executor-finished');
      if (phase === 'review') {
        move('done', 'completed');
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
