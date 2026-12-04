/**
 * scripts/lib/keyword-fleet-reports.mjs
 *
 * Pure Markdown step-summary builders for `scripts/keyword-fleet.mjs`
 * (Stage 0 Dispatch & Stage 2 Consolidate reports).
 * All `$GITHUB_STEP_SUMMARY` tables use opaque numeric IDs & counts (zero plaintext
 * keywords, campaign names, niche visual tags, or publisher domains).
 */

import { formatOpaqueIdList } from './ci-redaction.mjs';

export function buildDispatchStepSummary({ mode, matrixTasks, summaryDetails, globalFallbackSerpPins }) {
  let md = '## 🚀 Stage 0: Dynamic Fleet Orchestrator & Dispatcher\n\n';
  md += `> **Fleet Mode**: \`${summaryDetails.mode}\` | **Tasks Dispatched**: **${matrixTasks.length}** (Max Concurrent Runners: **20**) | **Topology**: \`Unified PostgreSQL SSOT\`\n\n`;

  if (mode === 'folder_pin_partition') {
    const kwSummary = formatOpaqueIdList(summaryDetails.keywordIds || [], { label: 'Keywords' });
    md += '### 📁 Folder Cluster True Distributed SERP & Pin Partition\n\n';
    md += `- **Folder**: \`Folder #${summaryDetails.folderId}\`\n`;
    md += `- **Cluster Scope**: **${kwSummary}** distributed across **${matrixTasks.length}** parallel runner(s)\n`;
    md += '- **Execution Architecture**: Two-Phase Distributed Fleet (Phase 1A: Parallel SERP Harvest + Phase 1B: Pin Slice Sharding)\n\n';
  } else if (mode === 'keyword_sweep') {
    const kwSummary = formatOpaqueIdList(summaryDetails.keywordIds || [], { label: 'Keywords' });
    md += `### 📋 Assigned Global Swarm Workers Matrix (${kwSummary} -> ${matrixTasks.length} Worker(s))\n\n`;
    md += '| Runner # | Assigned Shard | Keywords Count | SERP Quota |\n';
    md += '| :---: | :--- | :---: | :---: |\n';
    matrixTasks.forEach((t) => {
      const shardLabel = t.display_label || `Shard ${t.worker_index + 1}/${t.worker_total}`;
      md += `| **Runner ${t.worker_index + 1}/${t.worker_total}** | \`${shardLabel}\` | ${t.keywords_count || 0} | ${t.max_pins || `Per-KW (DB ${globalFallbackSerpPins})`} |\n`;
    });
  } else {
    md += '### 🎯 Single-Keyword Distributed Partition\n\n';
    md += `- **Target Keyword**: \`Keyword #${summaryDetails.keywordId}\`\n`;
    md += `- **Parallel Runners**: **${matrixTasks.length}** runner(s) allocated\n`;
    md += '- **Execution Architecture**: Two-Phase Distributed Fleet (Phase 1A: Lead Runner SERP Harvest + Phase 1B: Pin Slice Inspection)\n\n';
  }
  return md;
}

export function formatFleetStatusBadge(env = {}) {
  const stage1Result = String(env.STAGE1_RESULT || 'success').toLowerCase().trim();
  return (stage1Result !== 'success' && stage1Result !== '')
    ? `🟡 **Partial Run (Stage 1 status: ${stage1Result})**`
    : '🟢 **Completed Successfully**';
}

export function buildFolderConsolidateReport({
  folder,
  fleetStatus,
  clusterKeywords,
  totalUniquePins,
  activePins,
  displacedVault,
  trackedOnlyPins,
  totalCatalogSaves,
  avgVelocity,
  deadPins,
  topRising
}) {
  const kwSummary = formatOpaqueIdList((clusterKeywords || []).map((k) => k.id), { label: 'Keywords' });
  let md = '## 🚀 Folder Cluster Fleet Telemetry & Velocity Report\n\n';
  md += `> **Folder Cluster**: \`Folder #${folder.id}\` | **Scope**: \`${kwSummary}\` | **Status**: ${fleetStatus}\n\n`;
  md += '### 📊 Cluster Core Metrics\n\n';
  md += '| Metric | Value | Architectural Context |\n';
  md += '| :--- | :---: | :--- |\n';
  md += `| **Cluster Keywords** | **${clusterKeywords.length}** | Refreshed via Stage 0 & Phase 1A SERP harvest |\n`;
  md += `| **Total Unique Catalog Pins** | **${totalUniquePins.toLocaleString()} Pins** | Deep-inspected across parallel runner slices |\n`;
  md += `| **Active SERP Ranking Pins** | **${activePins.toLocaleString()}** | Live rankers in Pinterest search results |\n`;
  md += `| **Displaced Vault Pins** | **${displacedVault.toLocaleString()}** | Historical pins tracked for ongoing background saves |\n`;
  md += `| **Tracked-Only Campaign Pins** | **${trackedOnlyPins.toLocaleString()}** | Campaign-tracked pins without SERP rank positions |\n`;
  md += `| **Total Cluster Saves** | **${totalCatalogSaves.toLocaleString()}** | Aggregate viral saves volume accumulated across cluster |\n`;
  md += `| **Net Daily Save Velocity** | **\`+${avgVelocity} saves/day\`** | Daily momentum baseline across ranking creative assets |\n`;
  md += `| **Dead / 404 Removed Pins** | **${deadPins}** | Identified as 404/deleted from Pinterest |\n\n`;

  md += '### 📋 Cluster Tracked Keywords (Opaque IDs)\n\n';
  md += '| Keyword ID | Unique Pins | Avg 24h Velocity | Status |\n';
  md += '| :--- | :---: | :---: | :---: |\n';
  for (const k of clusterKeywords) {
    md += `| **\`Keyword #${k.id}\`** | ${k.pin_count || 0} | \`+${k.avg_daily_velocity || 0} saves/day\` | 🟢 Fresh |\n`;
  }
  md += '\n';

  if (topRising.length > 0) {
    md += '### 🔥 Top High-Velocity Rising Pins in Cluster\n\n';
    md += '| Pin ID | 24h Velocity | Total Saves |\n';
    md += '| :--- | :---: | :---: |\n';
    for (const p of topRising) {
      md += `| \`#${p.pin_id}\` | \`+${p.daily_save_velocity}/d\` | ${Number(p.save_count).toLocaleString()} |\n`;
    }
    md += '\n';
  }
  return md;
}

