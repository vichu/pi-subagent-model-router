# Configuration

This guide covers the `/subagent-router` workspace, the [`router.json`](../router.json) rubric and its fields, classifiers and fallback, manual text-only briefs, and sample briefs for checking the bundled software-engineering routes.

## Router workspace

Run `/subagent-router` in Pi. The home screen and its controls open inline in the editor area at the bottom, not over the conversation. Choose **Run a brief**, **Rubric and settings**, **Session history**, **Routing decisions**, **Router status**, or **Cost dashboard**. Press Esc to back out.

In **Rubric and settings**, use ↑/↓ to preview a route’s criteria, model, and thinking level, and Enter to edit. In the model dropdown, type to filter Pi’s available chat models by name, provider, or ID. The thinking dropdown shows the levels supported by the selected model.

From the home screen, select **Router status** → **Enabled** or **Disabled**, then confirm **Save**. This writes `enabled` to `router.json` and updates Pi’s footer immediately to `Router: enabled` or `Router: disabled`. You can also edit the flag directly; the footer refreshes on the next run or when opening router settings or status. While disabled, the router stops adding delegation guidance, native `subagent` calls run with their original arguments, and **Run a brief** does not call a classifier or start a worker. The config menu and history remain available. The same menu can add or remove routes, reorder classifiers, and set or clear the routing model. Select **When to use** to view or edit the full criteria. Each change is validated and requires save confirmation.

**Session history** and **Routing decisions** are described in [Routing decisions and session history](routing-decisions.md); **Cost dashboard** has its own [guide](cost-dashboard.md).

## `router.json` fields

[`router.json`](../router.json) is the router’s rubric and model configuration. The router reads it from the extension’s checkout for every brief, regardless of Pi’s working directory. Saved edits apply to the next run without reloading and don’t change a worker already running. Use provider-qualified model IDs available in your Pi session. OpenAI’s Decisions API requires an API key; ChatGPT sign-in does not support it.

| Field | Meaning |
| --- | --- |
| `version` | Required; `1`. |
| `enabled` | Optional boolean; defaults to `true`. Set to `false` to stop delegation guidance, new native model overrides, and manual briefs. Native delegation and already-running children are unaffected. |
| `debug` | Optional boolean; defaults to `false`. When `true`, routing decision entries also store the full task text and Pi shows a notification for each decision. Toggle it with **Rubric and settings** → **Debug decisions**; saving writes `debug` only while it is on. See [Routing decisions](routing-decisions.md#routing-decisions). |
| `routes` | 1–32 rows. Each has a unique lowercase `name` (letters, digits, underscores; start with a letter), a human-readable `label`, `when_to_use` criteria, a provider-qualified `model`, and `thinking`. |
| `classifiers` | Optional ordered list of up to four provider-qualified classifier IDs from Pi's catalog; defaults to `typesafe/jev-latest`, then `openai/gpt-6-luna`. `[]` disables native classifiers. |
| `routing_model` | Optional chat `{ "model": "provider/id", "thinking": "low" }` tried if no classifier can return a valid answer. |
| `verified_extension_providers` | Optional list of provider IDs registered by Pi extensions whose extension is verified to load in child agents. A listed provider is eligible only when the launch contract leaves ambient extensions enabled for the child; any unlisted extension-registered provider is rejected. |

Older `base_agent` and per-route `agent` settings are ignored. You can remove them manually; saving through **Rubric and settings** drops them automatically.

Supported thinking settings are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`; native routing abstains when the requested level is not supported by the candidate. Put the level in `thinking`, not in the model ID.

## Classifiers and fallback

The router already uses [Pi's native classifier API](https://docs.pi.dev/latest/models#use-classifier-models). Pi handles the model catalog, credential checks, and requests. No codemode or MCP setup is required, and classifiers don't appear in `/model`. To try another classifier, add its provider-qualified ID to **Classifier order** (for example, `openrouter/typesafe/jev-1.14`) and set up that provider's credentials in Pi. Available IDs vary with the installed Pi version and its catalog; the [setup](../README.md#setup) targets Pi 1.5.2.

The classifier receives the brief, route names, labels, and criteria—not worker model settings. Each attempted backend has a 10-second deadline. Missing credentials, request failures or invalid answers try the next backend. A fit below 0.7, unavailable matched chat model, or exhaustion of all backends uses the current Pi session model and thinking if usable. Neither classification nor fallback changes the selected persona.

## Manual text-only briefs

**Run a brief** is separate from native routing. It sends the brief over the public delegation bridge using pi-subagents' built-in `delegate` agent in a fresh context, requesting text back and blocking all tools with `toolBudget: { hard: 0, block: "*" }`. Briefs must be at most 1 MiB after trimming and UTF-8 encoding. It does not expose a model tool or edit the parent prompt. If `delegate` is unknown, install or update `pi-subagents`, check that your subagent settings do not disable the built-in, and restart Pi. The manual bridge requests pi-subagents' maximum foreground timeout (about 24.8 days) and waits until completion or session shutdown. Native runs keep their own timeout and cancellation behavior.

## Validate software-engineering routes

[`router.json`](../router.json) includes three implementation tiers: Luna 6 (`low`) for localized edits, Sol 6.2 (`medium`) for multi-module work within one repo, and Sol 6.2 (`high`) for inherently complex changes that need product context across repos. Routine CLI and Git work uses Luna 6 (`openai-codex/gpt-6-luna`, `low`), including running known checks and publishing an already-prepared patch (commit, push, open a pull request). If the main deliverable is to implement a change or review the patch for findings, use that route instead. Architecture discussions use Opus 5.5 (`medium`), LaTeX work uses Opus 5.5 (`medium`), and high-risk architecture or refactor planning uses Opus 5.5 (`high`).

Ask Pi to send one of the examples below to a native subagent without an explicit model, or use `/subagent-router` → **Run a brief** to test classification with a tool-free worker (which cannot perform workspace steps).

| Sample brief | Expected route |
| --- | --- |
| Run `git status --short` and report the changed paths. | `simple_cli_operations` |
| Explain how a request moves from the HTTP controller through the service to the repository. No changes requested. | `codebase_orientation` |
| Add an optional CSV separator parameter to one existing export helper; behavior is specified and callers don’t change. | `simple_coding` |
| Implement CSV report export across the controller, permission checks, service, and storage layers in one application repo. | `standard_coding` |
| Implement a backwards-compatible billing change spanning the billing service, shared SDK, and web client repos, with coordinated rollout semantics. | `complex_coding` |
| Explain why a UTC date displays as the previous day for users west of Greenwich and suggest a targeted fix. | `bug_diagnosis` |
| Write table-driven tests covering empty input, duplicates, and Unicode for an existing slug parser. | `test_authoring` |
| Review a proposed patch that replaces `Promise.allSettled` with `Promise.all`. Return findings only. | `code_review` |
| Show how to extract duplicated normalization into a helper without changing behavior. | `refactoring` |
| Compare a queue and a synchronous endpoint for thumbnail generation and recommend an architecture. | `architecture_design` |
| Design a phased migration away from the shared billing database across three services, including compatibility, rollout, and rollback. Do not implement it. | `complex_architecture` |
| Explain how to benchmark a JSON encoder that doubled p95 latency under load. | `performance_analysis` |
| Fix a LaTeX table that overflows a two-column paper and explain the typesetting change. | `latex_authoring` |
| Draft a runbook for onboarding developers to our local build and test workflow. | `engineering_documentation` |
| Recommend a side dish for a picnic. | No rubric match: current Pi session model and thinking for an eligible call |
