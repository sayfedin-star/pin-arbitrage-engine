/**
 * Canonical GitHub Actions Workflow Dispatch Schemas (`src/http/github-workflow-schemas.mjs`)
 *
 * Layer-0 pure schema SSOT for all 10 repository workflows (zero imports, zero cycles).
 * Shared by `src/http/github-workflow.mjs` for fail-closed choice, declared-input, and boolean guards.
 */

export const VALID_WORKFLOW_CHOICES = Object.freeze({
  'crawler-pipeline.yml': Object.freeze({
    crawl_mode: Object.freeze(['sharded_boards', 'discovery', 'refresh', 'pulse_only']),
    trigger_source: Object.freeze(['manual', 'fanout', 'overnight'])
  }),
  'keyword-intelligence-velocity.yml': Object.freeze({
    trigger_source: Object.freeze(['manual', 'self_resume', 'fanout', 'overnight'])
  }),
  'newborn-hunter.yml': Object.freeze({
    mode: Object.freeze(['auto_cycle', 'discovery', 'db_run']),
    concurrency_scope: Object.freeze(['manual', 'scheduled_rehunt']),
    trigger_source: Object.freeze(['manual', 'scheduled_rehunt', 'overnight_tail'])
  }),
  'related-pins-crawler.yml': Object.freeze({
    mode: Object.freeze(['seed_deep']),
    trigger_source: Object.freeze(['manual'])
  }),
  'taxonomy-harvester.yml': Object.freeze({
    mode: Object.freeze(['scheduled_due', 'campaign_sync', 'keyword_sync', 'workspace_sync', 'cluster_sync']),
    trigger_source: Object.freeze(['manual', 'fanout', 'cron', 'overnight'])
  }),
  'creator-profile-metrics.yml': Object.freeze({
    mode: Object.freeze(['due_only', 'workspace_sync', 'force_all']),
    trigger_source: Object.freeze(['manual', 'fanout', 'cron', 'overnight'])
  }),
  'domain-intelligence.yml': Object.freeze({
    mode: Object.freeze(['full', 'whois', 'ads_txt', 'rollup']),
    trigger_source: Object.freeze(['manual', 'fanout', 'cron', 'overnight'])
  }),
  'overnight-orchestrator.yml': Object.freeze({
    trigger_origin: Object.freeze(['manual', 'wake_shield_cron', 'github_schedule'])
  }),
  'cookie-probe.yml': Object.freeze({}),
  'ci.yml': Object.freeze({
    mode: Object.freeze(['verify_only', 'deploy_and_verify'])
  })
});

export const DECLARED_WORKFLOW_INPUTS = Object.freeze({
  'crawler-pipeline.yml': new Set([
    'target_account', 'crawl_mode', 'max_pages', 'personal_boards_only',
    'target_boards', 'folder_id', 'workspace_id', 'force_refresh', 'trigger_source'
  ]),
  'keyword-intelligence-velocity.yml': new Set([
    'target_keyword', 'intake_batch_id', 'max_serp_pins',
    'max_catalog_inspect', 'enable_serp_harvest', 'folder_id',
    'force_refresh', 'force_deep_refresh', 'workspace_id', 'trigger_source'
  ]),
  'newborn-hunter.yml': new Set([
    'mode', 'query', 'shards', 'run_id', 'cluster_id', 'workspace_id', 'force', 'concurrency_scope', 'trigger_source'
  ]),
  'related-pins-crawler.yml': new Set([
    'mode', 'seed_pin_id', 'max_pages', 'workspace_id', 'folder_id', 'force_recrawl', 'trigger_source',
    'dispatch_lease_token'
  ]),
  'taxonomy-harvester.yml': new Set([
    'mode', 'workspace_id', 'folder_id', 'keyword_id', 'cluster_id', 'country', 'force_refresh', 'skip_wakeup', 'trigger_source'
  ]),
  'creator-profile-metrics.yml': new Set([
    'mode', 'workspace_id', 'folder_id', 'force_refresh', 'skip_wakeup', 'trigger_source'
  ]),
  'domain-intelligence.yml': new Set([
    'mode', 'workspace_id', 'folder_id', 'max_limit', 'force_refresh', 'skip_wakeup', 'trigger_source'
  ]),
  'overnight-orchestrator.yml': new Set(['workspace_id', 'trigger_origin', 'scheduled_for_utc', 'claim_daily_guard']),
  'cookie-probe.yml': new Set(['workspace_id', 'cookie_id']),
  'ci.yml': new Set(['mode'])
});

export const BOOLEAN_WORKFLOW_INPUTS = Object.freeze({
  'crawler-pipeline.yml': new Set(['personal_boards_only', 'force_refresh']),
  'keyword-intelligence-velocity.yml': new Set(['enable_serp_harvest', 'force_refresh', 'force_deep_refresh']),
  'newborn-hunter.yml': new Set(['force']),
  'related-pins-crawler.yml': new Set(['force_recrawl']),
  'taxonomy-harvester.yml': new Set(['force_refresh', 'skip_wakeup']),
  'creator-profile-metrics.yml': new Set(['force_refresh', 'skip_wakeup']),
  'domain-intelligence.yml': new Set(['force_refresh', 'skip_wakeup']),
  'overnight-orchestrator.yml': new Set(['claim_daily_guard'])
});
