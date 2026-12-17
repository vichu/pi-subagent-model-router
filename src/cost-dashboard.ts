import { open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { SessionManager, type ExtensionCommandContext, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { pickConfigItem } from "./config-picker.ts";
import { costSession, reconcileChildCost, summarizeCosts, type ComparableRuns, type CostBaseline } from "./cost-accounting.ts";
import { money, tokens } from "./format.ts";
import { type RunUsage, runSessionKey } from "./history.ts";

const scanLimit = 50;
const maxSessionBytes = 8 * 1024 * 1024;

async function readSession(path: string) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    if (size > maxSessionBytes) throw new Error("Session exceeds the dashboard read limit");
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await file.read({ buffer, length: size, position: 0 });
    if (bytesRead !== size) throw new Error("Session changed while reading");
    const [header, ...entries] = buffer.toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
    if (header?.type !== "session" || !header.id?.trim() || !header.timestamp?.trim()) throw new Error("Missing Pi session header");
    if (entries.some((entry) => typeof entry?.type !== "string")) throw new Error("Invalid Pi session entry");
    return { key: JSON.stringify([header.id, header.timestamp]), timestamp: header.timestamp, entries: entries as SessionEntry[], parentSession: header.parentSession as string | undefined };
  } finally {
    await file.close();
  }
}

// Structured delegation does not expose sessionFile. Use only its default fresh single-leaf location.
export function defaultChildSessionFile(parentFile: string | null | undefined, runId: string | undefined) {
  if (!parentFile || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(runId ?? "")) return;
  return join(dirname(parentFile), basename(parentFile, ".jsonl"), runId!, "run-0", "session.jsonl");
}

/** Attributes a completed child's terminal totals by reconciling them against its session file. */
export async function captureChildCost(ctx: ExtensionContext, sessionFile: string | undefined, terminal: { status: string; usage?: RunUsage & { turns: number } }, baseline?: CostBaseline) {
  if (!sessionFile || !terminal.usage || terminal.status !== "completed") return;
  try {
    const { entries, parentSession } = await readSession(sessionFile);
    // pi-subagents also links fresh files to the parent. Copied branches retain the
    // source entry IDs, so check for overlap instead of treating every link as a fork.
    if (parentSession !== undefined) {
      if (parentSession !== ctx.sessionManager.getSessionFile()) return;
      const parentIds = new Set(ctx.sessionManager.getEntries().map(({ id }) => id));
      if (entries.some(({ id }) => !id || parentIds.has(id))) return;
    }
    return reconcileChildCost(entries, terminal.usage, (provider, model) => ctx.modelRegistry.find(provider, model)?.cost, baseline);
  } catch {
    return undefined; // Never turn an accounting failure into a delegation failure.
  }
}

function comparableRunReport(comparable: ComparableRuns, collected: number) {
  const { eligible, baseline, actual, savings, missingAttribution, missingObservedPricing, missingBaselinePricing } = comparable;
  return [
    `Comparable runs: ${eligible} eligible / ${collected} collected · ${collected - eligible} collected excluded`,
    !eligible ? "Comparable-run subtotal: unavailable (no comparable runs)" :
      ![baseline, actual, savings].every(Number.isFinite) ? "Comparable-run subtotal: unavailable (totals out of range)" :
      `Comparable-run subtotal: ${money(Math.abs(savings))} estimated ${savings < 0 ? "extra cost" : "savings"}\n` +
        `Same runs: ${money(baseline)} session base-model estimate / ${money(actual)} Pi-reported cost`,
    ...(eligible < collected ? [
      `Gaps may overlap: ${missingAttribution} no attribution / ${missingObservedPricing} no verified worker rates / ${missingBaselinePricing} no verified base-model pricing`,
    ] : []),
  ].join("\n");
}

const savingsLabel = "Estimated savings vs. base model usage";
const back = { value: "Back", label: "Back" };

