import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { reconcileChildCost, snapshotWorkerBaseline, summarizeCosts, type CostBaseline, type CostEvidence, type Rates } from "../src/cost-accounting.ts";
import { decisionEntryType, runEntryType, type RunUsage } from "../src/history.ts";

const rates = { input: 2, output: 4, cacheRead: 1, cacheWrite: 3 };
const spend = (cost: number): RunUsage => ({ input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, cost });
const assistant = (overrides: Record<string, unknown> = {}) => ({
  type: "message", message: { role: "assistant", provider: "demo", model: "first", stopReason: "stop", usage: {
    ...spend(10), totalTokens: 4_000_000, cost: { ...rates, total: 10 },
  }, ...overrides },
}) as SessionEntry;
const terminal = { ...spend(10), turns: 1 };
const reconcile = (entries: SessionEntry[], totals = terminal, pricing: Rates | undefined = rates) => reconcileChildCost(entries, totals, () => pricing);

test("snapshotWorkerBaseline requires an exact available worker with validated flat pricing", () => {
  const model = { provider: "d", id: "alias/default", api: "openai-completions", cost: rates };
  const snapshot = (parent: unknown, models: unknown[], registered: string[] = []) => snapshotWorkerBaseline({
    model: parent, modelRegistry: { getAll: () => models, getAvailable: () => models, getRegisteredProviderIds: () => registered },
  } as unknown as ExtensionContext, "native-unrouted");
  expect(snapshot(model, [{ ...model, provider: "other" }, { ...model, id: "default" }, model])).toEqual({
    kind: "native-unrouted", model: "d/alias/default", rates,
  });
  for (const parent of [null, { ...model, provider: "" }, { ...model, id: "" }, { ...model, id: "invalid id" }]) {
    expect(snapshot(parent, [model])).toBeUndefined();
  }
  expect(snapshot(model, [{ ...model, provider: "other" }, { ...model, id: "default" }])).toBeUndefined();
  expect(snapshot(model, [{ ...model, api: "pi-virtual" }])).toBeUndefined();
  expect(snapshot(model, [model], ["d"])).toBeUndefined();
  expect(snapshot(model, [{ ...model, cost: undefined }])).toBeUndefined();
  expect(snapshotWorkerBaseline({ model } as unknown as ExtensionContext, "brief-default")).toBeUndefined();
});

test.each([
  { provider: "d", id: "alias/default:low" }, // literal ID, case-insensitive
  { provider: "d", id: "ALIAS/DEFAULT:LOW" },
  { provider: "d", id: "another", name: "alias/default:low preview" }, // provider-local fuzzy match before suffix parsing
  { provider: "other", id: "d/alias/default:low" }, // bare ID on another provider
  { provider: "other", id: "another", name: "d/alias/default:low preview" }, // global fuzzy match
  { provider: "other", id: "d/alias/default" }, // base selector can also be a bare ID
  { provider: "d/alias", id: "custom" }, // longer provider prefix, even with no exact match
  { provider: "D", id: "alias/default" },
  { provider: "d", id: "ALIAS/DEFAULT" },
])("snapshotWorkerBaseline withholds pricing for a competing Pi selector: %j", (competitor) => {
  const model = { provider: "d", id: "alias/default", api: "openai-completions", cost: rates };
  const ctx = { model, modelRegistry: { getAll: () => [model, competitor], getAvailable: () => [model], getRegisteredProviderIds: () => [] } } as unknown as ExtensionContext;
  expect(snapshotWorkerBaseline(ctx, "native-unrouted")).toBeUndefined();
  expect(snapshotWorkerBaseline(ctx, "brief-default", "low")).toBeUndefined();
});

test("snapshotWorkerBaseline uses the unchanged brief thinking and rejects replacement of a literal parent suffix", () => {
  const model = { provider: "d", id: "default", api: "openai-completions", cost: rates };
  const literal = { ...model, id: "default:high" };
  const ctx = { model, modelRegistry: { getAll: () => [model, literal], getAvailable: () => [model, literal], getRegisteredProviderIds: () => [] } };
  expect(snapshotWorkerBaseline(ctx as unknown as ExtensionContext, "brief-default", "low")).toMatchObject({ model: "d/default" });
  expect(snapshotWorkerBaseline({ ...ctx, model: literal } as unknown as ExtensionContext, "brief-default", "low")).toBeUndefined();
});

