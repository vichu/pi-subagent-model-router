import type { ModelCost, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import type { RunReceipt, RunUsage } from "./history.ts";
import { reportedRunUsage, runEntryType, runSessionKey } from "./history.ts";

const categories = ["input", "output", "cacheRead", "cacheWrite"] as const;
export type Rates = Record<(typeof categories)[number], number>;
export type PricingTier = Rates & { inputTokensAbove: number };
export type Pricing = Rates & { tiers?: PricingTier[] };
export type CostModel = { model: string; usage: RunUsage; rates?: Pricing };
export type CostEvidence = { models: CostModel[]; baselineCost?: number };
export type CostBaseline = { kind: "session-base"; model: string; rates: Pricing };

const emptyUsage = (): RunUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
const add = (target: RunUsage, usage: RunUsage) => {
  for (const key of categories) target[key] += usage[key];
  target.cost += usage.cost;
};
const price = (usage: RunUsage, rates: Rates) => categories.reduce((usd, key) => usd + usage[key] / 1_000_000 * rates[key], 0);
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-10 * Math.max(1, a, b);
const nonnegative = (value: number) => Number.isFinite(value) && value >= 0;
const sameUsage = (a: RunUsage, b: RunUsage) => categories.every((key) => a[key] === b[key]) && close(a.cost, b.cost);
const sameRates = (a: Rates, b: Rates) => categories.every((key) => a[key] === b[key]);

function samePricing(a: Pricing, b: Pricing) {
  const aTiers = a.tiers ?? [];
  const bTiers = b.tiers ?? [];
  return sameRates(a, b) && aTiers.length === bTiers.length && aTiers.every((tier, i) =>
    tier.inputTokensAbove === bTiers[i].inputTokensAbove && sameRates(tier, bTiers[i]));
}

type ImageOutputCarrier = Rates | Usage;
const imageOutput = (value: ImageOutputCarrier) => "imageOutput" in value ? value.imageOutput : undefined;
const validRates = (rates: Rates) => categories.every((key) => nonnegative(rates[key]));
const copyRates = ({ input, output, cacheRead, cacheWrite }: Rates): Rates => ({ input, output, cacheRead, cacheWrite });

function pricing(cost: ModelCost | Pricing | undefined): Pricing | undefined {
  if (!cost || typeof cost !== "object" || imageOutput(cost) !== undefined || !validRates(cost) || !categories.some((key) => cost[key] > 0)) return;
  const tiers: PricingTier[] = [];
  if (cost.tiers !== undefined) {
    if (!Array.isArray(cost.tiers)) return;
    for (const tier of cost.tiers) {
      if (!tier || imageOutput(tier) !== undefined || !validRates(tier) || !nonnegative(tier.inputTokensAbove)) return;
      tiers.push({ ...copyRates(tier), inputTokensAbove: tier.inputTokensAbove });
    }
  }
  return tiers.length ? { ...copyRates(cost), tiers } : copyRates(cost);
}

// Match Pi's calculateCost: one schedule entry prices the full turn, with the first tier winning ties.
function ratesFor(schedule: Pricing, inputTokens: number): Rates {
  let rates: Rates = schedule;
  let matchedThreshold = -1;
  for (const tier of schedule.tiers ?? []) {
    if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matchedThreshold) {
      rates = tier;
      matchedThreshold = tier.inputTokensAbove;
    }
  }
  return rates;
}

const qualifiedModel = (model: unknown): model is string => typeof model === "string" && /^[^/\s]+\/\S+$/.test(model);

export const costSessionStartEntryType = "pi-subagent-model-router:cost-session-start:v1";
type CostSessionStart = { sessionKey: string; baseline?: CostBaseline };

function sessionStart(key: string, entries: SessionEntry[]): CostSessionStart | undefined {
  const starts = entries.flatMap((entry) => {
    if (entry.type !== "custom" || entry.customType !== costSessionStartEntryType) return [];
    const start = entry.data as CostSessionStart | undefined;
    return start?.sessionKey === key ? [start] : [];
  });
  return starts.length === 1 ? starts[0] : undefined;
}

