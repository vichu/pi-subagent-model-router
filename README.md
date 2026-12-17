# pi-subagent-model-router

The router guides Pi to delegate fresh workspace work on ordinary prompts, including read-only repo investigation. It can guide Pi through `subagents_enable` if the direct tool isn't active yet. Pi still decides whether to delegate and which agent to use. For eligible native `subagent` calls, the router selects the **child's** model and thinking from `router.json` or falls back to the current Pi session model and thinking. It never changes the parent model or replaces the native tool or agent catalog.

![Native subagent routing: Pi decides whether to delegate and which agent to use. For eligible calls, the router adds a child model and thinking override if it finds a valid rubric match or session fallback; otherwise the subagent runs with its original arguments. The Pi parent responds either way.](https://raw.githubusercontent.com/vichu/pi-subagent-model-router/main/docs/native-subagent-routing.png)

## Setup

Use Pi 1.5.2 and load both extensions. The router's npm dependency does not load the `pi-subagents` extension into Pi. Install `pi-subagents` separately if it isn't already loaded:

```sh
pi install npm:pi-subagents
```

The router does not require a specific `pi-subagents` version. It checks that the loaded `pi-subagents` exposes the public launch preflight and capability-ceiling APIs it uses. If they are missing, native routing stays off, the status shows `Router: pi-subagents incompatible`, and Pi shows one warning per session naming the detected `pi-subagents` version. CI runs the tests against the locked `pi-subagents` version, and Dependabot proposes updates that are merged only when the tests pass.

Install the router, then restart Pi:

```sh
pi install npm:pi-subagent-model-router
```

To upgrade later, run `pi update npm:pi-subagent-model-router`.

To try a checkout without changing your Pi settings, see [Local smoke test](https://github.com/vichu/pi-subagent-model-router/blob/main/docs/development.md#local-smoke-test).

1. **Chat models:** Sign in via Pi's `/login` or configure your provider's credentials. In **Rubric and settings**, replace any example route model IDs that your Pi catalog or account doesn't support. The current Pi session model and thinking level are used as the fallback.
2. **Optional classifiers:** To use Jev, set `TYPESAFE_API_KEY` before starting Pi. OpenAI Decisions needs an OpenAI API key, not ChatGPT sign-in (Pi may need `/logout openai` before it will use `OPENAI_API_KEY`). Set `classifiers: []` or clear **Classifier order** to use neither. Configure a chat `routing_model` if you want classification without a native classifier.

Keep keys in Pi's supported credential sources, not in `router.json` or task briefs.

The package also ships two read-only personas, `context-builder` and `planner`; see [Packaged agents](https://github.com/vichu/pi-subagent-model-router/blob/main/docs/native-routing.md#packaged-agents).

## Try this first

Give Pi a normal workspace task, such as “Explain how native routing works. Don’t edit anything.” No special delegation prompt is needed. Check **Routing decisions** and the native tool result. If you want to test routing separately from Pi's delegation choice, name a known persona such as `scout` and omit `model` and other launch options.

To check classification against the bundled routes, use the sample briefs in [Validate software-engineering routes](https://github.com/vichu/pi-subagent-model-router/blob/main/docs/configuration.md#validate-software-engineering-routes).

## How it works

- **Pi decides; the router picks the child's model.** Pi chooses whether to delegate and which persona to use. For each eligible native `subagent` call, a classifier or optional `routing_model` matches the task brief against the `when_to_use` criteria in [`router.json`](https://github.com/vichu/pi-subagent-model-router/blob/main/router.json), and the router sets only the child's `model` and thinking. The parent keeps its own model and uses the child result.
- **Fallback.** If no usable route matches, an eligible call uses the current Pi session model and thinking.
- **Abstention.** Calls that set a model or other launch options, use native workflow modes, or conflict with subagent settings or agent pins run with their original arguments. Abstention is not an error.
- **Observability.** Every evaluated call is logged in **Routing decisions**; routed foreground runs also appear in **Session history** and the **Cost dashboard**. Run `/subagent-router` to open them.

See [Native routing](https://github.com/vichu/pi-subagent-model-router/blob/main/docs/native-routing.md) for the comparison with other routing approaches and the full eligibility rules.

## Troubleshooting

Start with `/subagent-router` → **Routing decisions**. Each row shows whether a call was routed, fell back, or was skipped, with a reason code and a fix. The footer also shows the latest decision.

- **A call wasn't routed:** look up its code in [Reason codes](https://github.com/vichu/pi-subagent-model-router/blob/main/docs/routing-decisions.md#reason-codes).
- **`Router: pi-subagents incompatible`:** the loaded `pi-subagents` lacks the APIs the router needs; see [Setup](#setup).
- **Unknown agent:** Pi may guess a persona that isn't in the catalog; name a listed persona such as `scout`.
- **Sharing a problem:** use **Copy diagnostics** to get a redacted [diagnostics bundle](https://github.com/vichu/pi-subagent-model-router/blob/main/docs/routing-decisions.md#diagnostics-bundle).

## Documentation

| Guide | What it covers |
| --- | --- |
| [Native routing](https://github.com/vichu/pi-subagent-model-router/blob/main/docs/native-routing.md)<a id="how-it-differs-from-other-routing-approaches"></a><a id="native-routing-what-changes-and-what-doesnt"></a><a id="packaged-agents"></a> | How per-call routing differs from other approaches, which `subagent` calls are routed or left unchanged, and the packaged `context-builder` and `planner` personas. |
| [Configuration](https://github.com/vichu/pi-subagent-model-router/blob/main/docs/configuration.md)<a id="router-workspace"></a><a id="validate-software-engineering-routes"></a> | The `/subagent-router` workspace, `router.json` fields, thinking levels, classifiers and fallback, manual text-only briefs, and sample briefs for each bundled route. |
| [Routing decisions and session history](https://github.com/vichu/pi-subagent-model-router/blob/main/docs/routing-decisions.md)<a id="routing-decisions"></a><a id="see-which-models-ran"></a> | Why each call was or wasn't routed, reason codes, debug mode and privacy, the diagnostics bundle, and which models actually ran. |
| [Cost dashboard](https://github.com/vichu/pi-subagent-model-router/blob/main/docs/cost-dashboard.md)<a id="cost-dashboard"></a> | Estimated savings vs. base model usage, where costs come from, and what the dashboard does and doesn't cover. |
| [Development](https://github.com/vichu/pi-subagent-model-router/blob/main/docs/development.md)<a id="development"></a><a id="local-smoke-test"></a> | Typecheck, tests and coverage, and a local smoke test of a checkout. |
| [Releasing](https://github.com/vichu/pi-subagent-model-router/blob/main/docs/releasing.md)<a id="releasing-to-npm"></a> | Changelog conventions, npm trusted-publishing setup, and release steps. |

See [`CHANGELOG.md`](https://github.com/vichu/pi-subagent-model-router/blob/main/CHANGELOG.md) for release notes.
