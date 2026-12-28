/**
 * src/lib/fleet-lane-budget.mjs
 *
 * Pure L0 2-Regime 20-runner GitHub Free lane-budget SSOT (0 I/O, 24/7-VPS-native).
 * Resolves deterministic Stage-0 matrix shard caps strictly from `trigger_source` and
 * `cookie-runtime-policy.mjs` Auto Adaptive (`null`) / manual `[1..20]` per-cookie caps:
 *   - Overnight sequential train (`overnight` / `overnight_tail`):
 *       Zone-B = 20, Zone-A = min(20, K * perCookie) (20 if Pure Guest or `K = 0`)
 *   - Daytime interactive user bursts (`interactive` / `manual`):
 *       Zone-B = 12 (16 mega-cluster >= 200 keywords), Zone-A = min(12|16, K * perCookie)
 *   - Daytime 3-prong post-crawl fan-out (`fanout`):
 *       6 shards per prong (6 + 6 + 6 = 18 <= 20)
 */

import {
  AIMD_RPS_POLICY,
  AUTO_ADAPTIVE_SHARDS_PER_COOKIE,
  MANUAL_SHARDS_PER_COOKIE_MIN,
  MANUAL_SHARDS_PER_COOKIE_MAX,
  computeAutoAdaptiveShardsPerCookie,
  normalizeManualShardsPerCookie,
  resolveEffectiveZoneAShardCap
} from './cookie-runtime-policy.mjs';

const REPO_RUNNER_CAP = MANUAL_SHARDS_PER_COOKIE_MAX;
const OVERNIGHT_CAP = MANUAL_SHARDS_PER_COOKIE_MAX;
const MEGA_CLUSTER_KEYWORD_THRESHOLD = 200;
const INTERACTIVE_BASE_CAP = 12;
const INTERACTIVE_MEGA_CLUSTER_CAP = 16;
const FANOUT_PRONG_CAP = 6;

export const CANONICAL_NEWBORN_RUN_TYPES = Object.freeze(['discovery', 'auto_cycle', 'scheduled_rehunt']);
export const VALID_NEWBORN_RUN_TYPES = new Set(CANONICAL_NEWBORN_RUN_TYPES);

const WORKFLOW_ALIASES = Object.freeze({
  daily_pulse: 'daily_pulse',
  keyword_fleet: 'daily_pulse',
  keywords: 'daily_pulse',
  'keyword-intelligence-velocity': 'daily_pulse',
  'keyword-intelligence-velocity.yml': 'daily_pulse',
  creator_sync: 'creator_sync',
  creator_fleet: 'creator_sync',
  creators: 'creator_sync',
  'crawler-pipeline': 'creator_sync',
  'crawler-pipeline.yml': 'creator_sync',
  taxonomy: 'taxonomy',
  taxonomy_harvester: 'taxonomy',
  'taxonomy-harvester': 'taxonomy',
  'taxonomy-harvester.yml': 'taxonomy',
  creator_metrics: 'creator_metrics',
  creator_profile_metrics: 'creator_metrics',
  'creator-profile-metrics': 'creator_metrics',
  'creator-profile-metrics.yml': 'creator_metrics',
  domain_intel: 'domain_intel',
  domain_enrich: 'domain_intel',
  domains: 'domain_intel',
  'domain-intelligence': 'domain_intel',
  'domain-intelligence.yml': 'domain_intel',
  newborn: 'newborn',
  newborn_hunter: 'newborn',
  newborn_fleet: 'newborn',
  scheduled_rehunt: 'newborn',
  'newborn-hunter': 'newborn',
  'newborn-hunter.yml': 'newborn',
  related_pins: 'related_pins',
  related_drain: 'related_pins',
  cluster_intel: 'related_pins',
  cluster_intelligence: 'related_pins',
  'related-pins-crawler': 'related_pins',
  'related-pins-crawler.yml': 'related_pins'
});

const LANE_ALIASES = Object.freeze({
  overnight: 'overnight',
  overnight_tail: 'overnight_tail',
  'overnight-tail': 'overnight_tail',
  schedule: 'overnight',
  cron: 'overnight',
  scheduled_rehunt: 'overnight_tail',
  rehunt: 'overnight_tail',
  related_drain: 'overnight_tail',
  scheduled_related: 'overnight_tail',
  fanout: 'fanout',
  fan_out: 'fanout',
  'fan-out': 'fanout',
  interactive: 'interactive',
  manual: 'interactive',
  self_resume: 'interactive',
  ui: 'interactive',
  api: 'interactive',
  burst: 'interactive'
});

const TAIL_WORKFLOWS = new Set(['newborn', 'related_pins']);
const MEGA_CLUSTER_WORKFLOWS = new Set(['daily_pulse', 'newborn', 'taxonomy', 'generic']);

function normalizeToken(raw) {
  return String(raw ?? '').trim().toLowerCase();
}