test("reconcileChildCost uses the observed provider/model, not the requested route, and retains provider totals", () => {
  const observed = assistant({ usage: { ...spend(0), totalTokens: 4_000_000, cost: { ...rates, total: 0, totalFromProvider: true } } });
  const evidence = reconcileChildCost([{ type: "model_change" } as SessionEntry, { type: "message", message: { role: "user" } } as SessionEntry, observed], { ...terminal, cost: 0 }, (provider, model) => {
    expect([provider, model]).toEqual(["demo", "first"]);
    return rates;
  });
  expect(evidence?.models).toEqual([{ model: "demo/first", usage: spend(0), rates }]);
});

test("reconcileChildCost rejects incomplete messages, supplementary spend and unmatched wire totals", () => {
  const usage = { ...spend(10), totalTokens: 4_000_000, cost: { ...rates, total: 10 } };
  for (const entries of [[], ...["usage", "compaction", "branch_summary"].map((type) => [assistant(), { type } as SessionEntry])]) {
    expect(reconcile(entries)).toBeUndefined();
  }
  for (const overrides of [{ provider: "" }, { model: "" }, { usage: undefined }, ...["error", "aborted", "pending", "deferred"].map((stopReason) => ({ stopReason })),
    ...[{ cost: undefined }, { cacheRead: undefined }, { input: -1 }, { totalTokens: NaN }, { totalTokens: 0 }, { totalTokens: 1 },
      ...[{ input: NaN }, { total: NaN }, { total: 0 }, { total: 11 }].map((patch) => ({ cost: { ...usage.cost, ...patch } }))].map((patch) => ({ usage: { ...usage, ...patch } }))]) {
    expect(reconcile([assistant(overrides)])).toBeUndefined();
  }
  for (const patch of [{ turns: 2 }, { cacheWrite: 2 }, { cost: 9 }]) expect(reconcile([assistant()], { ...terminal, ...patch })).toBeUndefined();
});

test("reconcileChildCost preserves spend but not rate snapshots for unsupported or inconsistent pricing", () => {
  const usage = { ...spend(10), totalTokens: 4_000_000, cost: { ...rates, total: 10 } };
  const cases: Array<[SessionEntry[], Parameters<typeof reconcileChildCost>[2]]> = [
    [[assistant()], () => undefined], [[assistant()], () => ({ ...rates, input: NaN })],
    [[assistant()], () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })],
    [[assistant()], () => ({ ...rates, tiers: [{ ...rates, inputTokensAbove: 100 }] })],
    [[assistant()], () => ({ ...rates, input: 20 })],
    [[assistant({ usage: { ...usage, cacheWrite1h: 1 } })], () => rates],
  ];
  for (const [entries, catalog] of cases) expect(reconcileChildCost(entries, terminal, catalog)?.models).toEqual([{ model: "demo/first", usage: spend(10), rates: undefined }]);
  expect(reconcile([assistant(), assistant()], { input: 2e6, output: 2e6, cacheRead: 2e6, cacheWrite: 2e6, turns: 2, cost: 20 })?.models).toHaveLength(1);
});

const receipt = (key: string, requestId: string, status: string, extra: Record<string, unknown> = {}, id = `${requestId}-${status}`) => ({
  type: "custom", customType: runEntryType, id, data: { sessionKey: key, requestId, status, ...extra },
}) as SessionEntry;
const session = (key: string, ...entries: SessionEntry[]) => ({ key, timestamp: "2026-01-01T00:00:00Z", entries });
const modelEvidence = (model: string, usage: RunUsage, pricing?: Rates) => ({ models: [{ model, usage, rates: pricing }] });
const nativeDefault: CostBaseline = { kind: "native-unrouted", model: "d/default", rates };
const done = (key: string, request: string, usage: RunUsage | undefined, evidence?: CostEvidence, runId: string | undefined = request, status = "completed", legacy = false, baseline: CostBaseline | null = nativeDefault) => [
  receipt(key, request, "submitted"), receipt(key, request, status, { runId, usage, ...(legacy ? { costEvidence: evidence } : { costAccounting: { version: 1, evidence, baseline: baseline ?? undefined } }) }),
];

