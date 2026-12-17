import { calculateCost, type Api, type Model, type Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry, SessionHeader, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { costSession, costSessionStartEntryType, reconcileChildCost, recordCostSessionStart, sessionCostBaseline, summarizeCosts, type CostBaseline, type CostEvidence, type Pricing } from "../src/cost-accounting.ts";
import { decisionEntryType, runEntryType, type RunUsage } from "../src/history.ts";

const rates = { input: 2, output: 4, cacheRead: 1, cacheWrite: 3 };
const spend = (cost: number): RunUsage => ({ input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, cost });
const assistant = (overrides: Record<string, unknown> = {}) => ({
  type: "message", message: { role: "assistant", provider: "demo", model: "first", stopReason: "stop", usage: {
    ...spend(10), totalTokens: 4_000_000, cost: { ...rates, total: 10 },
  }, ...overrides },
}) as SessionEntry;
const terminal = { ...spend(10), turns: 1 };
const reconcile = (entries: SessionEntry[], totals = terminal, pricing: Pricing | undefined = rates) => reconcileChildCost(entries, totals, () => pricing);

test("recordCostSessionStart freezes the initial model and the copied tier schedule across switches and reloads", () => {
  const cost = { ...rates, tiers: [{ ...rates, input: 5, inputTokensAbove: 100 }] };
  const initialModel = { provider: "demo", id: "initial", api: "openai-completions", cost };
  const initialEntry = { type: "model_change", provider: "demo", modelId: "initial" } as SessionEntry;
  const entries = [initialEntry];
  let header = { id: "session", timestamp };
  const pi = { appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data } as SessionEntry) } as unknown as ExtensionAPI;
  const ctx = (model: unknown) => ({ model, sessionManager: { getHeader: () => header, getEntries: () => entries } }) as unknown as ExtensionContext;
  const start = (reason: SessionStartEvent["reason"], model: unknown) => recordCostSessionStart(pi, { type: "session_start", reason }, ctx(model));
  start("startup", initialModel);
  const laterModel = { ...initialModel, id: "switched", cost: { ...rates, input: 10 } };
  entries.push({ ...initialEntry, modelId: "switched" } as SessionEntry);
  cost.tiers[0].input = 100;
  start("reload", laterModel);
  start("resume", laterModel);
  expect(entries).toHaveLength(3);
  expect(sessionCostBaseline(ctx(laterModel))).toEqual({ kind: "session-base", model: "demo/initial", rates: { ...rates, tiers: [{ ...rates, input: 5, inputTokensAbove: 100 }] } });
  header = { ...header, id: "fork" };
  start("fork", laterModel);
  expect(sessionCostBaseline(ctx(laterModel))).toBeUndefined();
  entries.splice(0, entries.length, { ...initialEntry, modelId: "switched" } as SessionEntry);
  start("new", laterModel);
  expect(sessionCostBaseline(ctx(laterModel))).toMatchObject({ model: "demo/switched", rates: laterModel.cost });
});

test("recordCostSessionStart withholds an unverified base without substituting the current model", () => {
  const header = { id: "initial", timestamp } as SessionHeader;
  const initial = { type: "model_change", provider: "demo", modelId: "base" } as SessionEntry;
  const baseModel = { provider: "demo", id: "base", api: "openai-completions", cost: rates };
  for (const model of [undefined, { ...baseModel, id: "switched" }, { ...baseModel, api: "pi-virtual" },
    ...[null, [{ ...rates, inputTokensAbove: -1 }], [{ ...rates, inputTokensAbove: 10, imageOutput: 0 }]].map((tiers) => ({ ...baseModel, cost: { ...rates, tiers } }))]) {
    const entries = [initial];
    const pi = { appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data } as SessionEntry) } as unknown as ExtensionAPI;
    const ctx = { model, sessionManager: { getHeader: () => header, getEntries: () => entries } } as unknown as ExtensionContext;
    recordCostSessionStart(pi, { type: "session_start", reason: "startup" }, ctx);
    expect(entries).toHaveLength(2); // Known parent provenance does not require baseline rates.
    expect(sessionCostBaseline(ctx)).toBeUndefined();
  }
  for (const unavailableHeader of [null, { ...header, parentSession: "/parent" }]) {
    const ctx = { model: baseModel, sessionManager: { getHeader: () => unavailableHeader, getEntries: () => [initial] } } as unknown as ExtensionContext;
    recordCostSessionStart({} as ExtensionAPI, { type: "session_start", reason: "startup" }, ctx);
    expect(sessionCostBaseline(ctx)).toBeUndefined();
  }
  const broken = { sessionManager: { getHeader: () => header, getEntries() { throw new Error("unavailable"); } } } as unknown as ExtensionContext;
  expect(sessionCostBaseline(broken)).toBeUndefined();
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
    [[assistant()], () => ({ ...rates, imageOutput: 0 })],
    [[assistant()], () => ({ ...rates, input: 20 })],
    [[assistant({ usage: { ...usage, cacheWrite1h: 1 } })], () => rates],
    [[assistant({ usage: { ...usage, imageOutput: 1 } })], () => rates],
  ];
  for (const [entries, catalog] of cases) expect(reconcileChildCost(entries, terminal, catalog)?.models).toEqual([{ model: "demo/first", usage: spend(10), rates: undefined }]);
  expect(reconcile([assistant(), assistant()], { input: 2e6, output: 2e6, cacheRead: 2e6, cacheWrite: 2e6, turns: 2, cost: 20 })?.models).toHaveLength(1);
});