export function recordCostSessionStart(pi: ExtensionAPI, event: SessionStartEvent, ctx: ExtensionContext) {
  if (event.reason !== "startup" && event.reason !== "new") return;
  const manager = ctx.sessionManager;
  const key = runSessionKey(manager);
  if (!key || manager.getHeader()?.parentSession !== undefined) return;
  const entries = manager.getEntries();
  // Pi writes the initial model (if any) and thinking level before session_start. A
  // startup loading an existing transcript must not snapshot its current selection.
  if (entries.some((entry) => entry.type !== "model_change" && entry.type !== "thinking_level_change") ||
      entries.filter((entry) => entry.type === "model_change").length > 1) return;
  const initial = entries[0];
  const model = ctx.model;
  const baseline = initial?.type === "model_change" && model && model.api !== "pi-virtual" &&
    initial.provider === model.provider && initial.modelId === model.id
    ? verifiedBaseline({ kind: "session-base", model: `${model.provider}/${model.id}`, rates: model.cost }) : undefined;
  pi.appendEntry<CostSessionStart>(costSessionStartEntryType, { sessionKey: key, baseline });
}

export function sessionCostBaseline(ctx: ExtensionContext): CostBaseline | undefined {
  try {
    const manager = ctx.sessionManager;
    const key = runSessionKey(manager);
    if (key && manager.getHeader()?.parentSession === undefined) return verifiedBaseline(sessionStart(key, manager.getEntries())?.baseline);
  } catch {
    return undefined; // A missing comparison must not affect dispatch.
  }
}

function verifiedBaseline(baseline: CostBaseline | undefined): CostBaseline | undefined {
  if (baseline?.kind !== "session-base" || !qualifiedModel(baseline.model)) return;
  const rates = pricing(baseline.rates);
  if (rates) return { kind: baseline.kind, model: baseline.model, rates };
}

type AssistantTurn = { provider: string; model: string; usage: Usage; tokens: RunUsage };

// "abort" means the child's cost cannot be reconciled; "skip" means the entry carries no charge.
function assistantTurn(entry: SessionEntry): AssistantTurn | "abort" | "skip" {
  // Delegation's terminal totals do not cover these other Pi charges.
  if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") return "abort";
  if (entry.type !== "message" || entry.message.role !== "assistant") return "skip";
  const { provider, model, usage, stopReason } = entry.message;
  if (!provider || !model || !usage || stopReason === "error" || stopReason === "aborted" || stopReason === "pending" || stopReason === "deferred") return "abort";
  const { input, output, cacheRead, cacheWrite, totalTokens, cost } = usage;
  if (!cost || !categories.every((key) => Number.isSafeInteger(usage[key]) && usage[key] >= 0 && nonnegative(cost[key])) ||
      !Number.isSafeInteger(totalTokens) || totalTokens <= 0 || totalTokens !== input + output + cacheRead + cacheWrite ||
      !nonnegative(cost.total)) return "abort";
  if (cost.totalFromProvider !== true &&
      (cost.total === 0 || !close(cost.total, categories.reduce((sum, key) => sum + cost[key], 0)))) return "abort";
  return { provider, model, usage, tokens: { input, output, cacheRead, cacheWrite, cost: cost.total } };
}

export function reconcileChildCost(entries: SessionEntry[], terminal: RunUsage & { turns: number }, lookup: (provider: string, model: string) => ModelCost | undefined, baseline?: CostBaseline): CostEvidence | undefined {
  const models = new Map<string, CostModel>();
  const total = emptyUsage();
  const baselineRates = verifiedBaseline(baseline)?.rates;
  let baselineCost = baselineRates?.tiers ? 0 : undefined;
  let turns = 0;
  for (const entry of entries) {
    const turn = assistantTurn(entry);
    if (turn === "abort") return;
    if (turn === "skip") continue;
    const { provider, model, usage, tokens } = turn;
    const id = `${provider}/${model}`;
    const inputTokens = tokens.input + tokens.cacheRead + tokens.cacheWrite;
    const schedule = pricing(lookup(provider, model));
    const turnRates = schedule && ratesFor(schedule, inputTokens);
    const imageTokens = imageOutput(usage);
    const supported = (usage.cacheWrite1h === undefined || usage.cacheWrite1h === 0) && (imageTokens === undefined || imageTokens === 0);
    // Require Pi's observed components to corroborate the selected catalog rates, not service-tier adjustments.
    const corroborated = supported && turnRates && categories.every((key) => {
      const expected = tokens[key] / 1_000_000 * turnRates[key];
      return Number.isFinite(expected) && close(usage.cost[key], expected);
    });
    const row = models.get(id) ?? { model: id, usage: emptyUsage(), rates: schedule };
    if (!corroborated || !schedule || !row.rates || !samePricing(schedule, row.rates)) row.rates = undefined;
    if (baselineCost !== undefined && baselineRates) {
      baselineCost = supported ? baselineCost + price(tokens, ratesFor(baselineRates, inputTokens)) : undefined;
    }
    models.set(id, row);
    add(row.usage, tokens);
    add(total, tokens);
    turns++;
  }
  if (!turns || turns !== terminal.turns || !sameUsage(total, terminal)) return;
  return { models: [...models.values()], ...(baselineCost !== undefined && Number.isFinite(baselineCost) ? { baselineCost } : {}) };
}