test("summarizeCosts prices each worker's own mix, including cache, with its dispatch default and sums signed deltas", () => {
  const secondRates = { input: 1, output: 3, cacheRead: 5, cacheWrite: 6 };
  const first = { ...spend(7), input: 0 };
  const second = { ...spend(6), cacheRead: 0, cacheWrite: 0 };
  const secondDefault: CostBaseline = { kind: "brief-default", model: "e/other/default", rates: secondRates };
  const cheap = spend(4);
  const sessions = [
    session("a", ...done("a", "1", first, modelEvidence("d/a", first, rates)), ...done("a", "2", second, modelEvidence("d/b", second, secondRates), "2", "completed", false, secondDefault),
      receipt("a", "reject", "submitted"), receipt("a", "reject", "invalid_request")),
    session("b", ...done("b", "3", cheap, modelEvidence("d/cheap", cheap, { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 0.75 }))),
    session("c", ...done("c", "4", spend(5), modelEvidence("d/a", spend(5), rates), "4", "completed", true)),
  ];
  const result = summarizeCosts(sessions);
  expect(result).toMatchObject({ eligible: 2, overall: 5, average: 2.5 });
  expect(result.rows[0]).toMatchObject({ savings: -1, baseline: { models: ["d/default", "e/other/default"], comparisons: ["native-unrouted", "brief-default"], cost: 12 }, total: { cost: 13 }, rejected: 1, attribution: [{ model: "d/a", usage: first }, { model: "d/b", usage: second }] });
  expect(result.rows[1]).toMatchObject({ savings: 6, attribution: [{ model: "d/cheap" }], baseline: { models: ["d/default"], cost: 10 } });
  expect(summarizeCosts([session("a", ...sessions[0].entries.slice(2, 4), ...sessions[0].entries.slice(0, 2))]).rows[0].savings).toBe(-1);
  expect(result.rows[2]).toMatchObject({ legacy: 1, savings: undefined, total: undefined });
});

test("summarizeCosts deduplicates resumed copies, ignores inherited receipts, and rejects ambiguous request and run IDs", () => {
  const bill = spend(10);
  const entries = done("origin", "r", bill, modelEvidence("d/a", bill, rates));
  const origin = session("origin", { type: "custom", customType: "other" } as SessionEntry, { type: "custom", customType: runEntryType } as SessionEntry,
    receipt("origin", "", "submitted"), ...entries);
  expect(summarizeCosts([origin, session("fork", ...entries), session("origin", ...entries)])).toMatchObject({ rows: [{ key: "origin", collected: 1 }], eligible: 1, overall: 0 });
  for (const other of [session("duplicate-request", ...done("duplicate-request", "r", bill)), session("duplicate-run", ...done("duplicate-run", "different", bill, undefined, "r")),
    session("origin", receipt("origin", "r", "completed", {}, "another-entry-id"))]) {
    expect(summarizeCosts([origin, other])).toMatchObject({ rows: [{ unresolved: 1 }, ...(other.key === "origin" ? [] : [{ unresolved: 1 }])], overall: undefined, average: undefined, eligible: 0 });
  }
});

