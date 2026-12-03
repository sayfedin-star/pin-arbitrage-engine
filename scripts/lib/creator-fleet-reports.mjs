/**
 * scripts/lib/creator-fleet-reports.mjs
 *
 * Pure Markdown summary formatters for `scripts/creator-fleet.mjs`
 * Stage 0 (dispatch) and Stage 2 (consolidate) GitHub Step Summaries.
 */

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
  md += `> **Fleet Mode**: \`${summaryDetails.mode}\` | **Tasks Dispatched**: **${matrixTasks.length}** (Max Concurrent Runners: **20**) | **Architecture**: \`20-Worker Swarm\`\n\n`;

  if (mode === 'creator_sweep') {
    md += `- **Active Creators (Phase 1A)**: **${formatNumber(summaryDetails.accountsCount || 0)}**\n`;
    md += `- **Watchlisted Full-Sweep Due (Phase 1B)**: **${formatNumber(summaryDetails.fullSweepDueCreators || 0)}** (Active Watchlisted: **${formatNumber(summaryDetails.activeWatchlistCreators || 0)}**)\n`;
    md += `- **Tracked Creator Pins (Phase 2 Pidgets)**: **${formatNumber(summaryDetails.activeTrackedPinsCount || 0)}**\n\n`;
    md += `### 📋 Assigned Creator Swarm Workers (${summaryDetails.accountsCount} Creators -> 20 Persistent Workers)\n\n`;
    md += '| Runner # | Assigned Slice | Creators Count |\n';
    md += '| :---: | :--- | :---: |\n';
    matrixTasks.forEach((t) => {
      md += `| **Runner ${t.worker_index + 1}/${t.worker_total}** | \`${t.account_name}\` | ${t.accounts_count || 0} |\n`;
    });
  } else {
    md += '### 🎯 Targeted Creator Swarm\n\n';
    md += `- **Target Creator**: \`${summaryDetails.targetAccount}\` (ID: ${summaryDetails.accountId})\n`;
    md += `- **Parallel Runners**: **${matrixTasks.length}** runners allocated\n`;
    md += '- **Execution Protocol**: Worker 0 conducts board/feed ingestion; all 20 runners slice catalog for parallel enrichment & hydration\n\n';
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
  let mdReport = '## 🚀 Creator Hub: 20-Worker Swarm Fleet Telemetry Report\n\n';
  mdReport += `> **Execution Mode**: \`${mode.toUpperCase()}\` | **Active Creators**: **${totals.totalActiveCreators}** | **Tracked Pins**: **${formatNumber(totals.activeTrackedPinsCount || 0)}** | **Status**: ${fleetStatus}\n\n`;
  mdReport += '### 📊 Creator Hub Aggregate Overview\n\n';
  mdReport += '| Metric | Aggregate Value | Official Pinterest Business Mapping |\n';
  mdReport += '| :--- | :---: | :--- |\n';
  mdReport += `| **Total Active Creators** | **${formatNumber(totals.totalActiveCreators)}** | Monitored creator accounts |\n`;
  mdReport += `| **Combined Impressions** | **${formatNumber(totals.totalCombinedImpressions)}** | \`profile_views\` (Profile Impressions) |\n`;
  mdReport += `| **Combined Total Audience** | **${formatNumber(totals.totalCombinedAudience)}** | \`monthly_reach\` (Unique Monthly Audience) |\n`;
  mdReport += `| **Total Catalog Inventory** | **${formatNumber(totals.totalCatalogPins)}** | \`competitor_board_pins\` |\n`;
  mdReport += `| **Active Tracked Creator Pins** | **${formatNumber(totals.activeTrackedPinsCount || 0)}** | \`workspace_creator_tracked_pins\` |\n`;
  mdReport += `| **Total Qualified Winners** | **${formatNumber(totals.totalQualifiedWinners)}** | \`universal_master_pins\` |\n\n`;

  mdReport += '### 📋 Active Creators Performance Matrix\n\n';
  mdReport += '| Creator | Impressions (7d Delta) | Total audience (7d Delta) | Followers | Catalog Pins | Qualified Winners | Last Synced |\n';
  mdReport += '| :--- | :---: | :---: | :---: | :---: | :---: | :---: |\n';

  const displayProfiles = activeProfiles.slice(0, 100);
  for (const prof of displayProfiles) {
    const syncTime = prof.last_synced_at
      ? new Date(prof.last_synced_at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
      : 'Pending';
    mdReport += `| **[@${prof.username}](https://www.pinterest.com/${prof.username}/)** | ${formatNumber(prof.impressions)} (${formatDelta(prof.views_delta_7d)}) | ${formatNumber(prof.total_audience)} (${formatDelta(prof.reach_delta_7d)}) | ${formatNumber(prof.follower_count)} | ${formatNumber(prof.catalog_pins)} | **${formatNumber(prof.qualified_winners)}** | \`${syncTime}\` |\n`;
  }
  if (activeProfiles.length > 100) {
    mdReport += `\n*Showing top 100 of ${formatNumber(activeProfiles.length)} active creators sorted by Total audience. Full catalog tracked in unified PostgreSQL database.*\n`;
  }
  mdReport += '\n';

  if (topRisingPins.length > 0) {
    mdReport += '### 🔥 Top Rising High-Velocity Winning Pins (24h Momentum)\n\n';
    mdReport += '| Pin ID | Creator | Title & Destination | Total Saves | Repins | 24h Save Velocity |\n';
    mdReport += '| :--- | :--- | :--- | :---: | :---: | :---: |\n';

    for (const pin of topRisingPins) {
      const cleanTitle = (pin.title || 'Untitled Pin').replace(/\|/g, '-').slice(0, 50);
      const pinUrl = `https://www.pinterest.com/pin/${pin.pin_id}/`;
      const domainStr = pin.domain ? ` [${pin.domain}]` : '';
      mdReport += `| [\`${pin.pin_id}\`](${pinUrl}) | [@${pin.account_username}](https://www.pinterest.com/${pin.account_username}/) | [${cleanTitle}${domainStr}](${pin.link || pinUrl}) | **${formatNumber(pin.saves)}** | ${formatNumber(pin.repins)} | **+${pin.velocity}/day** ⚡ |\n`;
    }
    mdReport += '\n';
  }

  mdReport += '---\n\n';
  mdReport += '*✨ Zero Central Hub Snapshots. 100% Deterministic Shard Routing via PostgreSQL hashtext mod-20.*';
  return mdReport;
}
