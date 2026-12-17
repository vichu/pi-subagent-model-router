# Cost dashboard

Open `/subagent-router` → **Cost dashboard** for **Estimated savings vs. base model usage**, the average across eligible sessions, and per-session spend and tokens. In the TUI, select a session to see the worker breakdown by observed `provider/model` and any unattributed usage; press Escape to return to the dashboard.

For per-run receipts on the current session, see [Session history](routing-decisions.md#see-which-models-ran).

## Base model and estimated savings

The base model is the parent session’s **initial model**. Its supported catalog rates are saved at the start of a new session, before any model switches, and reused on resume and reload. The **actual total** adds Pi-recorded parent model costs to recorded routed-worker costs. The **estimated total** keeps the same parent cost and prices each routed worker’s own input, output, cache-read and cache-write tokens at the base model’s rates. Savings are estimated total minus actual total; zero and negative values are valid. This compares the **same recorded delegated usage** at different rates, not what would have happened without delegation. It does not predict different token counts, context limits, launch eligibility or thinking behavior.

For tiered pricing, each assistant turn uses the highest threshold strictly exceeded by its input plus cache-read and cache-write tokens. The selected tier prices the whole turn. The tiered estimate is saved at completion while the turn usage is available. Pi’s recorded costs are provider-reported where supported and otherwise catalog estimates. ChatGPT/Codex subscription figures are catalog-equivalent estimates, not bills.

## Where costs come from

Parent costs come from Pi’s recorded assistant usage, standalone usage records (such as cache warming), and compaction and branch-summary usage. Worker usage comes from the public `pi-subagents` completion response for briefs or the native `subagent` tool result for routed foreground runs. The dashboard does not add usage embedded in tool results to the parent cost: subagent tool results can repeat worker costs, and other tool usage has no verified ownership. Missing parent usage or missing or unreconciled worker receipts can make the actual total partial; the dashboard labels any known subtotal separately from unavailable totals. Sessions without a verified original start, including copied/forked histories and sessions that predate the start record, have no combined total. Older worker receipts are not backfilled or repriced. Pre-launch rejections do not count as usage.

For a completed worker with valid usage, the router reads the child session once at completion. It reconciles assistant turns to the reported totals for attribution and checks each turn’s observed cost components against the applicable catalog rates. Unverified adjustments (including Codex flex or priority pricing), image pricing or 1-hour cache writes do not qualify for savings. For briefs, the response does not expose the child file path, so only the inferred default location is checked; a custom child directory (`defaultSessionDir`) or a parent without a session file prevents attribution. For native runs, the router only checks the child path in the native tool result. Child files that also include inherited parent turns cannot be attributed. The dashboard does not reopen child files or reprice historical usage.

## Comparable runs and unavailable estimates

The **comparable-run subtotal** includes individually reconciled and priced runs even when the combined estimate is unavailable. It compares the estimated base-model cost and Pi-reported cost for exactly those workers, without parent costs. The full estimate requires complete recorded parent and worker coverage, at least one completed worker, consistent verified observed rates, and a matching session base snapshot for every worker. Missing usage, ambiguous receipts, unsuccessful runs and unsupported rates can prevent an estimate. Unavailable is not zero.

## Coverage and privacy

The dashboard scans the current session and up to 50 other sessions from Pi’s default saved-session store, in recent-activity order across workspaces and all recorded branches. Files over 8 MiB or unreadable files are skipped. It does not cover unrouted native runs, routed background or detached runs, classifier calls, or nested workers. Accounting stays in local Pi session entries and records IDs, model names, counters, rate schedules and tiered estimates, not prompt or result text.
