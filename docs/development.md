# Development

This guide covers building and testing a checkout and running a local smoke test against it without changing your Pi settings. For publishing, see [Releasing](releasing.md).

## Build and test

```sh
npm ci
npm run typecheck
npm test
```

Unit tests mock the model registry and delegation events. The offline integration test runs the locked Pi and pi-subagents versions with a loopback model endpoint and verifies the child model and thinking received by it, without live credentials. The coverage gate requires 100% of statements, branches, functions, and lines for each runtime source file.

Record user-facing changes in [`CHANGELOG.md`](../CHANGELOG.md) under `## [Unreleased]` in the same PR; see [Changelog](releasing.md#releases-and-changelog).

## Local smoke test

Load only this checkout and its pinned `pi-subagents` so that no other copy of the router (for example, an old symlink in `~/.pi/agent/extensions/`) loads alongside it. `-ne` skips discovered, configured and built-in extensions, including codemode; `subagent` calls made through codemode are nested and not routed.

```sh
npm ci
# Shows other router copies that a normal `pi` start would also load. `-ne` below ignores them.
ls -l ~/.pi/agent/extensions .pi/extensions 2>/dev/null | grep -i router
pi -ne -e ./node_modules/pi-subagents/bundle/index.js -e ./src/index.ts \
  --tools 'read,grep,find,ls,bash,subagent*'
```

The footer should show `Router: enabled`. Without `TYPESAFE_API_KEY` (Jev) or an OpenAI API key, classification needs a chat `routing_model`; otherwise eligible calls fall back to the current session model and thinking. Don't pass `--models`: scoped models make the router abstain. Then try:

- **Routed:** “Use the subagent tool with the `scout` agent and don't set a model or other options: explain how `src/native-routing.ts` decides whether to add a model override. No changes.” With a working classifier, expect the `codebase_orientation` model (`openai-codex/gpt-6-luna`, `high`) in the native tool result or completion card, `scout` as the persona, and a parent turn on its original model. Naming the persona keeps the test repeatable. If you let Pi pick, it may guess a name that isn't in the catalog (for example `explorer`); the router abstains and pi-subagents reports an unknown agent. Retry with a listed persona such as `scout`.
- **Fallback:** Select an authenticated parent model and set a thinking level it supports, such as `medium`. Temporarily set `classifiers: []` and omit `routing_model`. Ask: “Use the `worker` subagent in the current working directory with `async: false` and label `Fallback check`. Don't set a model. List the top-level files.” Check **Routing decisions** for `↺ fallback` and the native result for the current session model and thinking. Restore your classification settings afterward.
- **Explicit pin:** “Delegate to the worker subagent with model `anthropic/claude-opus-5-5:low`: list the files in `src/`.” The router leaves the call unchanged, so expect the pinned model.

The native result confirms the child's effective model and thinking level. Use **Routing decisions** to distinguish a route match from fallback or a skipped call, even when the effective models are the same. For a recorded foreground run, **Session history** also shows the requested and effective model and thinking.

When the router sets a native call's model and the run finishes in the foreground, it records that run in **Session history** and the **Cost dashboard** (see [See which models ran](routing-decisions.md#see-which-models-ran)). It does not record calls it leaves unchanged, background (`async`) launches, runs detached or paused after an interrupt, or calls that are blocked or aborted before they run. **Run a brief** in `/subagent-router` is a separate, manual, text-only path.

Loading only `src/index.ts` does not register the [packaged agents](native-routing.md#packaged-agents); that section explains how to try them from a checkout.
