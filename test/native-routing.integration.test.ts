import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { costSession, summarizeCosts } from "../src/cost-accounting.ts";
import { decisionEntryType, runEntryType } from "../src/history.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const run = promisify(execFile);

// OpenAI-compatible reasoning models receive system instructions as developer messages.
function hasInstruction(messages: { role: string; content: unknown }[], instruction: string) {
  return messages.some(({ role, content }) =>
    (role === "system" || role === "developer") && JSON.stringify(content).includes(instruction),
  );
}

// Pi and pi-subagents are real; only the model provider is a scripted local endpoint.
test.each([
  { name: "default background", input: {}, worker: "worker", expected: "routed", effort: "low" },
  { name: "foreground", input: { async: false }, worker: "scout", expected: "routed", effort: "low" },
  { name: "Run a brief via structured delegation", input: { async: false }, worker: "delegate", expected: "routed", effort: "low", briefCommand: true, replayOmitted: true },
  { name: "brief omission with thinking selects a literal model ID", input: { async: false }, worker: "delegate", expected: "routed", effort: "low", briefCommand: true, replayOmitted: true, literalCollision: true },
  { name: "native omission with agent thinking has a literal model ID collision", input: { async: false }, worker: "local-reader", expected: "routed", effort: "low", literalCollision: true },
  { name: "brief omission is rejected by watchdog rules", input: { async: false }, worker: "delegate", expected: "routed", effort: "low", briefCommand: true, replayOmitted: true, blockDefault: true },
  { name: "native default model is denied by watchdog rules", input: { async: false }, worker: "worker", expected: "routed", effort: "low", blockDefault: true },
  { name: "labeled foreground with session cwd", input: { async: false, label: "Offline check" }, worker: "worker", expected: "routed", effort: "low", requestedCwd: "workspace" },
  { name: "project persona", input: { async: false }, worker: "local-reader", expected: "routed", effort: "low" },
  { name: "explicit model with session cwd", input: { async: false, model: "stub/explicit:high" }, worker: "worker", expected: "explicit", effort: "high", requestedCwd: "workspace" },
  { name: "enforced scope", input: { async: false }, worker: "worker", expected: "parent", settings: { modelScope: { enforce: true, allow: ["inherit"] } } },
  { name: "provider-scoped pin", input: { async: false }, worker: "worker", expected: "explicit", settings: { agentOverridesByProvider: { stub: { worker: { model: "stub/explicit:high" } } } }, effort: "high" },
  { name: "separately installed same-version native bundle", input: { async: false }, worker: "worker", expected: "routed", effort: "low", separateCopy: true },
  { name: "only the executing copy pins the built-in worker", input: { async: false }, worker: "worker", expected: "explicit", effort: "high", separateCopy: true, builtInPin: true },
  { name: "no match falls back to the session model and medium thinking", input: { async: false, label: "Offline fallback" }, worker: "worker", expected: "parent", effort: "medium", parentThinking: "medium", classifierAnswer: "no_match", requestedCwd: "workspace" },
  { name: "another cwd keeps native worker defaults", input: { async: false }, worker: "worker", expected: "parent", effort: "high", parentThinking: "medium", requestedCwd: "other" },
  { name: "parent tries Codemode before delegating", input: { async: false }, worker: "scout", expected: "routed", effort: "low", codemodeFirst: true },
  { name: "ordinary request activates and routes; recap reuses the worker result", input: { async: false }, worker: "scout", expected: "routed", effort: "low", dynamic: true },
  { name: "verified extension provider routes in foreground child", input: { async: false }, worker: "worker", expected: "routed", effort: "low", extensionProvider: true, explicitProvider: true },
  { name: "verified extension provider routes in detached ambient child", input: { async: true }, worker: "worker", expected: "routed", effort: "low", extensionProvider: true },
  { name: "verified extension provider is skipped when child disables ambient extensions", input: { async: false }, worker: "isolated-worker", expected: "parent", effort: "high", parentThinking: "medium", extensionProvider: true, disabledAmbient: true },
])("Pi executes the native subagent tool with expected args: $name", async ({ input, worker, expected, effort, settings, separateCopy, builtInPin, classifierAnswer, codemodeFirst, dynamic, requestedCwd, briefCommand, replayOmitted, literalCollision, blockDefault, parentThinking = "off", extensionProvider = false, explicitProvider = false, disabledAmbient = false }) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-router-native-")));
  const agentDir = join(dir, "agent");
  const project = join(dir, "project");
  const otherProject = join(dir, "other-project");
  const cwd = requestedCwd === "workspace" ? project : requestedCwd === "other" ? otherProject : undefined;
  const sessionDir = join(dir, "sessions");
  const prompt = dynamic
    ? "Find one way to simplify the test suite without reducing coverage. Don't edit anything."
    : "Investigate the structure of this project.";
  const recap = "Just give me options based on the completed report. Don't edit anything.";
  const requests: { endpoint: string; model: string; reasoning_effort?: string; messages: { role: string; content: unknown }[] }[] = [];
  const brief = "offline native child task";
  let nativeCallSent = false;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Omit<typeof requests[number], "endpoint">;
    requests.push({ ...body, endpoint: req.url ?? "" });
    const classifier = body.model === "classifier";
    const child = !classifier && body.messages.some(({ role, content }) => role === "user" && JSON.stringify(content).includes(brief));
    // The stub delegates on the first ordinary prompt only if the router supplied guidance.
    const first = !briefCommand && requests.length === 1 && hasInstruction(body.messages, "Subagent routing: the parent session orchestrates and consolidates");
    const redirectReceived = codemodeFirst && !classifier && !child && body.messages.some(({ role, content }) =>
      role === "tool" && JSON.stringify(content).includes("Codemode was not run."),
    );
    const enabledReceived = dynamic && !classifier && !child && body.messages.some(({ role, content }) =>
      role === "tool" && JSON.stringify(content).includes("Enabled: subagent."),
    );
    const call = first && dynamic ? {
      id: "enable-call", function: { name: "subagents_enable", arguments: "{}" },
    } : first && codemodeFirst ? {
      id: "codemode-call", function: { name: "codemode", arguments: JSON.stringify({ code: "return 42;" }) },
    } : !nativeCallSent && (first || redirectReceived || enabledReceived) ? {
      id: "native-call", function: { name: "subagent", arguments: JSON.stringify({ agent: worker, task: brief, cwd, ...input }) },
    } : undefined;
    if (call?.id === "native-call") nativeCallSent = true;

    // The fake model can recap only if Pi supplied the prior result and the router's reuse guidance.
    const recapRequested = dynamic && !classifier && !child && body.messages.some(({ role, content }) =>
      role === "user" && JSON.stringify(content).includes(recap),
    );
    const canRecap = recapRequested && body.messages.some(({ role, content }) =>
      role === "tool" && JSON.stringify(content).includes("child succeeded offline"),
    ) && hasInstruction(body.messages, "use the existing results instead of delegating again");
    const delta = call ? { role: "assistant", tool_calls: [{ index: 0, type: "function", ...call }] }
      : { role: "assistant", content: classifier ? classifierAnswer ?? "test"
        : child ? "child succeeded offline"
        : recapRequested ? canRecap ? "offline recap of the worker result" : "missing worker context for recap"
        : "parent finished offline" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ id: "stub", object: "chat.completion.chunk", created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 3 } },
    })}\n\ndata: [DONE]\n\n`);
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing stub endpoint");
    const nativeConfigDir = join(agentDir, "extensions", "subagent");
    await mkdir(nativeConfigDir, { recursive: true });
    await writeFile(join(nativeConfigDir, "config.json"), JSON.stringify({ toolActivation: dynamic ? "dynamic" : "eager" }));
    await mkdir(project);
    if (requestedCwd === "other") await mkdir(otherProject);
    await mkdir(sessionDir);
    await cp(join(root, "src"), join(dir, "src"), { recursive: true });
    await symlink(join(root, "node_modules"), join(dir, "node_modules"), "junction");
    await writeFile(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(join(dir, "router.json"), JSON.stringify({ version: 1, classifiers: [], routing_model: { model: "stub/classifier", thinking: "off" },
      ...(extensionProvider ? { verified_extension_providers: ["ollama-cloud"] } : {}),
      routes: [{ name: "test", label: "Test", when_to_use: "Test", model: extensionProvider ? "ollama-cloud/routed" : "stub/routed", thinking: "low" }],
    }));
    if (worker === "local-reader") {
      await mkdir(join(project, ".pi", "agents"), { recursive: true });
      await writeFile(join(project, ".pi", "agents", "local-reader.md"), `---\nname: local-reader\ndescription: Read-only local persona\ntools: read\n${literalCollision ? "thinking: low\n" : ""}---\nReturn findings without editing.\n`);
    }
    if (disabledAmbient) {
      await mkdir(join(project, ".pi", "agents"), { recursive: true });
      await writeFile(join(project, ".pi", "agents", "isolated-worker.md"), `---\nname: isolated-worker\ndescription: Isolated read-only persona\ntools: read\nthinking: high\nextensions:\n---\nReturn findings without editing.\n`);
    }
    if (settings || blockDefault) {
      await mkdir(join(project, ".pi"), { recursive: true });
      const subagents = blockDefault ? { watchdog: { enabled: false, rules: { action: "block", roleModels: { [worker]: { deny: ["stub/parent"] } } } } } : settings;
      await writeFile(join(project, ".pi", "settings.json"), JSON.stringify({ subagents }));
    }
    const parentRates = { input: 4, output: 8, cacheRead: 2, cacheWrite: 6 };
    const routedRates = { input: 2, output: 4, cacheRead: 1, cacheWrite: 3 };
    await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
      api: "openai-completions", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "offline-placeholder",
      models: ["parent", "routed", "explicit", "classifier", ...(literalCollision ? ["parent:low"] : [])].map((id) => ({ id, reasoning: true, compat: { supportsReasoningEffort: true }, cost: id === "parent" ? parentRates : routedRates })),
    } } }));
    const dependency = join(root, "node_modules", "pi-subagents");
    let nativeRoot = dependency;
    if (separateCopy) {
      const copy = join(dir, "separate-install", "pi-subagents");
      await cp(dependency, copy, { recursive: true });
      if (builtInPin) {
        const workerFile = join(copy, "agents", "worker.md");
        const definition = await readFile(workerFile, "utf8");
        expect(definition).not.toMatch(/^model:/m);
        await writeFile(workerFile, definition.replace(/^name: worker$/m, "name: worker\nmodel: stub/explicit:high"));
      }
      nativeRoot = join(dir, "native-extension");
      await symlink(copy, nativeRoot, "junction");
    }
    const native = join(nativeRoot, "bundle", "index.js");
    const cli = join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
    const codemodeExtension = join(dir, "test-codemode.ts");
    if (codemodeFirst) {
      await writeFile(codemodeExtension, `
        import { Type } from "typebox";
        export default function (pi) {
          pi.registerTool({
            name: "codemode", label: "Codemode", description: "Offline fixture tool",
            parameters: Type.Object({ code: Type.String() }),
            async execute() { return { content: [{ type: "text", text: "Codemode fixture executed" }] }; },
          });
        }
      `);
    }
    const providerExtension = join(dir, "provider-extension.ts");
    if (extensionProvider) {
      await writeFile(providerExtension, `
        export default function (pi) {
          pi.registerProvider("ollama-cloud", {
            name: "Ollama Cloud",
            baseUrl: "http://127.0.0.1:${address.port}/extension/v1",
            apiKey: "offline-placeholder",
            api: "openai-completions",
            models: [{
              id: "routed", name: "Routed", reasoning: true, input: ["text"],
              cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 3 },
              contextWindow: 128000, maxTokens: 16384,
              compat: { supportsReasoningEffort: true },
            }],
          });
        }
      `);
    }
    if (extensionProvider) {
      const extensionsDir = join(agentDir, "extensions");
      await symlink(native, join(extensionsDir, "native.js"));
      await symlink(join(dir, "src/index.ts"), join(extensionsDir, "router.ts"));
      await symlink(providerExtension, join(extensionsDir, "provider.ts"));
    }
    const routerEntry = briefCommand ? join(dir, "brief-command.ts") : join(dir, "src/index.ts");
    if (briefCommand) {
      // Exercise the real router command and delegation bridge without needing a TUI or a live provider.
      await writeFile(routerEntry, `
        import { randomUUID } from "node:crypto";
        import { SUBAGENT_DELEGATION_REQUEST_EVENT, SUBAGENT_DELEGATION_RESPONSE_EVENT } from "pi-subagents/delegation";
        import registerRouter from "./src/index.ts";
        export default function (pi) {
          let command, dispatched;
          registerRouter({ ...pi, registerCommand(_name, options) { command = options.handler; } });
          pi.events.on(SUBAGENT_DELEGATION_REQUEST_EVENT, (request) => { if (request.nodeId === "router") dispatched = request; });
          pi.on("session_start", async (_event, ctx) => {
            await command("", {
              ...ctx, hasUI: true,
              ui: { ...ctx.ui, select: async () => "Run a brief", editor: async () => ${JSON.stringify(brief)},
                notify(message, level) { if (level === "error") console.error(message); } },
            });
            if (${Boolean(replayOmitted)}) {
              // Replay the real request without its model, leaving thinking and all other launch options intact.
              const { model, ...omitted } = dispatched;
              const request = { ...omitted, requestId: randomUUID(), ownerRunId: randomUUID(), nodeId: "omitted-model" };
              const response = await new Promise((resolve) => {
                const off = pi.events.on(SUBAGENT_DELEGATION_RESPONSE_EVENT, (response) => {
                  if (response.requestId !== request.requestId) return;
                  off();
                  resolve(response);
                });
                pi.events.emit(SUBAGENT_DELEGATION_REQUEST_EVENT, request);
              });
              console.error("OMITTED_MODEL_RESULT " + JSON.stringify(response));
            }
          });
        }
      `);
    }
    const execution = run(process.execPath, [cli, "--offline", "--approve", "--mode", "json", "--provider", "stub", "--model", "parent",
      "--thinking", parentThinking, ...(extensionProvider && !explicitProvider ? [] : ["--no-extensions"]), "--session-dir", sessionDir,
      ...(extensionProvider && !explicitProvider ? [] : ["-e", native, "-e", routerEntry]),
      ...(explicitProvider ? ["-e", providerExtension] : []),
      ...(codemodeFirst ? ["-e", codemodeExtension] : []), prompt, ...(dynamic ? [recap] : [])], {
      cwd: project, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir, PI_CODING_AGENT_DIR: agentDir },
      timeout: 20_000, maxBuffer: 2 * 1024 * 1024,
    });
    execution.child.stdin?.end();
    const { stdout, stderr } = await execution.catch((error) => { throw new Error(`${error}\n${error.stdout}\n${error.stderr}\nRequests: ${JSON.stringify(requests)}`); });
    const events = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const results = events.filter((entry) => entry.type === "tool_execution_end" && entry.toolName === "subagent");
    const requestTrace = requests.map(({ endpoint, model, messages }) => ({
      endpoint, model, roles: messages.map(({ role }) => role), routerGuidance: hasInstruction(messages, "Subagent routing: the parent session orchestrates and consolidates"),
    }));
    expect(results, `${stderr}\nProvider requests: ${JSON.stringify(requestTrace)}`).toHaveLength(briefCommand ? 0 : 1);
    if (!briefCommand) {
      expect(results[0].isError, JSON.stringify(results[0])).toBe(false);
      expect(stdout).toContain("child succeeded offline");
      if (extensionProvider && input.async === true) {
        expect(results[0].result.details).toMatchObject({ mode: "single", asyncId: expect.any(String) });
      }
    }
    if (dynamic) {
      expect(events.filter((entry) => entry.type === "tool_execution_end" && entry.toolName === "subagents_enable"))
        .toEqual([expect.objectContaining({ isError: false })]);
      expect(stdout).toContain("offline recap of the worker result");
    }
    const decision = classifierAnswer
      ? { outcome: "fallback", route: null, backend: "stub/classifier", model: "stub/parent", thinking: "medium" }
      : dynamic ? { outcome: "routed", route: "test", backend: "stub/classifier", model: "stub/routed", thinking: "low" }
      : extensionProvider && disabledAmbient ? { outcome: "skipped", reason: "worker_model_unusable", detail: "registered_provider" }
      : extensionProvider ? { outcome: "routed", route: "test", backend: "stub/classifier", model: "ollama-cloud/routed", thinking: "low" }
      : requestedCwd === "other" ? { outcome: "skipped", reason: "deliberate_params", detail: "cwd", attempts: [] }
      : undefined;
    const pricedForeground = input.async === false && !extensionProvider && (expected === "routed" || classifierAnswer !== undefined);
    if (decision || pricedForeground) {
      const [parentLog, ...extraLogs] = (await readdir(sessionDir)).filter((name) => name.endsWith(".jsonl"));
      expect(parentLog).toBeDefined();
      expect(extraLogs).toEqual([]);
      const entries = (await readFile(join(sessionDir, parentLog), "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
      if (decision) {
        expect(entries.filter((entry) => entry.type === "custom" && entry.customType === decisionEntryType)).toEqual([
          expect.objectContaining({ data: expect.objectContaining({ agent: worker, ...decision }) }),
        ]);
      }
      if (pricedForeground) {
        const receipts = entries.filter((entry) => entry.type === "custom" && entry.customType === runEntryType);
        expect(receipts, stderr).toHaveLength(2);
        const accounting = receipts[1].data.costAccounting;
        expect(accounting, stderr).toMatchObject({
          evidence: { models: [{ model: `stub/${expected}`, rates: expected === "routed" ? routedRates : parentRates }] },
        });
        const { id, timestamp } = entries[0];
        const { eligible, overall, rows: [row] } = summarizeCosts([costSession(JSON.stringify([id, timestamp]), timestamp, entries.slice(1))]);
        expect(accounting.baseline).toEqual({ kind: "session-base", model: "stub/parent", rates: parentRates });
        expect(eligible).toBe(1);
        expect(overall).toBeCloseTo(expected === "routed" ? 0.000037 : 0, 10);
        expect(row.parent?.cost).toBeGreaterThan(0);
        expect(row.actualTotal).toBeCloseTo(row.parent!.cost + receipts[1].data.usage.cost, 10);
        expect(row.estimatedTotal).toBeCloseTo(row.parent!.cost + 0.000074, 10);
      }
    }
    if (codemodeFirst) {
      expect(stdout).toContain("Codemode was not run.");
      expect(stdout).not.toContain("Codemode fixture executed");
    }
    const child = requests.filter(({ model, messages }) => model !== "classifier" && messages.some(({ role, content }) => role === "user" && JSON.stringify(content).includes(brief)));
    const expectedChildRequests = [[expected, ...(effort ? [effort] : [])]];
    if (replayOmitted) {
      const prefix = "OMITTED_MODEL_RESULT ";
      const line = stderr.split("\n").find((line) => line.startsWith(prefix));
      expect(line, stderr).toBeDefined();
      const result = JSON.parse(line!.slice(prefix.length));
      expect(result.status, JSON.stringify(result)).toBe(blockDefault ? "failed" : "completed");
      if (blockDefault) expect(result.error).toContain("Launch blocked by subagents.watchdog.rules");
      // The literal ID consumes the suffix, so Pi uses its own default thinking instead.
      else expectedChildRequests.push(literalCollision ? ["parent:low", "medium"] : ["parent", "low"]);
    }
    expect(child.map(({ model, reasoning_effort }) => [model, ...(effort ? [reasoning_effort] : [])]), stderr).toEqual(expectedChildRequests);
    expect(child.every(({ messages }) => !hasInstruction(messages, "Subagent routing: the parent session orchestrates and consolidates"))).toBe(true);
    expect(child.map(({ endpoint }) => endpoint), stderr).toEqual(
      expectedChildRequests.map(() => extensionProvider && !disabledAmbient ? "/extension/v1/chat/completions" : "/v1/chat/completions"),
    );
    expect(requests.filter(({ endpoint }) => endpoint.startsWith("/extension/")), stderr).toEqual(
      extensionProvider && !disabledAmbient ? child : [],
    );
    const classifications = requests.filter(({ model }) => model === "classifier");
    expect(classifications).toHaveLength(expected === "routed" || classifierAnswer || (extensionProvider && disabledAmbient) ? 1 : 0);
    if (classifications.length) expect(JSON.stringify(classifications[0].messages)).toContain(brief);
    const parent = requests.filter((request) => request.model !== "classifier" && !child.includes(request));
    expect(parent.length).toBeGreaterThanOrEqual(briefCommand ? 1 : 2);
    const parentEffort = parentThinking === "off" ? undefined : parentThinking;
    expect(parent.every(({ model, reasoning_effort }) => model === "parent" && reasoning_effort === parentEffort)).toBe(true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}, 25_000);