export async function showCostDashboard(ctx: ExtensionCommandContext, signal: AbortSignal) {
  const manager = ctx.sessionManager;
  const currentKey = runSessionKey(manager);
  const sessions = currentKey ? [costSession(currentKey, manager.getHeader()!.timestamp, manager.getEntries(),
    manager.getHeader()!.parentSession !== undefined)] : [];
  let skipped = 0;
  let scanned = 0;
  let discovered = 0;
  let discoveryFailed = false;
  try {
    const listed = await SessionManager.listAll(undefined, signal);
    discovered = listed.length;
    const recent = listed.filter(({ path }) => path !== manager.getSessionFile()).slice(0, scanLimit);
    for (const { path } of recent) {
      if (signal.aborted) return;
      try {
        const saved = await readSession(path);
        sessions.push(costSession(saved.key, saved.timestamp, saved.entries, saved.parentSession !== undefined));
        scanned++;
      } catch {
        skipped++;
      }
    }
  } catch {
    discoveryFailed = true;
  }
  if (signal.aborted) return;
  const { rows, eligible, overall, average, coverage, comparable } = summarizeCosts(sessions);
  const title = "Subagent router · Cost dashboard";
  const summary = [
    "Forward-only · recorded parent model costs + routed foreground subagents and briefs · USD",
    "Same recorded worker usage priced at each session’s initial model rates; parent cost stays unchanged.",
    "Savings are estimates, not bills. ChatGPT/Codex subscription costs are catalog-equivalent; service-tier-adjusted turns are not compared.",
    comparableRunReport(comparable, coverage.collected),
    `Outside collected runs: ${coverage.legacy} legacy / ${coverage.unresolved} unresolved / ${coverage.rejected} rejected`,
    `${savingsLabel}: ${overall === undefined ? "unavailable" : money(overall)} across ${eligible}/${rows.length} recorded sessions`,
    `Average per eligible session: ${money(average)}`,
    discoveryFailed ? "Saved-session discovery unavailable · current session only" : `Current + up to ${scanLimit} recent saved sessions (Pi activity order)`,
    `Default store: ${scanned} other files read / ${skipped} skipped / ${discovered} listed`,
  ].join("\n");
  const details = rows.map((row) => {
    const [sessionId]: [string, string] = JSON.parse(row.key);
    const label = `${row.timestamp.slice(0, 16).replace("T", " ")} UTC · ${sessionId.slice(0, 8)}${row.key === currentKey ? " · current" : ""}`;
    const report = [
      `${savingsLabel}: ${row.savings === undefined ? "unavailable" : money(row.savings)}`,
      row.actualTotal !== undefined ? `Actual total: ${money(row.actualTotal)}` :
        `Actual total: unavailable${row.recordedSubtotal === undefined ? "" : ` · partial recorded subtotal: ${money(row.recordedSubtotal)}`}`,
      `Estimated total: ${row.estimatedTotal === undefined ? "unavailable (incomplete coverage or unverified pricing)" : money(row.estimatedTotal)}`,
      `Base model: ${row.baseModel ?? "unavailable"}`,
      `Recorded parent cost: ${row.parent ? `${money(row.parent.cost)}${row.parent.complete ? "" : " (partial)"}` : "unavailable (unverified session history)"}`,
      `Pi-reported cost (collected workers only): ${money(row.total?.cost)}`,
      `Tokens (collected workers): ${row.total ? tokens(row.total) : "unknown"}`,
      comparableRunReport(row.comparable, row.collected),
      `Outside collected runs: ${row.legacy} legacy / ${row.unresolved} unresolved / ${row.rejected} rejected`,
    ].join("\n");
    const models = row.attribution.map(({ model, usage, rates }) => ({
      value: model, label: model, description: money(usage.cost),
      preview: `${money(usage.cost)} Pi-reported cost · ${rates ? `catalog rates verified (${rates.tiers ? "tiered per request" : "flat"})` : "rates unavailable or inconsistent"}\n` +
        tokens(usage),
    }));
    if (row.unattributed) {
      models.push({ value: "unattributed", label: "Unattributed workers", description: money(row.unattributed.cost),
        preview: `${money(row.unattributed.cost)} Pi-reported cost\n${tokens(row.unattributed)}` });
    }
    return { value: row.key, label, description: `${row.requests} requests · ${row.comparable.eligible}/${row.collected} comparable`, preview: report, models };
  });
  if (ctx.mode !== "tui") {
    const reports = details.map(({ label, preview, models }) => [label, preview, ...models.map((model) => `${model.label}: ${model.preview}`)].join("\n"));
    await ctx.ui.select([title, summary, ...reports].join("\n\n"), [back.value]);
    return;
  }
  let current: string | undefined;
  while (!signal.aborted) {
    const selection = await pickConfigItem(ctx, title, [...details, back], { hint: summary, previewLines: 8, current });
    const detail = details.find(({ value }) => value === selection);
    if (!detail) return;
    current = detail.value;
    await pickConfigItem(ctx, detail.label, [...detail.models, back], { hint: detail.preview, previewLines: 6 });
  }
}