function verifiedModels(evidence: CostEvidence | undefined, terminal: RunUsage): CostModel[] | undefined {
  if (!Array.isArray(evidence?.models) || evidence.models.length === 0) return;
  const total = emptyUsage();
  const ids = new Set<string>();
  for (const row of evidence.models) {
    if (typeof row?.model !== "string" || !row.model.includes("/") || ids.has(row.model)) return;
    const usage = reportedRunUsage(row.usage);
    if (!usage) return;
    ids.add(row.model);
    add(total, usage);
  }
  if (sameUsage(total, terminal)) {
    return evidence.models.map(({ model, usage, rates }) => ({ model, usage, rates: pricing(rates) }));
  }
}

type ParentCost = { cost: number; complete: boolean };

function recordedParentCost(entries: SessionEntry[]): ParentCost | undefined {
  let cost = 0;
  let complete = true;
  for (const entry of entries) {
    let usage: Usage | undefined;
    if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
      usage = entry.usage;
    } else if (entry.type === "message" && entry.message?.role === "assistant") {
      usage = entry.message.usage;
      if (entry.message.stopReason === "pending" || entry.message.stopReason === "deferred" ||
          ((entry.message.stopReason === "error" || entry.message.stopReason === "aborted") && !usage?.cost?.total)) complete = false;
    } else if (entry.type === "message" && !entry.message) {
      complete = false;
      continue;
    } else {
      // Tool outputs can repeat worker usage already in a receipt or carry third-party
      // charges of unknown ownership. Do not count them as parent model calls.
      if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage && entry.message.toolName !== "subagent") complete = false;
      continue;
    }
    const amount = usage?.cost?.total;
    if (amount === undefined || !nonnegative(amount)) complete = false;
    else cost += amount;
  }
  if (Number.isFinite(cost)) return { cost, complete };
}

export function costSession(key: string, timestamp: string, entries: SessionEntry[], linked = false) {
  const start = linked ? undefined : sessionStart(key, entries);
  return { key, timestamp, baseline: verifiedBaseline(start?.baseline), parent: start && recordedParentCost(entries),
    receipts: entries.flatMap((entry) => entry.type === "custom" && entry.customType === runEntryType
      ? [{ id: entry.id, run: entry.data as RunReceipt | undefined }] : []) };
}

export type CostSession = ReturnType<typeof costSession>;
type SessionReceipts = Omit<CostSession, "key" | "receipts"> & { requests: Map<string, RunReceipt[]> };
const sameBaseline = (a: CostBaseline | undefined, b: CostBaseline | undefined) =>
  a && b && a.model === b.model && samePricing(a.rates, b.rates);

