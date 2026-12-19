# Native routing

The router guides Pi to delegate fresh workspace work and, for eligible native `subagent` calls, selects the child's model and thinking. This guide covers how that differs from other routing approaches, exactly which calls are routed, and the read-only personas the package ships. For installation, see [Setup](../README.md#setup).

## How it differs from other routing approaches

The router makes a separate choice for each eligible native `subagent` call, not for the whole conversation turn:

| | This router | Whole-turn model switching | Fixed roles or tier pools |
| --- | --- | --- | --- |
| Unit routed | The task brief of each eligible native `subagent` call | The whole prompt or turn | Work assigned to a predefined role or tier |
| How a route is chosen | A classifier or optional `routing_model` matches the brief against `when_to_use` criteria you write in plain language | One model is picked for the turn | The role or tier determines the model |
| What a route sets | The child's model and thinking level; the persona Pi picked is kept | A model for the turn | The model configured for that role or pool |
| Final answer | Pi's parent, on its own unchanged model, uses the child result | The selected model answers directly | Depends on the setup |

This is a design difference, not a benchmark. We make no claims about quality, speed, or cost compared with other approaches. Routing adds a classification step to eligible calls. Without a usable match, an eligible call can use the session model and thinking as its fallback. Calls the router skips keep their native arguments.

## What changes and what doesn't

The hook supports a direct, top-level `subagent` call from `pi-subagents` with non-empty `agent` and `task` and optionally a boolean `async`, a string `label` (the run's display name), and a `cwd` that resolves to the session working directory. Both ordinary local background and foreground runs are supported. Pi can pick a built-in or a custom persona that the public launch preflight from the loaded tool's own package can resolve without ambiguity. The router changes only `model`, using pi-subagents' native `provider/id:thinking` suffix. Persona, tools, task, launch mode, `label`, `cwd`, and result handling stay native.

The router leaves the call untouched when:

- The call uses a native mode selector (`action`, `workflow`, `tasks` or `chain`). These management, workflow, parallel and chain calls bypass single-agent routing and are logged as `not_applicable`.
- The call supplies a `model` (with or without a thinking suffix), any `options`, `worktree`, an alternate `cwd`, or other fields besides those supported above. This includes custom placement. A `cwd` spelled differently is eligible only if native path resolution produces the session working directory (for example, `.`); different symlink paths are not treated as equivalent. A parameter the router does not recognize, for example one added by a newer `pi-subagents`, also causes abstention, and Pi shows one warning per session naming it (`Router skipped subagent call: unrecognized parameter(s) …`); update the router when you see it. Nested tool calls (including via codemode), slash commands, RPC launches and the delegation bridge are not routed.
- The selected definition cannot be verified, has shadowed candidates, uses an external or unknown runner, or declares a model pin (including `inherit`), machine, launcher, or fast mode. Bundled persona thinking defaults are not model pins; the routing suffix supersedes them on an eligible call.
- A Pi session has scoped models, or applicable user/trusted project settings contain a subagent model scope, model/provider/thinking defaults or limits, agent/provider override maps, or machine configuration. Project ancestors are checked conservatively without trying to reproduce settings precedence or evaluate scopes. A native capability ceiling, configured default worktree, custom runner binary/host package override, or unreadable/invalid policy inputs also cause abstention.
- The router is disabled, unavailable, or cannot validate the launch or target. Targets must be available with configured authentication and support the requested thinking level. Virtual models are excluded. Providers registered by parent extensions are excluded unless the provider is listed in `verified_extension_providers` and the launch contract leaves ambient extensions enabled for the child; otherwise the child may not load the extension that registered the provider.

Abstention is not an error and does not block the native call. The router never launches or retries a native run itself. Use the native tool's result and diagnostics for launch failures. Verification is pre-execution, not an atomic guarantee against concurrent edits or later extension hooks, and configured credentials do not guarantee a successful provider request.

Every evaluated call is logged with its outcome and a reason code; see [Routing decisions](routing-decisions.md#routing-decisions).

## Packaged agents

The router ships two read-only personas: [`context-builder`](../agents/context-builder.md) gathers repository evidence for a handoff, and [`planner`](../agents/planner.md) turns that evidence into an implementation plan. Installing the router as a Pi package makes both discoverable by `pi-subagents` through the `pi-subagents.agents` entry in [`package.json`](../package.json). User and project agents with the same names take precedence.

Loading only `src/index.ts` from another workspace does not register these agents. To try them without installing the package, copy the files to your project's `.pi/agents/` directory, then reload Pi in the trusted project. List available agents with `subagent`'s `list` action. To also show these personas in the parent prompt, set `subagents.agentOverrides.<name>.advertise` to `true` for each one in Pi settings and reload.