const threshold = 272_000;
const longRates = { input: 8, output: 12, cacheRead: 3, cacheWrite: 9 };
const longestRates = { input: 16, output: 24, cacheRead: 6, cacheWrite: 18 };
const tieredRates: Pricing = { ...rates, tiers: [
  { ...longestRates, inputTokensAbove: 400_000 },
  { ...longRates, inputTokensAbove: threshold },
  { ...rates, inputTokensAbove: threshold }, // Equal thresholds use the first tier.
] };
function piUsage(input: number, pricing: Pricing): Usage {
  const usage: Usage = { input, output: 4, cacheRead: 100_000, cacheWrite: 52_000,
    totalTokens: input + 152_004, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  calculateCost({ cost: pricing } as Model<Api>, usage);
  return usage;
}
const runUsage = ({ input, output, cacheRead, cacheWrite, cost }: Usage): RunUsage => ({ input, output, cacheRead, cacheWrite, cost: cost.total });

test.each([
  [119_999, rates], [120_000, rates], [120_001, longRates], [300_000, longestRates],
])("reconcileChildCost matches Pi calculateCost with %i uncached input tokens plus both cache categories", (input, expectedRates) => {
  const usage = piUsage(input, tieredRates);
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    expect(usage.cost[key]).toBeCloseTo(usage[key] * expectedRates[key] / 1e6, 12);
  }
  const totals = runUsage(usage);
  expect(reconcile([assistant({ usage })], { ...totals, turns: 1 }, tieredRates)).toEqual({
    models: [{ model: "demo/first", usage: totals, rates: tieredRates }],
  });
});

test.each([0.5, 2, 2.5])("reconcileChildCost withholds tiered rates for a %s service-tier multiplier", (multiplier) => {
  const usage = piUsage(120_001, tieredRates);
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) usage.cost[key] *= multiplier;
  const totals = runUsage(usage);
  expect(reconcile([assistant({ usage })], { ...totals, turns: 1 }, tieredRates)?.models).toEqual([{ model: "demo/first", usage: totals, rates: undefined }]);
});

test("reconcileChildCost prices a tiered baseline per turn, not by aggregate input", () => {
  const first = piUsage(119_999, rates);
  const second = piUsage(120_001, rates);
  const usage = { input: 240_000, output: 8, cacheRead: 200_000, cacheWrite: 104_000, cost: first.cost.total + second.cost.total };
  const totals = { ...usage, turns: 2 };
  const entries = [assistant({ usage: first }), assistant({ usage: { ...second, cacheWrite1h: 0 } })];
  const baseline: CostBaseline = { kind: "session-base", model: "demo/default", rates: tieredRates };
  const evidence = reconcileChildCost(entries, totals, () => rates, baseline);
  expect(evidence?.models).toEqual([{ model: "demo/first", usage, rates }]);
  expect(evidence?.baselineCost).toBeCloseTo(first.cost.total + piUsage(120_001, tieredRates).cost.total, 12);
  const aggregateCost = calculateCost({ cost: tieredRates } as Model<Api>, {
    ...usage, totalTokens: first.totalTokens + second.totalTokens, cost: { ...first.cost },
  }).total;
  expect(evidence?.baselineCost).not.toBeCloseTo(aggregateCost);
  for (const unsupported of [{ cacheWrite1h: 1 }, { imageOutput: 1 }]) {
    const result = reconcileChildCost([entries[0], assistant({ usage: { ...second, ...unsupported } })], totals, () => rates, baseline);
    expect(result).toEqual({ models: [{ model: "demo/first", usage, rates: undefined }] });
  }
  const wrongTier = reconcile([assistant({ usage: first }), assistant({ usage: second })], totals, tieredRates);
  expect(wrongTier?.models).toEqual([{ model: "demo/first", usage, rates: undefined }]);
});

