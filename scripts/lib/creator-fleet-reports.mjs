/**
 * scripts/lib/creator-fleet-reports.mjs
 *
 * Pure Markdown summary formatters for `scripts/creator-fleet.mjs`
 * Stage 0 (dispatch) and Stage 2 (consolidate) GitHub Step Summaries.
 * All `$GITHUB_STEP_SUMMARY` output uses opaque numeric IDs & counts (zero plaintext
 * creator `@handles`, pin titles, or publisher domains).
 */

import { formatOpaqueIdList } from '../../src/lib/ci-redaction.mjs';

function formatNumber(num) {
  const val = Number(num);
  if (!Number.isFinite(val)) return '0';
  return val.toLocaleString();
}

function formatDelta(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num === 0) return '—';
  return num > 0 ? `+${num.toLocaleString()}` : num.toLocaleString();
}

export function buildDispatchStepSummaryMarkdown({ mode, matrixTasks, summaryDetails }) {
  let md = '## 🚀 Stage 0: Creator Intelligence Fleet Dispatcher\n\n';
  md += `> **Fleet Mode**: \`${summaryDetails.mode}\` | **Tasks Dispatched**: **${matrixTasks.length}** (Max Concurrent Runners: **20**) | **Architecture**: \`Distributed Swarm\`\n\n`;

  if (mode === 'creator_sweep') {
    const creatorSummary = formatOpaqueIdList(summaryDetails.accountIds || [], { label: 'Creators' });
    md += `- **Active Creators (Phase 1A)**: **${formatNumber(summaryDetails.accountsCount || 0)}** (\`${creatorSummary}\`)\n`;
    md += `- **Watchlisted Full-Sweep Due (Phase 1B)**: **${formatNumber(summaryDetails.fullSweepDueCreators || 0)}** (Active Watchlisted: **${formatNumber(summaryDetails.activeWatchlistCreators || 0)}**)\n`;
    md += `- **Tracked Creator Pins (Phase 2 Pidgets)**: **${formatNumber(summaryDetails.activeTrackedPinsCount || 0)}**\n\n`;
    md += `### 📋 Assigned Creator Swarm Workers (${summaryDetails.accountsCount} Creators -> ${matrixTasks.length} Worker(s))\n\n`;
    md += '| Runner # | Assigned Shard | Creators Count |\n';
    md += '| :---: | :--- | :---: |\n';
    matrixTasks.forEach((t) => {
      const shardLabel = t.display_label || `Shard ${t.worker_index + 1}/${t.worker_total}`;
      md += `| **Runner ${t.worker_index + 1}/${t.worker_total}** | \`${shardLabel}\` | ${t.accounts_count || 0} |\n`;
    });
  } else {
    md += '### 🎯 Targeted Creator Swarm\n\n';
    md += `- **Target Creator**: \`Creator #${summaryDetails.accountId}\`\n`;
    md += `- **Parallel Runners**: **${matrixTasks.length}** runner(s) allocated\n`;
    md += '- **Execution Protocol**: Worker 0 conducts board/feed ingestion; all workers slice catalog for parallel enrichment & hydration\n\n';
  }
  return md;
}

export function buildConsolidateStepSummaryMarkdown({
  mode,
  fleetStatus,
  activeProfiles,
  topRisingPins,
  totals
}) {
  const creatorSummary = formatOpaqueIdList((activeProfiles || []).map((p) => p.id), { label: 'Creators' });
  let mdReport = '## 🚀 Creator Hub: Swarm Fleet Telemetry Report\n\n';
  mdReport += `> **Execution Mode**: \`${mode.toUpperCase()}\` | **Scope**: \`${creatorSummary}\` | **Tracked Pins**: **${formatNumber(totals.activeTrackedPinsCount || 0)}** | **Status**: ${fleetStatus}\n\n`;
  mdReport += '### 📊 Creator Hub Aggregate Overview\n\n';
  mdReport += '| Metric | Aggregate Value | Official Pinterest Business Mapping |\n';
  mdReport += '| :--- | :---: | :--- |\n';
  mdReport += `| **Total Active Creators** | **${formatNumber(totals.totalActiveCreators)}** | Monitored creator accounts |\n`;
  mdReport += `| **Combined Impressions** | **${formatNumber(totals.totalCombinedImpressions)}** | \`profile_views\` (Profile Impressions) |\n`;
  mdReport += `| **Combined Total Audience** | **${formatNumber(totals.totalCombinedAudience)}** | \`monthly_reach\` (Unique Monthly Audience) |\n`;
  mdReport += `| **Total Catalog Inventory** | **${formatNumber(totals.totalCatalogPins)}** | \`competitor_board_pins\` |\n`;
  mdReport += `| **Active Tracked Creator Pins** | **${formatNumber(totals.activeTrackedPinsCount || 0)}** | \`workspace_creator_tracked_pins\` |\n`;
  mdReport += `| **Total Qualified Winners** | **${formatNumber(totals.totalQualifiedWinners)}** | \`universal_master_pins\` |\n\n`;

  mdReport += '### 📋 Active Creators Performance Matrix (Opaque IDs)\n\n';
  mdReport += '| Creator ID | Impressions (7d Delta) | Total audience (7d Delta) | Followers | Catalog Pins | Qualified Winners | Last Synced |\n';
  mdReport += '| :--- | :---: | :---: | :---: | :---: | :---: | :---: |\n';

  const displayProfiles = activeProfiles.slice(0, 100);
  for (const prof of displayProfiles) {
    const syncTime = prof.last_synced_at
      ? new Date(prof.last_synced_at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
      : 'Pending';
    mdReport += `| **\`Creator #${prof.id}\`** | ${formatNumber(prof.impressions)} (${formatDelta(prof.views_delta_7d)}) | ${formatNumber(prof.total_audience)} (${formatDelta(prof.reach_delta_7d)}) | ${formatNumber(prof.follower_count)} | ${formatNumber(prof.catalog_pins)} | **${formatNumber(prof.qualified_winners)}** | \`${syncTime}\` |\n`;
  }
  if (activeProfiles.length > 100) {
    mdReport += `\n*Showing top 100 of ${formatNumber(activeProfiles.length)} active creators sorted by Total audience. Full catalog tracked in unified PostgreSQL database.*\n`;
  }
  mdReport += '\n';

  if (topRisingPins.length > 0) {
    mdReport += '### 🔥 Top Rising High-Velocity Winning Pins (24h Momentum)\n\n';
    mdReport += '| Pin ID | Total Saves | Repins | 24h Save Velocity |\n';
    mdReport += '| :--- | :---: | :---: | :---: |\n';

    for (const pin of topRisingPins) {
      mdReport += `| \`#${pin.pin_id}\` | **${formatNumber(pin.saves)}** | ${formatNumber(pin.repins)} | **+${pin.velocity}/day** ⚡ |\n`;
    }
    mdReport += '\n';
  }

  mdReport += '---\n\n';
  mdReport += '*✨ Zero Central Hub Snapshots. 100% Deterministic Shard Routing via PostgreSQL hashtext mod-N.*';
  return mdReport;
}
