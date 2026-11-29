import type { ModelCost, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SubagentDelegationThinking } from "pi-subagents/delegation";
import { thinkingLevels } from "./config.ts";
import type { RunReceipt, RunUsage } from "./history.ts";
import { reportedRunUsage, runEntryType } from "./history.ts";

const categories = ["input", "output", "cacheRead", "cacheWrite"] as const;
export type Rates = Record<(typeof categories)[number], number>;
export type CostModel = { model: string; usage: RunUsage; rates?: Rates };
export type CostEvidence = { models: CostModel[] };
export type CostBaseline = { kind: "native-unrouted" | "brief-default"; model: string; rates: Rates };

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

function flatRates(cost: ModelCost | undefined): Rates | undefined {
  if (!cost || cost.tiers?.length || !categories.every((key) => nonnegative(cost[key])) || !categories.some((key) => cost[key] > 0)) return;
  const { input, output, cacheRead, cacheWrite } = cost;
  return { input, output, cacheRead, cacheWrite };
}

const qualifiedModel = (model: unknown): model is string => typeof model === "string" && /^[^/\s]+\/\S+$/.test(model);

export function snapshotWorkerBaseline(ctx: ExtensionContext, kind: CostBaseline["kind"], thinking?: SubagentDelegationThinking): CostBaseline | undefined {
  try {
    const parent = ctx.model;
    if (!parent) return;
    const { provider, id } = parent;
    const model = `${provider}/${id}`;
    if (!provider || !id || !qualifiedModel(model)) return;
    const registry = ctx.modelRegistry;
    const catalog = registry.getAll(); // Pi resolves child selectors against all models, not just authenticated ones.
    const base = model.toLowerCase();
    const providerPrefix = provider.toLowerCase();
    const lowerId = id.toLowerCase();
    // A brief can replace a suffix already present in a literal parent ID.
    if (thinking !== undefined && thinkingLevels.some((level) => id.endsWith(`:${level}`))) return;
    // Native agent settings may supply thinking. Check all supported selector spellings rather than re-resolving them.
    const suffixes = thinking === undefined ? thinkingLevels : [thinking];
    if (catalog.filter((entry) => entry.provider === provider && entry.id === id).length !== 1 || catalog.some((entry) => {
      if (entry.provider === provider && entry.id === id) return false;
      const prefix = entry.provider.trim().toLowerCase();
      const entryId = entry.id.toLowerCase();
      const entryName = entry.name?.toLowerCase();
      // Pi prefers the longest matching provider prefix and also considers a qualified selector as a bare ID.
      if (entry.provider !== provider && (prefix === providerPrefix || (prefix.length > providerPrefix.length && base.startsWith(`${prefix}/`)))) return true;
      if (entryId === base || (entry.provider === provider && entryId === lowerId)) return true;
      // Pi tries exact and fuzzy matches on the whole selector before removing its thinking suffix.
      return suffixes.some((level) => entryId.includes(`${base}:${level}`) || entryName?.includes(`${base}:${level}`) ||
        (entry.provider === provider && (entryId.includes(`${lowerId}:${level}`) || entryName?.includes(`${lowerId}:${level}`))));
    })) return;
    const available = registry.getAvailable().find((entry) => entry.provider === provider && entry.id === id);
    if (!available || available.api === "pi-virtual" || registry.getRegisteredProviderIds().includes(provider)) return;
    const rates = flatRates(available.cost);
    if (rates) return { kind, model, rates };
  } catch {
    return undefined; // Pricing is optional and must not affect dispatch.
  }
}

function verifiedBaseline(baseline: CostBaseline | undefined): CostBaseline | undefined {
  if ((baseline?.kind !== "native-unrouted" && baseline?.kind !== "brief-default") || !qualifiedModel(baseline.model)) return;
  const rates = flatRates(baseline.rates);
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

export function reconcileChildCost(entries: SessionEntry[], terminal: RunUsage & { turns: number }, lookup: (provider: string, model: string) => ModelCost | undefined): CostEvidence | undefined {
  const models = new Map<string, CostModel>();
  const total = emptyUsage();
  let turns = 0;
  for (const entry of entries) {
    const turn = assistantTurn(entry);
    if (turn === "abort") return;
    if (turn === "skip") continue;
    const { provider, model, usage, tokens } = turn;
    const id = `${provider}/${model}`;
    const rates = flatRates(lookup(provider, model));
    // Require the observed catalog components to corroborate the flat rate snapshot.
    const corroborated = rates && !usage.cacheWrite1h && categories.every((key) =>
      close(usage.cost[key], tokens[key] / 1_000_000 * rates[key]));
    const row = models.get(id) ?? { model: id, usage: emptyUsage(), rates };
    if (!corroborated) row.rates = undefined;
    models.set(id, row);
    add(row.usage, tokens);
    add(total, tokens);
    turns++;
  }
  if (!turns || turns !== terminal.turns || !sameUsage(total, terminal)) return;
  return { models: [...models.values()] };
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
    return evidence.models.map(({ model, usage, rates }) => ({ model, usage, rates: flatRates(rates) }));
  }
}