test("summarizeCosts excludes sessions with partial evidence, invalid pricing, or conflicting rates", () => {
  const bill = spend(10);
  const verified = done("a", "verified", bill, modelEvidence("d/a", bill, rates));
  for (const entries of [[receipt("a", "missing", "submitted")], [receipt("a", "terminal-only", "completed")],
    [receipt("a", "no-run", "submitted"), receipt("a", "no-run", "completed")], done("a", "no-usage", undefined), done("a", "failed", bill, modelEvidence("d/a", bill, rates), "failed-run", "failed"),
    done("a", "unpriced", bill, modelEvidence("d/a", bill)), done("a", "different", bill, modelEvidence("d/a", bill, { ...rates, output: 7 })),
    done("a", "bad", spend(0), modelEvidence("d/a", bill, rates)), done("a", "empty", bill, { models: [] }), done("a", "unqualified", bill, modelEvidence("unqualified", bill, rates)),
    done("a", "duplicate", bill, { models: [{ model: "d/a", usage: bill }, { model: "d/a", usage: bill }] }),
    done("a", "negative", bill, modelEvidence("d/a", spend(-1), rates))]) {
    expect(summarizeCosts([session("a", ...verified, ...entries)])).toMatchObject({ overall: undefined, average: undefined, rows: [{ baseline: undefined, savings: undefined }] });
  }
  expect(summarizeCosts([session("a", ...done("a", "zero", spend(0)))]).rows[0]).toMatchObject({ collected: 1, total: spend(0), unattributed: spend(0), savings: undefined });
});

test("summarizeCosts keeps historical spend and withholds savings for absent or invalid baseline snapshots", () => {
  const bill = spend(10);
  const evidence = modelEvidence("d/a", bill, rates);
  for (const baseline of [null, { ...nativeDefault, model: "d/" }, { ...nativeDefault, kind: "unknown" },
    { ...nativeDefault, model: "unqualified" }, { ...nativeDefault, rates: { ...rates, cacheRead: -1 } },
    { ...nativeDefault, rates: { ...rates, input: Number.MAX_VALUE, output: Number.MAX_VALUE } }]) {
    const entries = done("a", "1", bill, evidence, "1", "completed", false, baseline as CostBaseline | null);
    expect(summarizeCosts([session("a", ...entries)])).toMatchObject({
      eligible: 0, overall: undefined, rows: [{ collected: 1, total: bill, attribution: evidence.models, baseline: undefined, savings: undefined }],
    });
  }
});

test("summarizeCosts uses wire totals for new receipts, including unattributed and unsuccessful workers", () => {
  const observed = spend(10);
  const wire = spend(10.00000000001);
  const known = done("a", "known", wire, modelEvidence("d/a", observed, rates));
  const [priced] = summarizeCosts([session("a", ...known)]).rows;
  expect(priced).toMatchObject({ total: wire, attribution: [{ usage: observed }] });
  const legacy = done("a", "legacy", observed, modelEvidence("d/a", observed, rates), "legacy", "completed", true);
  expect(summarizeCosts([session("a", ...known, ...legacy)]).rows[0]).toMatchObject({
    collected: 1, legacy: 1, total: wire, savings: undefined,
  });
  const unknown = done("a", "missing-file", spend(3));
  const failed = done("a", "failed", spend(7), modelEvidence("d/a", spend(7), rates), "failed", "failed");
  expect(summarizeCosts([session("a", ...known, ...unknown, ...failed)]).rows[0]).toMatchObject({
    collected: 3, total: { ...wire, input: 3e6, output: 3e6, cacheRead: 3e6, cacheWrite: 3e6, cost: wire.cost + 10 },
    unattributed: { ...wire, input: 2e6, output: 2e6, cacheRead: 2e6, cacheWrite: 2e6, cost: 10 },
    attribution: [{ model: "d/a", usage: observed }], savings: undefined,
  });
});

test("summarizeCosts ignores routing decision entries, even ones that share a receipt's request ID", () => {
  const decision = (requestId: string) => ({ type: "custom", id: `decision-${requestId}`, customType: decisionEntryType, data: {
    toolCallId: "call", at: "2026-01-01T00:00:00Z", sessionKey: "a", requestId, outcome: "routed", attempts: [], durationMs: 1, versions: {},
    status: "completed", runId: requestId, usage: spend(99),
  } }) as SessionEntry;
  const receipts = done("a", "1", spend(10), modelEvidence("d/a", spend(10), rates));
  expect(summarizeCosts([session("a", decision("1"), ...receipts, decision("2"))])).toEqual(summarizeCosts([session("a", ...receipts)]));
  expect(summarizeCosts([session("a", decision("1"))]).rows).toEqual([]);
});
