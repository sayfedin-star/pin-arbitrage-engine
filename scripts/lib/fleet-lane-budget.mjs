/**
 * scripts/lib/fleet-lane-budget.mjs
 *
 * Pure leaf centralized 20-runner GitHub Free lane-budget planner (0 imports, 0 I/O).
 * Enforces deterministic Stage-0 matrix shard caps while workflow YAMLs retain
 * `max-parallel: 20` for `workflow-hygiene-check.mjs` compatibility:
 *   - Repo-wide cap: 20 runners
 *   - Overnight solo crons (`schedule`): 16 for `daily_pulse` & `creator_sync`;
 *     12 for `taxonomy`, `creator_metrics`, and `domain_intel`
 *   - Background drains (`scheduled_rehunt`, `related_drain`): 8 shards
 *     (strictly 1 concurrent run at a time per workspace)
 *   - Interactive user bursts (`interactive`): 12 shards (16 for explicit
 *     mega-clusters with >= 200 keywords)
 *   - Targeted 3-prong fan-out enrichers (`fanout`): 6 shards per prong
 *     (6 + 6 + 6 = 18 <= 20)
 */

const REPO_RUNNER_CAP = 20;
const MEGA_CLUSTER_KEYWORD_THRESHOLD = 200;
const INTERACTIVE_BASE_CAP = 12;
const INTERACTIVE_MEGA_CLUSTER_CAP = 16;
const BACKGROUND_DRAIN_CAP = 8;
const FANOUT_PRONG_CAP = 6;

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

const SCHEDULE_CAPS_BY_WORKFLOW = Object.freeze({
  daily_pulse: 16,
  creator_sync: 16,
  taxonomy: 12,
  creator_metrics: 12,
  domain_intel: 12,
  newborn: BACKGROUND_DRAIN_CAP,
  related_pins: BACKGROUND_DRAIN_CAP,
  generic: 12
});

const LANE_ALIASES = Object.freeze({
  schedule: 'schedule',
  cron: 'schedule',
  overnight: 'schedule',
  scheduled_rehunt: 'scheduled_rehunt',
  rehunt: 'scheduled_rehunt',
  related_drain: 'related_drain',
  scheduled_related: 'related_drain',
  fanout: 'fanout',
  fan_out: 'fanout',
  'fan-out': 'fanout',
  interactive: 'interactive',
  manual: 'interactive',
  ui: 'interactive',
  api: 'interactive',
  burst: 'interactive'
});

const MEGA_CLUSTER_WORKFLOWS = new Set(['daily_pulse', 'newborn', 'taxonomy', 'generic']);

function normalizeToken(raw) {
  return String(raw ?? '').trim().toLowerCase();
}

function normalizeWorkflow(rawWorkflow) {
  const token = normalizeToken(rawWorkflow);
  return WORKFLOW_ALIASES[token] || 'generic';
}

function resolveScheduleLaneForWorkflow(workflow) {
  if (workflow === 'newborn') return 'scheduled_rehunt';
  if (workflow === 'related_pins') return 'related_drain';
  return 'schedule';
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
  const explicitLane = LANE_ALIASES[normalizeToken(lane)] || '';
  if (explicitLane) {
    return explicitLane === 'schedule' ? resolveScheduleLaneForWorkflow(workflow) : explicitLane;
  }

  const safeEnv = env && typeof env === 'object' ? env : {};
  const triggerToken = normalizeToken(triggerSource || safeEnv.TRIGGER_SOURCE || '');
  const runTypeToken = normalizeToken(runType);
  const crawlModeToken = normalizeToken(crawlMode);
  const eventToken = normalizeToken(safeEnv.GITHUB_EVENT_NAME);

  if (triggerToken === 'fanout' || triggerToken === 'fan_out' || triggerToken === 'fan-out') {
    return 'fanout';
  }
  if (triggerToken === 'scheduled_rehunt' || triggerToken === 'rehunt') {
    return 'scheduled_rehunt';
  }
  if (triggerToken === 'related_drain' || triggerToken === 'scheduled_related') {
    return 'related_drain';
  }
  if (triggerToken === 'cron' || triggerToken === 'schedule') {
    return resolveScheduleLaneForWorkflow(workflow);
  }

  if (runTypeToken === 'scheduled_rehunt' || runTypeToken === 'auto_cycle') {
    return 'scheduled_rehunt';
  }
  if (crawlModeToken === 'related_drain') {
    return 'related_drain';
  }

  if (eventToken === 'schedule') {
    return resolveScheduleLaneForWorkflow(workflow);
  }

  if (triggerToken === 'interactive' || triggerToken === 'manual' || triggerToken === 'ui' || triggerToken === 'api') {
    return 'interactive';
  }
  if (crawlModeToken === 'watchlist_pins') {
    return 'related_drain';
  }

  const workflowToken = normalizeToken(rawWorkflow);
  if (workflowToken === 'scheduled_rehunt') return 'scheduled_rehunt';
  if (workflowToken === 'related_drain') return 'related_drain';

  return 'interactive';
}

