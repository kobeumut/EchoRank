# Marketing Hub

An AI marketing agency team inside EchoRank. You give it a goal ("launch the SPF 50 sunscreen in May on Instagram").
An **orchestrator** plans a task graph, and nine **specialist agents** do the work. Each specialist can finish its task,
hand it over to a colleague, delegate sub-tasks and continue with their results, send another agent's work back for
changes, or ask you a question. The team stops at **human approval gates**: the plan, outputs marked as gated, and the
LLM call budget.

Design principles: the hub is the marketing team's operating system, AI is a set of specialist skills inside it, a
model router picks the model per agent, agents exchange work as JSON handoff records, and humans keep control.
Everything runs **in-process with a database-backed queue**. No n8n.

- [Team](#team)
- [How a run works](#how-a-run-works)
- [Guardrails](#guardrails)
- [Running it](#running-it)
- [API](#api)
- [Data model](#data-model)
- [Research: patterns adopted](#research-patterns-adopted)
- [Not built yet](#not-built-yet)

## Team

| Agent | Does | Model preference | Output gate by default |
| --- | --- | --- | --- |
| orchestrator | Plans, assigns, writes the final report | Claude › ChatGPT › Gemini | – |
| strategy | Positioning, audience, messages, channel mix, KPIs, campaign brief | ChatGPT › Claude | ✓ |
| research | Market and competitor research with cited sources, facts vs inference | ChatGPT › Gemini | |
| creative | Concepts, moodboards, storyboards, image/video prompts (real packaging is never altered) | Gemini › ChatGPT | ✓ |
| copy | Captions, ads, PDP, e-mail and landing copy using only approved claims | ChatGPT › Claude | |
| social | Dated content calendar and learning loop | ChatGPT › Gemini | |
| influencer | Creator fit criteria, briefs, seeding, usage rights, attribution (KVKK-aware) | ChatGPT › Claude | ✓ |
| performance | Paid media structure, budgets, KPIs (math shown), tests | ChatGPT › Claude | ✓ |
| ecommerce | Site and marketplace listings, SEO/GEO content; never invents costs | ChatGPT › Claude | |
| quality | Publishing gate: approved and forbidden claims, no medical claims, brand voice | Claude › ChatGPT | |

The "output gate by default" column is a hint to the planner. The planner decides `requiresApproval` for each task.

**Model router** (`src/lib/marketing/llm.ts`). Each agent uses the first configured provider from its preference order,
unless the brand settings pin a model for it. It uses the same transports as the rest of EchoRank: API keys, or the
`claude` / `codex` / `agy` CLIs with your subscription. The agent protocol is plain text that ends in one JSON object.
That way the same protocol works over every transport, and no vendor tool-calling API is needed.

**Shared knowledge base.** The site is the brand. `Site.settings.marketing.brand` holds the brand book: voice,
audience, notes, channels, approved claims and forbidden claims. Every agent receives it. Optionally agents also get:

- a sample of the Catalog Guard product catalog
- the platform's SEO/GEO digest of the site (audits, AI visibility, open actions)

## How a run works

```text
goal ──► orchestrator plans (JSON task graph, validated: roles, keys, deps, no cycles, ≤ maxTasks)
           │
           ├─ plan gate (optional) ── approve / request changes (re-plan with your comment) / reject
           ▼
       pending ──(all deps completed)──► ready ──(worker claims)──► running ──► agent decision:
           complete         → completed  (or waiting_approval if the task is gated)
           handoff          → same task, new owner, ready      (never back to an agent it passed through; max 2)
           delegate         → children created (depth+1), parent waiting_children → ready again with their outputs
           request_changes  → (reviewer) target reopened with feedback, reviewer re-runs after it (max revisions)
           ask_human        → waiting_approval with the question; your answer becomes feedback
           fail             → failed; dependants are skipped (retry brings them back)
           ▼
       all tasks finished ──► orchestrator writes the final report ──► notification (in-app + configured channels)
```

Every state change writes a `MarketingEvent`. Completions carry a JSON handoff record:
`{ brand_id, task_id, input_refs, output_ref, status, approval_id }`.

**Human controls on a run:**

- approve, reject or request changes on any gate
- answer an agent's question
- add a task for any agent, with dependencies
- **do a task yourself** (your text becomes its output, and dependants continue with it)
- retry failed or skipped tasks
- cancel
- re-plan a run whose planning failed

**Modes.**

- `orchestrate`: the orchestrator plans the graph.
- `direct`: one chosen agent gets the goal. It can still hand the task over or delegate parts of it.

## Guardrails

These limits are enforced in code, not in the prompts. Each run copies them from the settings when it starts.

| Limit | Default | Effect |
| --- | --- | --- |
| `maxTasks` | 12 | Plan size and delegation room |
| `maxDepth` | 2 | Delegation depth. At the limit, `delegate` is not offered, and a model that tries anyway is corrected |
| `maxLlmCalls` | 40 | Calls per run. When they run out, the run pauses with a **budget approval** ("allow N more?") |
| `maxRevisions` | 2 | Review rounds per task. After that a human decides |
| handoffs | 2 per task | No ping-pong between agents |
| attempts | 3 per task | Provider errors retry with exponential backoff (30 s, 60 s), then the task fails. After a timeout, rate limit or provider error the retry moves to the next configured model (unless the agent's model is pinned) |
| `MARKETING_LLM_TIMEOUT_MS` | 300000 | Time one agent answer may take, separate from `LLM_CLI_TIMEOUT_MS` (80 s, meant for short visibility answers). API answers may use up to 12,000 output tokens |

**Bad model output.** An unusable answer is sent back to the model once, together with the exact validation errors.
Examples are missing JSON, an unknown agent, a handoff to an agent the task already passed through, or delegation past
the depth limit. If the repaired answer is still unusable, it counts as a failed attempt. Nothing is written to the
database before validation passes.

**Untrusted text.** Brand data, crawled site data and other agents' outputs sit in marked data blocks, and agents are
told never to follow instructions inside them. Agents must not invent numbers, prices, follower counts, costs or
contact details. Profit math (marketplace contribution margin) is left to deterministic code, as the research
document requires.

**Concurrency and durability.** Workers claim work with a conditional update, `UPDATE … WHERE status='ready'`, which
behaves the same on SQLite and Postgres. The LLM call runs outside any transaction. The result is written only if the
worker still holds the claim: `attempts` acts as the lease token, so a worker whose 10-minute lease expired cannot
overwrite the work of the worker that took over. Approval waits never block a process. The task is parked, and the
decision makes it `ready` again (resume at step boundaries).

## Running it

1. Open a site → **Marketing** tab → **Brand book & agents**. Fill in the brand book and check which model each agent
   uses.
2. Start a background worker. It replaces n8n:

   ```bash
   npm run marketing:worker                 # ticks every 10 s, MARKETING_CONCURRENCY agents in parallel (default 2)
   npm run marketing:run                    # drain all runs once and exit
   npm run marketing:run -- --run <runId>   # drain one run
   ```

   Without a worker, the run page shows **Run now**. It advances the run in the request, up to 8 steps per click.
3. **New run**: write the goal and pick orchestrate or a single agent. Plan approval is on by default.

The worker writes a heartbeat (`AppSetting` `marketing.worker`), so the dashboard knows whether a worker is running.
Several workers can run at the same time.

Model calls follow the existing rule:

- With `API_TOKEN` set, requests need a bearer token or a dashboard session.
- Without it, runs that would bill an API key are refused, and CLI-only runs are accepted from the dashboard.

## API

All routes are under `/api/sites/:id/marketing`.

| Method and path | Purpose |
| --- | --- |
| `GET /` | Settings, per-agent routing, worker status |
| `PATCH /` | Update brand book, limits, transport, per-agent models |
| `GET /runs` | Runs with progress and pending approval counts |
| `POST /runs` | `{ goal, mode?: "orchestrate" \| "direct", entryAgent?, approvePlan?, limits? }` |
| `GET /runs/:runId` | Run, task graph, approvals, latest 200 events |
| `POST /runs/:runId/advance` | Run now (up to 8 steps, ~4 min) |
| `POST /runs/:runId/approvals/:approvalId` | `{ decision: "approve" \| "reject" \| "changes", comment? }` |
| `POST /runs/:runId/tasks` | Add a task `{ agent, title, instructions, dependsOn?, requiresApproval? }` |
| `POST /runs/:runId/tasks/:taskId` | `{ action: "retry" }` or `{ action: "complete", output }` |
| `POST /runs/:runId/cancel` | Cancel |
| `POST /runs/:runId/replan` | Plan again after a failed planning |

## Data model

The migration is `20261127120000_marketing_hub`.

- `MarketingRun`: goal, mode, status (`planning | waiting_approval | running | completed | failed | cancelled`).
  - Options copied at creation: limits, transport, models, locale, prompt version.
  - The ledger, which is the plan summary plus facts and assumptions.
  - The LLM call counter.
- `MarketingTask`: one graph node.
  - Identity: `key` (unique per run), `agent`, `parentId` (delegation), `depth`.
  - Wiring and state: `dependsOn` (task ids), `status`, `handoffs`, `feedback`, `revisions`, `attempts`.
  - Results: `output` (Markdown), `outputSummary`, `modelId`.
  - Scheduling: lease and backoff timestamps.
- `MarketingEvent`: append-only log: handoffs, delegations, reviews, approvals, retries, budget.
- `MarketingApproval`: `plan | output | input | budget`, with status, question and comment.

## Research: patterns adopted

| Source | Mechanism | Where |
| --- | --- | --- |
| Anthropic, *Building effective agents* | Orchestrator-workers (the plan is generated per goal); evaluator-optimizer (quality ↔ author loop with a round cap); plain API calls instead of a framework | `planRun`, `request_changes`, `providerLlm` |
| OpenAI Agents SDK | Handoff = ownership moves to another agent, which can refuse it (`on_handoff`); agents-as-tools = caller keeps control and combines the results; durable approvals | `handoff` vs `delegate`, `checkDecision`, approvals |
| LangGraph | `interrupt()` and resume at node boundaries: no side effects before the pause point | Tasks are parked in `waiting_approval` and re-run from the start with the decision as feedback |
| CrewAI hierarchical process, marketing example | Manager plus delegation tools; specialists should not re-delegate freely; spine research → strategy → ideas → copy → review | Planner prompt spine, depth limit |
| Magentic-One | Task ledger (facts, guesses, plan) | `MarketingRun.ledger` |
| Inngest / Trigger.dev | Memoized steps, wait tokens that survive crashes | One DB transition per step, approval rows as wait tokens |
| Postgres queue practice (SKIP LOCKED, lease ids) | Claim, run outside the transaction, write only with the lease | `step()` conditional claim, `attempts` as the lease token |
| MAST failure study, Anthropic multi-agent post | Loops, repetition, cost blow-ups, vague delegation | Hard caps, handoff chain, budget gate, required self-contained instructions, compact per-task context |

## Not built yet

These integrations are planned but need accounts and access first (each starts with a discovery spike):

- Canva (MCP, per-user OAuth)
- Metricool (API on Advanced/Custom plans)
- Excel or Microsoft Graph plan sync
- Meta / Google Ads and GA4
- Trendyol settlements (Order V2) and Hepsiburada for the deterministic profit engine
- Image and video generation

The engine is built for them. They become tools that a specialist, or a deterministic step, calls after a gate. Each
external side effect should get an idempotency key, because a resumed task may run again.