function groupReceipts(sessions: CostSession[]) {
  const bySession = new Map<string, SessionReceipts>();
  const owners = new Map<string, Set<string>>();
  const runRequests = new Map<string, Set<string>>();
  const seen = new Set<string>();
  const remember = (map: Map<string, Set<string>>, key: string, value: string) => {
    const group = map.get(key) ?? new Set<string>();
    group.add(value);
    map.set(key, group);
  };
  for (const { key, timestamp, receipts, parent, baseline } of sessions) {
    const previous = bySession.get(key);
    const session = previous ?? { timestamp, parent, baseline, requests: new Map<string, RunReceipt[]>() };
    if (previous) {
      if (!parent || previous.parent?.cost !== parent.cost || previous.parent.complete !== parent.complete) session.parent = undefined;
      if (!sameBaseline(previous.baseline, baseline)) session.baseline = undefined;
    }
    bySession.set(key, session);
    for (const { id, run } of receipts) {
      if (run?.sessionKey !== key || !run.requestId) continue; // Copied fork/clone receipts belong to their original session.
      const fingerprint = JSON.stringify([key, id, run]);
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      const group = session.requests.get(run.requestId) ?? [];
      group.push(run);
      session.requests.set(run.requestId, group);
      remember(owners, run.requestId, key);
      if (run.runId) remember(runRequests, run.runId, JSON.stringify([key, run.requestId]));
    }
  }
  return { bySession, owners, runRequests };
}

type RequestOutcome =
  | { kind: "unresolved" | "rejected" | "legacy" }
  | { kind: "collected"; usage: RunUsage; evidence: CostModel[] | undefined; baselineCost: number | undefined };

function verifiedBaselineCost(rates: Pricing, usage: RunUsage, captured?: number): number | undefined {
  if (!rates.tiers) return price(usage, rates);
  if (captured === undefined || !nonnegative(captured)) return;
  // Without the turns, only the per-category bounds of the captured estimate can be verified.
  const min = copyRates(rates);
  const max = copyRates(rates);
  for (const tier of rates.tiers) {
    for (const key of categories) {
      min[key] = Math.min(min[key], tier[key]);
      max[key] = Math.max(max[key], tier[key]);
    }
  }
  const lower = price(usage, min);
  const upper = price(usage, max);
  // Comparing a per-turn sum to an aggregate price can introduce rounding differences.
  const withinRoundoff = (bound: number) => Number.isFinite(bound) && Math.abs(captured - bound) <= 1e-10 * Math.max(captured, bound);
  if ((captured >= lower || withinRoundoff(lower)) && (captured <= upper || withinRoundoff(upper))) return captured;
}

function classifyRequest(id: string, receipts: RunReceipt[], owners: Map<string, Set<string>>, runRequests: Map<string, Set<string>>, base: CostBaseline | undefined): RequestOutcome {
  const terminal = receipts.find(({ status }) => status !== "submitted");
  if (receipts.length !== 2 || receipts.filter(({ status }) => status === "submitted").length !== 1 || !terminal || owners.get(id)!.size !== 1) {
    return { kind: "unresolved" };
  }
  if (terminal.status === "invalid_request" && !terminal.runId) return { kind: "rejected" };
  const usage = reportedRunUsage(terminal.usage);
  if (!terminal.runId || runRequests.get(terminal.runId)!.size !== 1 || !usage) return { kind: "unresolved" };
  if (terminal.costAccounting?.version !== 1) return { kind: "legacy" };
  const captured = terminal.costAccounting.evidence;
  const evidence = terminal.status === "completed" ? verifiedModels(captured, usage) : undefined;
  const baseline = verifiedBaseline(terminal.costAccounting.baseline);
  const baselineCost = baseline && sameBaseline(base, baseline) ? verifiedBaselineCost(baseline.rates, usage, evidence ? captured?.baselineCost : undefined) : undefined;
  return { kind: "collected", usage, evidence, baselineCost };
}

function mergeAttribution(models: Map<string, CostModel>, evidence: CostModel[]) {
  for (const model of evidence) {
    const row = models.get(model.model) ?? { ...model, usage: emptyUsage() };
    if (!model.rates || !row.rates || !samePricing(model.rates, row.rates)) row.rates = undefined;
    add(row.usage, model.usage);
    models.set(model.model, row);
  }
}

export type ComparableRuns = {
  eligible: number; baseline: number; actual: number; savings: number;
  missingAttribution: number; missingObservedPricing: number; missingBaselinePricing: number;
};
const emptyComparableRuns = (): ComparableRuns => ({
  eligible: 0, baseline: 0, actual: 0, savings: 0,
  missingAttribution: 0, missingObservedPricing: 0, missingBaselinePricing: 0,
});