/**
 * Resolves the deterministic GitHub Free 20-runner Stage-0 lane budget for a workflow invocation.
 *
 * @param {object} [options={}]
 * @param {string} [options.workflow=''] Canonical workflow key (`daily_pulse`, `creator_sync`,
 *   `taxonomy`, `creator_metrics`, `domain_intel`, `newborn`, `related_pins`) or workflow alias.
 * @param {string} [options.lane=''] Explicit lane override (`schedule`, `scheduled_rehunt`,
 *   `related_drain`, `fanout`, `interactive`).
 * @param {string} [options.triggerSource=''] Trigger source token (`cron`, `fanout`, `manual`,
 *   `scheduled_rehunt`, `related_drain`); falls back to `env.TRIGGER_SOURCE`.
 * @param {string} [options.runType=''] Newborn run type (`discovery`, `scheduled_rehunt`, `auto_cycle`).
 * @param {string} [options.crawlMode=''] Related-pins crawl mode (`seed_deep`, `watchlist_pins`, `related_drain`).
 * @param {number} [options.keywordCount=0] Explicit keyword count for interactive mega-cluster (`>= 200`) sizing.
 * @param {boolean|undefined} [options.isMegaCluster=undefined] Set `false` to opt out of mega-cluster bump on
 *   non-cluster manual sweeps; when `!== false`, interactive keyword bursts with `keywordCount >= 200` receive 16 shards.
 * @param {number|null} [options.requestedMaxShards=null] Optional tighter caller ceiling (clamped `<= laneCap`).
 * @param {Record<string, string|undefined>} [options.env=process.env] Environment map (`GITHUB_EVENT_NAME`, `TRIGGER_SOURCE`).
 * @returns {{
 *   workflow: string,
 *   lane: 'schedule'|'scheduled_rehunt'|'related_drain'|'fanout'|'interactive',
 *   maxShards: number,
 *   baseCap: number,
 *   repoCap: number,
 *   isMegaCluster: boolean,
 *   megaClusterThreshold: number,
 *   maxConcurrentRunsPerWorkspace: number|null
 * }}
 */
export function resolveFleetLaneBudget(options = {}) {
  const {
    workflow = '',
    lane = '',
    triggerSource = '',
    runType = '',
    crawlMode = '',
    keywordCount = 0,
    isMegaCluster = undefined,
    requestedMaxShards = null,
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

  const safeKeywordCount = Number.isFinite(Number(keywordCount))
    ? Math.max(0, Math.floor(Number(keywordCount)))
    : 0;
  const megaClusterActive = (
    resolvedLane === 'interactive' &&
    isMegaCluster !== false &&
    MEGA_CLUSTER_WORKFLOWS.has(canonicalWorkflow) &&
    safeKeywordCount >= MEGA_CLUSTER_KEYWORD_THRESHOLD
  );

  let baseCap = INTERACTIVE_BASE_CAP;
  if (resolvedLane === 'schedule') {
    baseCap = SCHEDULE_CAPS_BY_WORKFLOW[canonicalWorkflow] ?? 12;
  } else if (resolvedLane === 'scheduled_rehunt' || resolvedLane === 'related_drain') {
    baseCap = BACKGROUND_DRAIN_CAP;
  } else if (resolvedLane === 'fanout') {
    baseCap = FANOUT_PRONG_CAP;
  }

  let effectiveCap = megaClusterActive ? INTERACTIVE_MEGA_CLUSTER_CAP : baseCap;
  effectiveCap = Math.max(1, Math.min(REPO_RUNNER_CAP, effectiveCap));

  if (requestedMaxShards !== null && requestedMaxShards !== undefined && requestedMaxShards !== '') {
    const parsedReq = Number(requestedMaxShards);
    if (Number.isFinite(parsedReq) && parsedReq >= 1) {
      effectiveCap = Math.max(1, Math.min(effectiveCap, Math.floor(parsedReq)));
    }
  }

  const maxConcurrentRunsPerWorkspace = resolvedLane === 'interactive' ? null : 1;

  return Object.freeze({
    workflow: canonicalWorkflow,
    lane: resolvedLane,
    maxShards: effectiveCap,
    baseCap,
    repoCap: REPO_RUNNER_CAP,
    isMegaCluster: megaClusterActive,
    megaClusterThreshold: MEGA_CLUSTER_KEYWORD_THRESHOLD,
    maxConcurrentRunsPerWorkspace
  });
}