export type CostSession = { key: string; timestamp: string; entries: SessionEntry[] };

type SessionReceipts = { timestamp: string; requests: Map<string, RunReceipt[]> };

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
  for (const { key, timestamp, entries } of sessions) {
    const session = bySession.get(key) ?? { timestamp, requests: new Map<string, RunReceipt[]>() };
    bySession.set(key, session);
    for (const entry of entries) {
      if (entry.type !== "custom" || entry.customType !== runEntryType) continue;
      const run = entry.data as RunReceipt | undefined;
      if (run?.sessionKey !== key || !run.requestId) continue; // Copied fork/clone receipts belong to their original session.
      const fingerprint = JSON.stringify([key, entry.id, run]);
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
  | { kind: "collected"; usage: RunUsage; evidence: CostModel[] | undefined; baseline: CostBaseline | undefined };

function classifyRequest(id: string, receipts: RunReceipt[], owners: Map<string, Set<string>>, runRequests: Map<string, Set<string>>): RequestOutcome {
  const terminal = receipts.find(({ status }) => status !== "submitted");
  if (receipts.length !== 2 || receipts.filter(({ status }) => status === "submitted").length !== 1 || !terminal || owners.get(id)!.size !== 1) {
    return { kind: "unresolved" };
  }
  if (terminal.status === "invalid_request" && !terminal.runId) return { kind: "rejected" };
  const usage = reportedRunUsage(terminal.usage);
  if (!terminal.runId || runRequests.get(terminal.runId)!.size !== 1 || !usage) return { kind: "unresolved" };
  if (terminal.costAccounting?.version !== 1) return { kind: "legacy" };
  const evidence = terminal.status === "completed" ? verifiedModels(terminal.costAccounting.evidence, usage) : undefined;
  return { kind: "collected", usage, evidence, baseline: verifiedBaseline(terminal.costAccounting.baseline) };
}

function mergeAttribution(models: Map<string, CostModel>, evidence: CostModel[]) {
  for (const model of evidence) {
    const row = models.get(model.model) ?? { ...model, usage: emptyUsage() };
    if (!model.rates || !row.rates || !sameRates(model.rates, row.rates)) row.rates = undefined;
    add(row.usage, model.usage);
    models.set(model.model, row);
  }
}

export function summarizeCosts(sessions: CostSession[]) {
  const { bySession, owners, runRequests } = groupReceipts(sessions);
  const rows = [...bySession].flatMap(([key, { timestamp, requests }]) => {
    if (!requests.size) return [];
    const total = emptyUsage();
    const models = new Map<string, CostModel>();
    const unattributed = emptyUsage();
    const counts = { rejected: 0, unresolved: 0, legacy: 0 };
    const comparisons = new Set<CostBaseline["kind"]>();
    const baselineModels = new Set<string>();
    let collected = 0, unattributedCount = 0, baselineCount = 0, baselineCost = 0, delta = 0;
    for (const [id, receipts] of requests) {
      const outcome = classifyRequest(id, receipts, owners, runRequests);
      if (outcome.kind !== "collected") {
        counts[outcome.kind]++;
        continue;
      }
      collected++;
      add(total, outcome.usage);
      if (!outcome.evidence) {
        unattributedCount++;
        add(unattributed, outcome.usage);
        continue;
      }
      mergeAttribution(models, outcome.evidence);
      if (outcome.baseline) {
        const { kind, model, rates } = outcome.baseline;
        const cost = price(outcome.usage, rates);
        comparisons.add(kind);
        baselineModels.add(model);
        baselineCount++;
        baselineCost += cost;
        delta += cost - outcome.usage.cost;
      }
    }
    const { rejected, unresolved, legacy } = counts;
    const attribution = [...models.values()];
    // Require full coverage, corroborated actual pricing and a dispatch-time baseline for every worker.
    const eligible = collected > 0 && !legacy && !unresolved && !unattributedCount && baselineCount === collected &&
      attribution.every(({ rates }) => rates) && Number.isFinite(baselineCost) && Number.isFinite(delta);
    const baseline = eligible ? { cost: baselineCost, comparisons: [...comparisons], models: [...baselineModels] } : undefined;
    const savings = eligible ? delta : undefined;
    return [{ key, timestamp, requests: requests.size, rejected, unresolved, legacy, collected,
      total: collected ? total : undefined, unattributed: unattributedCount ? unattributed : undefined,
      attribution, baseline, savings }];
  });
  const eligible = rows.flatMap(({ savings }) => savings === undefined ? [] : [savings]);
  const overall = eligible.length ? eligible.reduce((sum, savings) => sum + savings, 0) : undefined;
  return { rows, eligible: eligible.length, overall, average: overall === undefined ? undefined : overall / eligible.length };
}