export function buildSingleKeywordConsolidateReport({
  kw,
  fleetStatus,
  activeCount,
  displacedVault,
  totalCatalog,
  avgVelocity,
  totalCatalogSaves,
  deadPins,
  coreAnchors,
  topRising
}) {
  let md = '## 🚀 Keyword Fleet Telemetry & Velocity Report\n\n';
  md += `> **Target Keyword**: \`Keyword #${kw.id}\` | **Status**: ${fleetStatus}\n\n`;
  md += '### 📊 Core Telemetry Metrics\n\n';
  md += '| Metric | Value | Architectural Context |\n';
  md += '| :--- | :---: | :--- |\n';
  md += `| **Active SERP Ranking Pins** | **${activeCount}** | Currently ranking on page 1 of Pinterest organic search |\n`;
  md += `| **Displaced Vault Pins** | **${displacedVault}** | Historical rankers tracked for ongoing background saves |\n`;
  md += `| **Total Monitored Catalog** | **${totalCatalog} Pins** | Deep-inspected across parallel runner slices |\n`;
  md += `| **Net 24h Save Velocity** | **\`+${avgVelocity} saves/day\`** | Daily momentum baseline across ranking creative assets |\n`;
  md += `| **Total Catalog Saves** | **${totalCatalogSaves.toLocaleString()}** | Aggregate viral saves volume accumulated across catalog |\n`;
  md += `| **Dead / 404 Removed Pins** | **${deadPins}** | Removed from Pinterest (historical trajectories preserved) |\n`;
  md += `| **Visual Crossover Anchors** | **${Array.isArray(coreAnchors) ? coreAnchors.length : 0}** | Anchors exceeding 3-pin overlap threshold (terms redacted in CI) |\n\n`;

  if (topRising.length > 0) {
    md += '### 🔥 Top High-Velocity Rising Pins\n\n';
    md += '| Pin ID | 24h Velocity | Total Saves |\n';
    md += '| :--- | :---: | :---: |\n';
    for (const p of topRising) {
      md += `| \`#${p.pin_id}\` | \`+${p.daily_save_velocity}/d\` | ${Number(p.save_count).toLocaleString()} |\n`;
    }
    md += '\n';
  }
  return md;
}

export function buildGlobalBroadcastConsolidateReport({ keywords, fleetStatus }) {
  const kwSummary = formatOpaqueIdList((keywords || []).map((k) => k.id), { label: 'Keywords' });
  let md = '## 🚀 Multi-Keyword Distributed Fleet Radar Report\n\n';
  md += `> **Scope**: \`${kwSummary}\` | **Keywords Processed**: **${keywords.length}** | **Status**: ${fleetStatus}\n\n`;
  md += '### 📊 Tracked Keywords Performance Matrix (Opaque IDs)\n\n';
  md += '| Keyword ID | SERP Target | Inspected Pins (Catalog + Vault) | Avg 24h Velocity | Last Updated | Status |\n';
  md += '| :--- | :---: | :---: | :---: | :---: | :---: |\n';
  for (const k of keywords) {
    const timeStr = k.last_crawled_at ? new Date(k.last_crawled_at).toISOString().slice(11, 16) + ' UTC' : 'Pending';
    const inspectedStr = Number(k.total_inspected_pins) > 0 ? `**${Number(k.total_inspected_pins).toLocaleString()} Pins**` : '0';
    md += `| **\`Keyword #${k.id}\`** | ${k.target_pin_count || 20} | ${inspectedStr} | \`+${k.avg_daily_velocity || 0} saves/day\` | ${timeStr} | 🟢 Fresh |\n`;
  }
  md += '\n';
  return md;
}
