/**
 * scripts/lib/creator-fleet-reports.mjs
 *
 * Pure Markdown summary formatters for `scripts/creator-fleet.mjs`
 * Stage 0 (dispatch) and Stage 2 (consolidate) GitHub Step Summaries.
 * All `$GITHUB_STEP_SUMMARY` output uses opaque numeric IDs & counts (zero plaintext
 * creator `@handles`, pin titles, or publisher domains).
 */

import { formatOpaqueIdList } from '../../src/lib/ci-redaction.mjs';
import { formatLocaleNumber, formatSignedDelta, formatUtcTimestamp } from './fleet-matrix.mjs';
import { renderMarkdownTable } from './fleet-runner.mjs';

export function buildDispatchStepSummaryMarkdown({ mode, matrixTasks, summaryDetails }) {
  let md = '## 🚀 Stage 0: Creator Intelligence Fleet Dispatcher\n\n';
  md += `> **Fleet Mode**: \`${summaryDetails.mode}\` | **Tasks Dispatched**: **${matrixTasks.length}** (Max Concurrent Runners: **20**) | **Architecture**: \`Distributed Swarm\`\n\n`;

  if (mode === 'creator_sweep') {
    const creatorSummary = formatOpaqueIdList(summaryDetails.accountIds || [], { label: 'Creators' });
    md += `- **Active Creators (Phase 1A)**: **${formatLocaleNumber(summaryDetails.accountsCount || 0)}** (\`${creatorSummary}\`)\n`;
    md += `- **Watchlisted Full-Sweep Due (Phase 1B)**: **${formatLocaleNumber(summaryDetails.fullSweepDueCreators || 0)}** (Active Watchlisted: **${formatLocaleNumber(summaryDetails.activeWatchlistCreators || 0)}**)\n`;
    md += `- **Tracked Creator Pins (Phase 2 Pidgets)**: **${formatLocaleNumber(summaryDetails.activeTrackedPinsCount || 0)}**\n\n`;
    md += `### 📋 Assigned Creator Swarm Workers (${summaryDetails.accountsCount} Creators -> ${matrixTasks.length} Worker(s))\n\n`;
    md += renderMarkdownTable(
      ['Runner #', 'Assigned Shard', 'Creators Count'],
      matrixTasks.map((t) => [
        `**Runner ${t.worker_index + 1}/${t.worker_total}**`,
        `\`${t.display_label || `Shard ${t.worker_index + 1}/${t.worker_total}`}\``,
        t.accounts_count || 0
      ]),
      ['center', 'left', 'center']
    );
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
  let md = '## 🚀 Creator Hub: Swarm Fleet Telemetry Report\n\n';
  md += `> **Execution Mode**: \`${mode.toUpperCase()}\` | **Scope**: \`${creatorSummary}\` | **Tracked Pins**: **${formatLocaleNumber(totals.activeTrackedPinsCount || 0)}** | **Status**: ${fleetStatus}\n\n`;
  md += '### 📊 Creator Hub Aggregate Overview\n\n';
  md += renderMarkdownTable(
    ['Metric', 'Aggregate Value', 'Official Pinterest Business Mapping'],
    [
      ['**Total Active Creators**', `**${formatLocaleNumber(totals.totalActiveCreators)}**`, 'Monitored creator accounts'],
      ['**Combined Impressions**', `**${formatLocaleNumber(totals.totalCombinedImpressions)}**`, '`profile_views` (Profile Impressions)'],
      ['**Combined Total Audience**', `**${formatLocaleNumber(totals.totalCombinedAudience)}**`, '`monthly_reach` (Unique Monthly Audience)'],
      ['**Total Catalog Inventory**', `**${formatLocaleNumber(totals.totalCatalogPins)}**`, '`competitor_board_pins`'],
      ['**Active Tracked Creator Pins**', `**${formatLocaleNumber(totals.activeTrackedPinsCount || 0)}**`, '`workspace_creator_tracked_pins`'],
      ['**Total Qualified Winners**', `**${formatLocaleNumber(totals.totalQualifiedWinners)}**`, '`universal_master_pins`']
    ],
    ['left', 'center', 'left']
  ) + '\n';

  md += '### 📋 Active Creators Performance Matrix (Opaque IDs)\n\n';
  md += renderMarkdownTable(
    ['Creator ID', 'Impressions (7d Delta)', 'Total audience (7d Delta)', 'Followers', 'Catalog Pins', 'Qualified Winners', 'Last Synced'],
    activeProfiles.slice(0, 100).map((prof) => [
      `**\`Creator #${prof.id}\`**`,
      `${formatLocaleNumber(prof.impressions)} (${formatSignedDelta(prof.views_delta_7d)})`,
      `${formatLocaleNumber(prof.total_audience)} (${formatSignedDelta(prof.reach_delta_7d)})`,
      formatLocaleNumber(prof.follower_count),
      formatLocaleNumber(prof.catalog_pins),
      `**${formatLocaleNumber(prof.qualified_winners)}**`,
      `\`${formatUtcTimestamp(prof.last_synced_at)}\``
    ]),
    ['left', 'center', 'center', 'center', 'center', 'center', 'center']
  );
  if (activeProfiles.length > 100) {
    md += `\n*Showing top 100 of ${formatLocaleNumber(activeProfiles.length)} active creators sorted by Total audience. Full catalog tracked in unified PostgreSQL database.*\n`;
  }
  md += '\n';

  if (topRisingPins.length > 0) {
    md += '### 🔥 Top Rising High-Velocity Winning Pins (24h Momentum)\n\n';
    md += renderMarkdownTable(
      ['Pin ID', 'Total Saves', 'Repins', '24h Save Velocity'],
      topRisingPins.map((pin) => [
        `\`#${pin.pin_id}\``,
        `**${formatLocaleNumber(pin.saves)}**`,
        formatLocaleNumber(pin.repins),
        `**+${pin.velocity}/day** ⚡`
      ]),
      ['left', 'center', 'center', 'center']
    ) + '\n';
  }

  md += '---\n\n';
  md += '*✨ Zero Central Hub Snapshots. 100% Deterministic Shard Routing via PostgreSQL hashtext mod-N.*';
  return md;
}
