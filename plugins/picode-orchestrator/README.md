# picode-orchestrator

PiCode native plugin that runs one session on three cooperating models:

- **Planner** (`extensions/orchestrator.mjs` + `src/workflow.mjs`): plans and inspects read-only, then hands off with goal, plan, verification, and escalation conditions. In-flight guidance stays with the current role; a new task starts with Planner.
- **Executor**: implements the handed-off plan. Failed verification returns to Planner even without explicit blockers. If Executor replies in prose, Review receives that work note in the shared context.
- **Review**: verifies the evidence and gives the final response, or sends revisions to Executor. An empty response does not count as acceptance.

Routing is driven by the session's frozen model catalogue, which the plugin reads per run and binds to the originating run signal. Bypass requests (e.g. compaction) reuse the latest successful response.

Entering Plan mode suspends orchestration for the rest of the run. Only the two handoff tools are managed; other plugins keep control of their own tools.

## Verification and activity

The existing handoff tools still accept legacy plans. Planner can add short, observable checks, for example:

```json
{"checks":[{"id":"V1","expect":"Fixture tests exit successfully","action":{"tool":"bash","arguments":{"command":"npm test"},"assertSuccess":true}},{"id":"V2","expect":"All 24 people are individually visible"}]}
```

Executor may cite real tool results in the existing return: `"results":[{"id":"V2","verdict":"supported","refs":["<actual screenshot toolCallId>"]}]`. Review inspects the cited observation. A successful file read or screenshot by itself is not a passing test. Missing, stale or unrelated evidence cannot certify a declared action. A revised plan starts a fresh evidence set; a finished run may still have unverified items.

With checks, a repeated failure of the same verification returns to Planner; different optional probes do not. Without checks the existing two-batch recovery still applies. The session capsule shows the handoff cause, evidence totals and **route attempts** per role (including visible retries). Stage time includes tools and waiting. Neither route counts nor elapsed time measure provider charges.

## Configuration

The `session.composer.modelMenu` entry opens a native dialog (`runner/model-menu.mjs`) with a model and thought level per stage. The Review stage inherits the submitted Planner when left empty. Configuration is stored on the session branch as a v1 record; legacy records without `review` inherit Planner, and configurations without explicit levels fall back to `high` for Planner/Review and `off` for Executor when supported.

## Development

```bash
npm test
npm run pack
```

The release gate also loads the packed plugin and runs `tests/host-offline.mjs` against a pinned PiCode checkout with local fake providers. From a prepared host checkout, set `PICODE_HOST_ROOT` to its absolute path and run `pnpm --filter @picode/pi-host exec tsx <absolute-path-to-host-offline.mjs>`. Keep the sibling `picode-plan` plugin available for the mode-switch test.