const receipt = (key: string, requestId: string, status: string, extra: Record<string, unknown> = {}, id = `${requestId}-${status}`) => ({
  type: "custom", customType: runEntryType, id, data: { sessionKey: key, requestId, status, ...extra },
}) as SessionEntry;
const timestamp = "2026-01-01T00:00:00Z";
const startEntry = (key: string, baseline: CostBaseline | undefined = base) => ({ type: "custom", customType: costSessionStartEntryType, data: { sessionKey: key, baseline } }) as SessionEntry;
const session = (key: string, ...entries: SessionEntry[]) => costSession(key, timestamp, [startEntry(key), ...entries]);
const modelEvidence = (model: string, usage: RunUsage, pricing?: Pricing) => ({ models: [{ model, usage, rates: pricing }] });
const base: CostBaseline = { kind: "session-base", model: "d/default", rates };
const done = (key: string, request: string, usage: RunUsage | undefined, evidence?: CostEvidence, runId: string | undefined = request, status = "completed", legacy = false, baseline: CostBaseline | null = base) => [
  receipt(key, request, "submitted"), receipt(key, request, status, { runId, usage, ...(legacy ? { costEvidence: evidence } : { costAccounting: { version: 1, evidence, baseline: baseline ?? undefined } }) }),
];

test("summarizeCosts reprices each worker's token mix at the session base, retaining the same parent cost in both totals", () => {
  const first = { ...spend(10), input: 0 }; // $8 at base rates
  const second = { ...spend(7), cacheRead: 0, cacheWrite: 0 }; // $6 at base rates
  const cheap = spend(4);
  const workers = [...done("a", "1", first, modelEvidence("d/a", first, rates)),
    ...done("a", "2", second, modelEvidence("d/b", second, rates)),
    receipt("a", "reject", "submitted"), receipt("a", "reject", "invalid_request")];
  const parentEntries = [assistant({ usage: { cost: { total: 25 } } }),
    { type: "usage", usage: { cost: { total: 4 } } },
    { type: "compaction", usage: { cost: { total: 2 } } },
    { type: "branch_summary", usage: { cost: { total: 1 } } },
    { type: "message", message: { role: "toolResult", toolName: "subagent", usage: { cost: { total: 17 } } } },
  ] as SessionEntry[];
  const result = summarizeCosts([
    session("a", ...workers, ...parentEntries),
    session("b", ...done("b", "3", cheap, modelEvidence("d/cheap", cheap, { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 0.75 }))),
    session("c", ...done("c", "4", spend(5), modelEvidence("d/a", spend(5), rates), "4", "completed", true)),
  ]);
  expect(result).toMatchObject({ eligible: 2, overall: 3, average: 1.5 });
  expect(result.rows[0]).toMatchObject({ savings: -3, baseModel: "d/default", parent: { cost: 32, complete: true }, actualTotal: 49, estimatedTotal: 46,
    total: { cost: 17 }, rejected: 1, attribution: [{ model: "d/a", usage: first }, { model: "d/b", usage: second }] });
  expect(result.rows[1]).toMatchObject({ savings: 6, actualTotal: 4, estimatedTotal: 10, attribution: [{ model: "d/cheap" }] });
  expect(summarizeCosts([session("a", ...workers.toReversed())]).rows[0].savings).toBe(-3);
  expect(result.rows[2]).toMatchObject({ legacy: 1, savings: undefined, total: undefined });
});