export function summarizeCosts(sessions: CostSession[]) {
  const { bySession, owners, runRequests } = groupReceipts(sessions);
  const rows = [...bySession].flatMap(([key, { timestamp, requests, parent, baseline }]) => {
    if (!requests.size) return [];
    const total = emptyUsage();
    const models = new Map<string, CostModel>();
    const unattributed = emptyUsage();
    const counts = { rejected: 0, unresolved: 0, legacy: 0 };
    const comparable = emptyComparableRuns();
    let collected = 0, unattributedCount = 0, baselineCount = 0, baselineCost = 0, delta = 0;
    for (const [id, receipts] of requests) {
      const outcome = classifyRequest(id, receipts, owners, runRequests, baseline);
      if (outcome.kind !== "collected") {
        counts[outcome.kind]++;
        continue;
      }
      collected++;
      add(total, outcome.usage);
      const cost = outcome.baselineCost;
      const pricedBase = cost !== undefined && Number.isFinite(cost);
      if (!pricedBase) comparable.missingBaselinePricing++;
      if (!outcome.evidence) {
        comparable.missingAttribution++;
        unattributedCount++;
        add(unattributed, outcome.usage);
        continue;
      }
      mergeAttribution(models, outcome.evidence);
      const pricedModels = outcome.evidence.every(({ rates }) => rates);
      if (!pricedModels) comparable.missingObservedPricing++;
      if (pricedBase) {
        const savings = cost - outcome.usage.cost;
        baselineCount++;
        baselineCost += cost;
        delta += savings;
        // Run-level comparisons use each run's own rates, independent of merged session attribution.
        if (pricedModels) {
          comparable.eligible++;
          comparable.baseline += cost;
          comparable.actual += outcome.usage.cost;
          comparable.savings += savings;
        }
      }
    }
    const { rejected, unresolved, legacy } = counts;
    const attribution = [...models.values()];
    const subtotal = parent || collected ? (parent?.cost ?? 0) + total.cost : undefined;
    const recordedSubtotal = subtotal !== undefined && Number.isFinite(subtotal) ? subtotal : undefined;
    const actualTotal = parent?.complete && !legacy && !unresolved && !unattributedCount && recordedSubtotal !== undefined ? recordedSubtotal : undefined;
    const estimate = parent && parent.cost + baselineCost;
    // Full estimate requires the same complete scope on both sides, and verified worker rates.
    const estimatedTotal = baseline && collected > 0 && actualTotal !== undefined && baselineCount === collected &&
      attribution.every(({ rates }) => rates) && estimate !== undefined && Number.isFinite(estimate) && Number.isFinite(delta) ? estimate : undefined;
    return [{ key, timestamp, requests: requests.size, rejected, unresolved, legacy, collected,
      total: collected ? total : undefined, unattributed: unattributedCount ? unattributed : undefined,
      attribution, parent, baseModel: baseline?.model, recordedSubtotal, actualTotal, estimatedTotal,
      savings: estimatedTotal === undefined ? undefined : delta, comparable }];
  });
  const eligible = rows.flatMap(({ savings }) => savings === undefined ? [] : [savings]);
  const sum = eligible.reduce((total, savings) => total + savings, 0);
  const overall = eligible.length && Number.isFinite(sum) ? sum : undefined;
  const coverage = { collected: 0, legacy: 0, unresolved: 0, rejected: 0 };
  const comparable = emptyComparableRuns();
  for (const row of rows) {
    coverage.collected += row.collected;
    coverage.legacy += row.legacy;
    coverage.unresolved += row.unresolved;
    coverage.rejected += row.rejected;
    comparable.eligible += row.comparable.eligible;
    comparable.baseline += row.comparable.baseline;
    comparable.actual += row.comparable.actual;
    comparable.savings += row.comparable.savings;
    comparable.missingAttribution += row.comparable.missingAttribution;
    comparable.missingObservedPricing += row.comparable.missingObservedPricing;
    comparable.missingBaselinePricing += row.comparable.missingBaselinePricing;
  }
  return { rows, eligible: eligible.length, overall, average: overall === undefined ? undefined : overall / eligible.length, coverage, comparable };
}