function normalizeWorkflow(rawWorkflow) {
  const token = normalizeToken(rawWorkflow);
  return WORKFLOW_ALIASES[token] || 'generic';
}

function resolveOvernightLaneForWorkflow(workflow) {
  return TAIL_WORKFLOWS.has(workflow) ? 'overnight_tail' : 'overnight';
}

function resolveEffectiveLane({
  rawWorkflow = '',
  workflow = 'generic',
  lane = '',
  triggerSource = '',
  runType = '',
  crawlMode = '',
  env = null
}) {
  const explicitRaw = normalizeToken(lane);
  const explicitLane = LANE_ALIASES[explicitRaw] || '';
  if (explicitLane) {
    if (explicitRaw === 'schedule' || explicitRaw === 'cron') {
      return resolveOvernightLaneForWorkflow(workflow);
    }
    return explicitLane;
  }

  const safeEnv = env && typeof env === 'object' ? env : {};
  const triggerToken = normalizeToken(triggerSource || safeEnv.TRIGGER_SOURCE || '');
  const runTypeToken = normalizeToken(runType);
  const crawlModeToken = normalizeToken(crawlMode);
  const eventToken = normalizeToken(safeEnv.GITHUB_EVENT_NAME);

  if (triggerToken === 'overnight') return 'overnight';
  if (triggerToken === 'overnight_tail' || triggerToken === 'overnight-tail') return 'overnight_tail';
  if (triggerToken === 'fanout' || triggerToken === 'fan_out' || triggerToken === 'fan-out') return 'fanout';
  if (
    triggerToken === 'scheduled_rehunt' ||
    triggerToken === 'rehunt' ||
    triggerToken === 'related_drain' ||
    triggerToken === 'scheduled_related'
  ) {
    return 'overnight_tail';
  }
  if (triggerToken === 'cron' || triggerToken === 'schedule') {
    return resolveOvernightLaneForWorkflow(workflow);
  }
  if (
    triggerToken === 'interactive' ||
    triggerToken === 'manual' ||
    triggerToken === 'self_resume' ||
    triggerToken === 'ui' ||
    triggerToken === 'api' ||
    triggerToken === 'burst'
  ) {
    return 'interactive';
  }

  if (runTypeToken === 'scheduled_rehunt' || runTypeToken === 'auto_cycle') return 'overnight_tail';
  if (crawlModeToken === 'related_drain') return 'overnight_tail';
  if (eventToken === 'schedule') return resolveOvernightLaneForWorkflow(workflow);

  const workflowToken = normalizeToken(rawWorkflow);
  if (workflowToken === 'scheduled_rehunt' || workflowToken === 'related_drain') return 'overnight_tail';

  return 'interactive';
}

function resolveZoneACap(baseCap, {
  guestOnly = false,
  healthyCookieCount = null,
  healthyPoolCount = null,
  maxShardsPerCookie = undefined,
  authMaxConcurrentShardsPerCookie = undefined,
  queueDepth = 0,
  minTargetRps = null,
  workspaceSettings = null,
  cookiePoolSummary = null
}) {
  const isGuestOnly = typeof guestOnly === 'boolean' && guestOnly
    ? true
    : Boolean(workspaceSettings?.guest_only_discovery === true || cookiePoolSummary?.guest_only_discovery === true);
  const rawK = healthyCookieCount ?? healthyPoolCount ?? cookiePoolSummary?.healthy_count ?? workspaceSettings?.healthy_count ?? 0;
  const parsedK = Number(rawK);
  const k = Number.isFinite(parsedK) ? Math.max(0, Math.floor(parsedK)) : 0;
  const rawManual = maxShardsPerCookie !== undefined
    ? maxShardsPerCookie
    : (authMaxConcurrentShardsPerCookie !== undefined
        ? authMaxConcurrentShardsPerCookie
        : (workspaceSettings?.auth_max_concurrent_shards_per_cookie !== undefined
            ? workspaceSettings.auth_max_concurrent_shards_per_cookie
            : (cookiePoolSummary?.auth_max_concurrent_shards_per_cookie !== undefined
                ? cookiePoolSummary.auth_max_concurrent_shards_per_cookie
                : AUTO_ADAPTIVE_SHARDS_PER_COOKIE)));
  const manual = normalizeManualShardsPerCookie(rawManual, AUTO_ADAPTIVE_SHARDS_PER_COOKIE);
  const effectiveMinRps = minTargetRps ?? cookiePoolSummary?.min_target_rps ?? AIMD_RPS_POLICY.defaultRps;
  const effectiveShardsPerCookie = manual ?? computeAutoAdaptiveShardsPerCookie({
    healthyCookieCount: k,
    queueDepth,
    minTargetRps: effectiveMinRps
  });
  const zoneAMaxShards = resolveEffectiveZoneAShardCap({
    plannedShards: baseCap,
    guestOnly: isGuestOnly,
    healthyCookieCount: k,
    manualShardsPerCookie: manual,
    queueDepth,
    minTargetRps: effectiveMinRps,
    repoCap: REPO_RUNNER_CAP
  });
  return {
    zoneAMaxShards,
    manualShardsPerCookie: manual,
    effectiveShardsPerCookie
  };
}