test("summarizeCosts marks partial parent spend and unverifiable or copied histories explicitly", () => {
  const bill = spend(11);
  const workers = done("a", "1", bill, modelEvidence("d/a", bill, rates));
  const recorded = assistant({ usage: { cost: { total: 3 } } });
  for (const partial of [assistant({ usage: undefined }), assistant({ stopReason: "error", usage: { cost: { total: 0 } } }),
    { type: "message" }, { type: "message", message: { role: "toolResult", toolName: "foreign", usage: { cost: { total: 3 } } } }] as SessionEntry[]) {
    expect(summarizeCosts([session("a", ...workers, recorded, partial)]).rows[0]).toMatchObject({
      parent: { complete: false, cost: 3 }, recordedSubtotal: 14, actualTotal: undefined, estimatedTotal: undefined, savings: undefined,
      comparable: { eligible: 1, savings: -1 },
    });
  }
  const huge = assistant({ usage: { cost: { total: Number.MAX_VALUE } } });
  expect(summarizeCosts([session("a", ...workers, huge, huge)]).rows[0]).toMatchObject({ parent: undefined, actualTotal: undefined });
  const conflicting = costSession("a", timestamp, [startEntry("a", { ...base, model: "d/different" }), ...workers]);
  expect(summarizeCosts([session("a", recorded, ...workers), conflicting]).rows[0]).toMatchObject({
    parent: undefined, baseModel: undefined, total: bill, actualTotal: undefined, savings: undefined,
  });
  for (const historical of [costSession("a", timestamp, [startEntry("other"), recorded, ...workers]), costSession("a", timestamp, [startEntry("a"), recorded, ...workers], true)]) {
    expect(summarizeCosts([historical]).rows[0]).toMatchObject({ parent: undefined, recordedSubtotal: 11, actualTotal: undefined, estimatedTotal: undefined, savings: undefined });
  }
  const legacy = { ...base, kind: "native-unrouted" } as unknown as CostBaseline;
  expect(summarizeCosts([session("a", recorded, ...done("a", "old", bill, modelEvidence("d/a", bill, rates), "old", "completed", false, legacy))]).rows[0]).toMatchObject({
    actualTotal: 14, estimatedTotal: undefined, savings: undefined, comparable: { eligible: 0 },
  });
});

test("summarizeCosts compares priced runs independently of session eligibility and uses only their spend", () => {
  const sessions = [
    session("a", ...done("a", "cheap", spend(4), modelEvidence("d/a", spend(4), rates)),
      ...done("a", "unpriced", spend(8), modelEvidence("d/a", spend(8))),
      ...done("a", "no-baseline", spend(9), modelEvidence("d/b", spend(9), rates), "no-baseline", "completed", false, null),
      ...done("a", "failed", spend(3), modelEvidence("d/d", spend(3), rates), "failed", "failed", false, null),
      ...done("a", "legacy", spend(5), undefined, "legacy", "completed", true),
      receipt("a", "pending", "submitted"), receipt("a", "reject", "submitted"), receipt("a", "reject", "invalid_request")),
    session("b", ...done("b", "expensive", spend(12), modelEvidence("d/c", spend(12), rates))),
  ];
  const result = summarizeCosts(sessions);
  expect(result).toMatchObject({ eligible: 1, overall: -2, average: -2,
    coverage: { collected: 5, legacy: 1, unresolved: 1, rejected: 1 },
    comparable: { eligible: 2, baseline: 20, actual: 16, savings: 4, missingAttribution: 1, missingObservedPricing: 1, missingBaselinePricing: 2 },
    rows: [
      { collected: 4, total: { cost: 24 }, savings: undefined, comparable: { eligible: 1, baseline: 10, actual: 4, savings: 6 } },
      { collected: 1, total: { cost: 12 }, savings: -2, comparable: { eligible: 1, baseline: 10, actual: 12, savings: -2 } },
    ],
  });
});

test("summarizeCosts keeps independently priced runs comparable when their session rates conflict", () => {
  const bill = spend(10);
  const runs = [...done("a", "first", bill, modelEvidence("d/a", bill, rates)),
    ...done("a", "second", bill, modelEvidence("d/a", bill, { ...rates, output: 7 }))];
  expect(summarizeCosts([session("a", ...runs)])).toMatchObject({
    eligible: 0, overall: undefined, comparable: { eligible: 2, baseline: 20, actual: 20, savings: 0 },
    rows: [{ savings: undefined, attribution: [{ rates: undefined }] }],
  });
});

test("summarizeCosts accepts only finite tiered baseline costs bounded by the saved schedule", () => {
  const bill = spend(10);
  const baseline = { ...base, rates: tieredRates };
  const evidence = modelEvidence("d/a", bill, tieredRates);
  function summarize(baselineCost?: number) {
    return summarizeCosts([costSession("a", timestamp, [startEntry("a", baseline), ...done("a", "1", bill, { ...evidence, baselineCost }, "1", "completed", false, baseline)])]);
  }
  for (const cost of [10, 25, 64]) {
    expect(summarize(cost)).toMatchObject({ eligible: 1, overall: cost - 10,
      comparable: { eligible: 1, baseline: cost, actual: 10, savings: cost - 10, missingBaselinePricing: 0 },
      rows: [{ attribution: evidence.models }],
    });
  }
  for (const invalid of [undefined, -1, NaN, Infinity, 9, 65]) {
    expect(summarize(invalid)).toMatchObject({ eligible: 0, overall: undefined,
      comparable: { eligible: 0, missingBaselinePricing: 1 }, rows: [{ total: bill, attribution: evidence.models }],
    });
  }
});

