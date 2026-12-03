/**
 * scripts/lib/keyword-fleet-reports.mjs
 *
 * Pure Markdown step-summary builders for `scripts/keyword-fleet.mjs`
 * (Stage 0 Dispatch & Stage 2 Consolidate reports).
 */

export function buildDispatchStepSummary({ mode, matrixTasks, summaryDetails, globalFallbackSerpPins }) {
  let md = '## 🚀 Stage 0: Dynamic Fleet Orchestrator & Dispatcher\n\n';
  md += `> **Fleet Mode**: \`${summaryDetails.mode}\` | **Tasks Dispatched**: **${matrixTasks.length}** (Max Concurrent Runners: **20**) | **Topology**: \`Unified PostgreSQL SSOT\` | **Pre-Warming**: \`JIT 80% Autonomous Shard Pulse\`\n\n`;

  if (mode === 'folder_pin_partition') {
    md += '### 📁 Folder Cluster True Distributed SERP & Pin Partition\n\n';
    md += `- **Folder**: \`${summaryDetails.folderName}\` (ID: ${summaryDetails.folderId})\n`;
    md += `- **Cluster Keywords**: **${summaryDetails.keywordsCount}** keywords distributed across **${matrixTasks.length}** parallel runners\n`;
    md += '- **Execution Architecture**: Two-Phase Distributed Fleet (Phase 1A: 20-Egress Parallel SERP Harvest + Phase 1B: Pin Slice Sharding)\n\n';
  } else if (mode === 'keyword_sweep') {
    md += `### 📋 Assigned Global Swarm Workers Matrix (${summaryDetails.keywordsCount} Keywords -> 20 Persistent Workers)\n\n`;
    md += '| Runner # | Assigned SERP Slice | Keywords Count | SERP Quota |\n';
    md += '| :---: | :--- | :---: | :---: |\n';
    matrixTasks.forEach((t) => {
      md += `| **Runner ${t.worker_index + 1}/${t.worker_total}** | \`${t.keyword}\` | ${t.keywords_count || 0} | ${t.max_pins || `Per-KW (DB ${globalFallbackSerpPins})`} |\n`;
    });
  } else {
    md += '### 🎯 Single-Keyword Distributed Partition\n\n';
    md += `- **Target Keyword**: \`${summaryDetails.keyword}\` (ID: ${summaryDetails.keywordId})\n`;
    md += `- **Parallel Runners**: **${matrixTasks.length}** runners allocated\n`;
    md += '- **Execution Architecture**: Two-Phase Distributed Fleet (Phase 1A: Runner 1 SERP Harvest + Phase 1B: 20-Runner Pin Slice Inspection)\n\n';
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
  let md = '## 🚀 Folder Cluster Fleet Telemetry & Velocity Report\n\n';
  md += `> **Folder Cluster**: \`${folder.name}\` (ID: ${folder.id}) | **Fleet Execution**: \`20-Runner Parallel Matrix\` | **Status**: ${fleetStatus}\n\n`;
  md += '### 📊 Cluster Core Metrics\n\n';
  md += '| Metric | Value | Architectural Context |\n';
  md += '| :--- | :---: | :--- |\n';
  md += `| **Cluster Keywords** | **${clusterKeywords.length}** | All keywords refreshed via Stage 0 SERP search |\n`;
  md += `| **Total Unique Catalog Pins** | **${totalUniquePins.toLocaleString()} Pins** | 100% deep-inspected across 20 parallel runner slices |\n`;
  md += `| **Active SERP Ranking Pins** | **${activePins.toLocaleString()}** | Live rankers in Pinterest search results |\n`;
  md += `| **Displaced Vault Pins** | **${displacedVault.toLocaleString()}** | Historical pins tracked for ongoing background saves |\n`;
  md += `| **Tracked-Only Campaign Pins** | **${trackedOnlyPins.toLocaleString()}** | Campaign-tracked pins without SERP rank positions |\n`;
  md += `| **Total Cluster Saves** | **${totalCatalogSaves.toLocaleString()}** | Aggregate viral saves volume accumulated across cluster |\n`;
  md += `| **Net Daily Save Velocity** | **\`+${avgVelocity} saves/day\`** | Daily momentum baseline across ranking creative assets |\n`;
  md += `| **Dead / 404 Removed Pins** | **${deadPins}** | Identified as 404/deleted from Pinterest |\n\n`;

  md += '### 📋 Cluster Tracked Keywords\n\n';
  md += '| Keyword | Category | Unique Pins | Avg 24h Velocity | Status |\n';
  md += '| :--- | :--- | :---: | :---: | :---: |\n';
  for (const k of clusterKeywords) {
    md += `| **${k.keyword}** | ${k.category || 'General'} | ${k.pin_count || 0} | \`+${k.avg_daily_velocity || 0} saves/day\` | 🟢 Fresh |\n`;
  }
  md += '\n';

  if (topRising.length > 0) {
    md += '### 🔥 Top High-Velocity Rising Pins in Cluster\n\n';
    md += '| Pin Creative | 24h Velocity | Total Saves | Preview |\n';
    md += '| :--- | :---: | :---: | :---: |\n';
    for (const p of topRising) {
      const img = p.image_url ? `<img src="${p.image_url}" width="50" />` : '-';
      md += `| [${p.title || 'Pin #' + p.pin_id}](https://www.pinterest.com/pin/${p.pin_id}/) | \`+${p.daily_save_velocity}/d\` | ${Number(p.save_count).toLocaleString()} | ${img} |\n`;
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
  md += `> **Target Keyword**: \`${kw.keyword}\` | **Fleet Execution**: \`20-Runner Parallel Matrix\` | **Status**: ${fleetStatus}\n\n`;
  md += '### 📊 Core Telemetry Metrics\n\n';
  md += '| Metric | Value | Architectural Context |\n';
  md += '| :--- | :---: | :--- |\n';
  md += `| **Active SERP Ranking Pins** | **${activeCount}** | Currently ranking on page 1 of Pinterest organic search |\n`;
  md += `| **Displaced Vault Pins** | **${displacedVault}** | Historical rankers tracked for ongoing background saves |\n`;
  md += `| **Total Monitored Catalog** | **${totalCatalog} Pins** | 100% deep-inspected across 20 parallel runner slices |\n`;
  md += `| **Net 24h Save Velocity** | **\`+${avgVelocity} saves/day\`** | Daily momentum baseline across ranking creative assets |\n`;
  md += `| **Total Catalog Saves** | **${totalCatalogSaves.toLocaleString()}** | Aggregate viral saves volume accumulated across catalog |\n`;
  md += `| **Dead / 404 Removed Pins** | **${deadPins}** | Removed from Pinterest (historical trajectories preserved) |\n\n`;

  md += '### 🧬 Visual Annotations Crossover & Core Anchors\n\n';
  if (coreAnchors.length > 0) {
    md += '| Core Visual Anchor | Shared Pins | Overlap Frequency | Algorithmic Role |\n';
    md += '| :--- | :---: | :---: | :--- |\n';
    coreAnchors.slice(0, 8).forEach((a) => {
      md += `| **\`#${a.tag}\`** | **${a.count} pins** | \`${a.overlapPct}%\` | 🔗 High-Density Core Anchor |\n`;
    });
    md += '\n';
  } else {
    md += '*No high-density visual anchor exceeded the 3-pin crossover threshold yet.*\n\n';
  }

  if (topRising.length > 0) {
    md += '### 🔥 Top High-Velocity Rising Pins\n\n';
    md += '| Pin Creative | 24h Velocity | Total Saves | Preview |\n';
    md += '| :--- | :---: | :---: | :---: |\n';
    for (const p of topRising) {
      const img = p.image_url ? `<img src="${p.image_url}" width="50" />` : '-';
      md += `| [${p.title || 'Pin #' + p.pin_id}](https://www.pinterest.com/pin/${p.pin_id}/) | \`+${p.daily_save_velocity}/d\` | ${Number(p.save_count).toLocaleString()} | ${img} |\n`;
    }
    md += '\n';
  }
  return md;
}

export function buildGlobalBroadcastConsolidateReport({ keywords, fleetStatus }) {
  let md = '## 🚀 Multi-Keyword Distributed Fleet Radar Report\n\n';
  md += `> **Fleet Mode**: \`20-Runner Parallel Matrix\` | **Keywords Processed**: **${keywords.length}** | **Status**: ${fleetStatus}\n\n`;
  md += '### 📊 Tracked Keywords Performance Matrix\n\n';
  md += '| Keyword | Category | SERP Target | Inspected Pins (Catalog + Vault) | Avg 24h Velocity | Last Updated | Status |\n';
  md += '| :--- | :--- | :---: | :---: | :---: | :---: | :---: |\n';
  for (const k of keywords) {
    const timeStr = k.last_crawled_at ? new Date(k.last_crawled_at).toISOString().slice(11, 16) + ' UTC' : 'Pending';
    const inspectedStr = Number(k.total_inspected_pins) > 0 ? `**${Number(k.total_inspected_pins).toLocaleString()} Pins**` : '0';
    md += `| **${k.keyword}** | ${k.category || 'General'} | ${k.target_pin_count || 20} | ${inspectedStr} | \`+${k.avg_daily_velocity || 0} saves/day\` | ${timeStr} | 🟢 Fresh |\n`;
  }
  md += '\n';
  return md;
}
