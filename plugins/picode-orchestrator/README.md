# picode-orchestrator

PiCode native plugin that runs one session on three cooperating models:

- **Planner** (`extensions/orchestrator.mjs` + `src/workflow.mjs`): plans and inspects read-only, then hands off with goal, plan, verification, and escalation conditions. Only the Review stage produces the final answer.
- **Executor**: implements the handed-off plan. Tool batches are tracked, so a premature handoff is reclaimed and repeated tool failures return control to the planner.
- **Review**: verifies the executor's work and gives the final response; it can send the work back to planning.

Routing is driven by the session's frozen model catalogue, which the plugin reads per run and binds to the originating run signal. Bypass requests (e.g. compaction) reuse the latest successful response.

## Configuration

The `session.composer.modelMenu` entry opens a native dialog (`runner/model-menu.mjs`) with a model and thought level per stage. The Review stage inherits the submitted Planner when left empty. Configuration is stored on the session branch as a v1 record; legacy records without `review` inherit Planner, and configurations without explicit levels fall back to `high` for Planner/Review and `off` for Executor when supported.

## Development

```bash
npm test
npm run pack
```