test("summarizeCosts bounds a tiered baseline by individual rates, not by the total for any one tier", () => {
  const bill = spend(10);
  const baseline = { ...base, rates: { ...rates, tiers: [{ ...rates, input: 1, output: 5, inputTokensAbove: threshold }] } };
  // Either schedule prices aggregate usage at $10, but the per-category bounds are $9 and $11.
  const evidence = { ...modelEvidence("d/a", bill, rates), baselineCost: 9.5 };
  expect(summarizeCosts([costSession("a", timestamp, [startEntry("a", baseline), ...done("a", "1", bill, evidence, "1", "completed", false, baseline)])])).toMatchObject({
    eligible: 1, overall: -0.5, comparable: { eligible: 1, baseline: 9.5, actual: 10, savings: -0.5 },
  });
});

test("summarizeCosts checks the full tier schedule when merging model attribution", () => {
  const bill = spend(10);
  const tiers = tieredRates.tiers!;
  const first = done("a", "first", bill, modelEvidence("d/a", bill, tieredRates));
  for (const changed of [[], tiers.slice(1), [...tiers].reverse(),
    [{ ...tiers[0], inputTokensAbove: 400_001 }, ...tiers.slice(1)],
    [{ ...tiers[0], output: 999 }, ...tiers.slice(1)]]) {
    const second = done("a", "second", bill, modelEvidence("d/a", bill, { ...rates, tiers: changed }));
    expect(summarizeCosts([session("a", ...first, ...second)])).toMatchObject({ eligible: 0,
      comparable: { eligible: 2 }, rows: [{ attribution: [{ rates: undefined }] }],
    });
  }
  expect(summarizeCosts([session("a", ...first, ...done("a", "second", bill, modelEvidence("d/a", bill, tieredRates)))])).toMatchObject({
    eligible: 1, comparable: { eligible: 2 }, rows: [{ attribution: [{ rates: tieredRates }] }],
  });
});

test("summarizeCosts deduplicates resumed copies, ignores inherited receipts, and rejects ambiguous request and run IDs", () => {
  const bill = spend(10);
  const entries = done("origin", "r", bill, modelEvidence("d/a", bill, rates));
  const origin = session("origin", { type: "custom", customType: "other" } as SessionEntry, { type: "custom", customType: runEntryType } as SessionEntry,
    receipt("origin", "", "submitted"), ...entries);
  expect(summarizeCosts([origin, session("fork", ...entries), session("origin", ...entries)])).toMatchObject({ rows: [{ key: "origin", collected: 1 }], eligible: 1, overall: 0 });
  for (const other of [session("duplicate-request", ...done("duplicate-request", "r", bill)), session("duplicate-run", ...done("duplicate-run", "different", bill, undefined, "r")),
    session("origin", receipt("origin", "r", "completed", {}, "another-entry-id"))]) {
    expect(summarizeCosts([origin, other])).toMatchObject({ rows: [{ unresolved: 1 }, ...(other.key === "origin" ? [] : [{ unresolved: 1 }])],
      overall: undefined, average: undefined, eligible: 0, comparable: { eligible: 0 } });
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
    expect(summarizeCosts([session("a", ...verified, ...entries)])).toMatchObject({ overall: undefined, average: undefined, rows: [{ estimatedTotal: undefined, savings: undefined }] });
  }
  expect(summarizeCosts([session("a", ...done("a", "zero", spend(0)))]).rows[0]).toMatchObject({ collected: 1, total: spend(0), unattributed: spend(0), savings: undefined });
});

test("summarizeCosts keeps historical spend and withholds savings for absent or invalid baseline snapshots", () => {
  const bill = spend(10);
  const evidence = modelEvidence("d/a", bill, rates);
  for (const baseline of [null, { ...base, model: "d/" }, { ...base, kind: "unknown" },
    { ...base, model: "unqualified" }, { ...base, rates: { ...rates, cacheRead: -1 } },
    { ...base, rates: { ...rates, input: Number.MAX_VALUE, output: Number.MAX_VALUE } }]) {
    const entries = done("a", "1", bill, evidence, "1", "completed", false, baseline as CostBaseline | null);
    expect(summarizeCosts([session("a", ...entries)])).toMatchObject({
      eligible: 0, overall: undefined, comparable: { eligible: 0, baseline: 0, actual: 0, savings: 0 },
      rows: [{ collected: 1, total: bill, attribution: evidence.models, estimatedTotal: undefined, savings: undefined, comparable: { eligible: 0 } }],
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