/**
 * Resolves the deterministic 2-Regime 20-runner Stage-0 lane budget for a workflow invocation.
 */
export function resolveFleetLaneBudget(options = {}) {
  const {
    workflow = '',
    lane = '',
    triggerSource = '',
    runType = '',
    crawlMode = '',
    zone = 'zone_b',
    phase1bOnly = false,
    keywordCount = 0,
    queueDepth = null,
    minTargetRps = null,
    isMegaCluster = undefined,
    requestedMaxShards = null,
    guestOnly = false,
    healthyCookieCount = null,
    healthyPoolCount = null,
    maxShardsPerCookie = undefined,
    authMaxConcurrentShardsPerCookie = undefined,
    workspaceSettings = null,
    cookiePoolSummary = null,
    env = process.env
  } = (options && typeof options === 'object' ? options : {});

  const canonicalWorkflow = normalizeWorkflow(workflow);
  const resolvedLane = resolveEffectiveLane({
    rawWorkflow: workflow,
    workflow: canonicalWorkflow,
    lane,
    triggerSource,
    runType,
    crawlMode,
    env
  });
  const isOvernightRegime = resolvedLane === 'overnight' || resolvedLane === 'overnight_tail';
  const regime = isOvernightRegime ? 'overnight' : 'daytime';

  const safeKeywordCount = Number.isFinite(Number(keywordCount))
    ? Math.max(0, Math.floor(Number(keywordCount)))
    : 0;
  const effectiveQueueDepth = (queueDepth !== null && queueDepth !== undefined && Number.isFinite(Number(queueDepth)))
    ? Math.max(0, Math.floor(Number(queueDepth)))
    : safeKeywordCount;
  const megaClusterActive = (
    resolvedLane === 'interactive' &&
    isMegaCluster !== false &&
    MEGA_CLUSTER_WORKFLOWS.has(canonicalWorkflow) &&
    safeKeywordCount >= MEGA_CLUSTER_KEYWORD_THRESHOLD
  );

  const isPhase1bOnlySweep = Boolean(phase1bOnly);
  let baseCap = INTERACTIVE_BASE_CAP;
  if (isOvernightRegime) {
    baseCap = OVERNIGHT_CAP;
  } else if (resolvedLane === 'fanout') {
    baseCap = FANOUT_PRONG_CAP;
  } else if (resolvedLane === 'interactive' && isPhase1bOnlySweep) {
    baseCap = REPO_RUNNER_CAP;
  }

  let zoneBMaxShards = (megaClusterActive && !isPhase1bOnlySweep) ? INTERACTIVE_MEGA_CLUSTER_CAP : baseCap;
  zoneBMaxShards = Math.max(MANUAL_SHARDS_PER_COOKIE_MIN, Math.min(REPO_RUNNER_CAP, zoneBMaxShards));

  if (requestedMaxShards !== null && requestedMaxShards !== undefined && requestedMaxShards !== '') {
    const parsedReq = Number(requestedMaxShards);
    if (Number.isFinite(parsedReq) && parsedReq >= MANUAL_SHARDS_PER_COOKIE_MIN) {
      zoneBMaxShards = Math.max(MANUAL_SHARDS_PER_COOKIE_MIN, Math.min(zoneBMaxShards, Math.floor(parsedReq)));
    }
  }

  const {
    zoneAMaxShards,
    manualShardsPerCookie,
    effectiveShardsPerCookie
  } = resolveZoneACap(zoneBMaxShards, {
    guestOnly,
    healthyCookieCount,
    healthyPoolCount,
    maxShardsPerCookie,
    authMaxConcurrentShardsPerCookie,
    queueDepth: effectiveQueueDepth,
    minTargetRps,
    workspaceSettings,
    cookiePoolSummary
  });
  const normalizedZone = normalizeToken(zone) === 'zone_a' ? 'zone_a' : 'zone_b';
  const maxShards = normalizedZone === 'zone_a' ? zoneAMaxShards : zoneBMaxShards;
  const maxConcurrentRunsPerWorkspace = resolvedLane === 'interactive' ? null : 1;

  return Object.freeze({
    workflow: canonicalWorkflow,
    regime,
    lane: resolvedLane,
    zone: normalizedZone,
    maxShards,
    zoneBMaxShards,
    zoneAMaxShards,
    authMaxConcurrentShardsPerCookie: manualShardsPerCookie,
    effectiveShardsPerCookie,
    baseCap,
    repoCap: REPO_RUNNER_CAP,
    phase1bOnly: isPhase1bOnlySweep,
    isMegaCluster: megaClusterActive,
    megaClusterThreshold: MEGA_CLUSTER_KEYWORD_THRESHOLD,
    maxConcurrentRunsPerWorkspace
  });
}
