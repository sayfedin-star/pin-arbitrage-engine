/**
 * tests/helpers/t01-phase4a3-workflow-pulse-tests.mjs
 *
 * Suite 01: Phase 4A.3 workflow choice enums, GITHUB_PAT fleet parity, and pulse boundary sanitizers.
 */

import assert from 'node:assert/strict';
import {
  VALID_WORKFLOW_CHOICES,
  validateWorkflowChoiceInputs,
  dispatchGitHubWorkflow
} from '../../src/http/github-workflow.mjs';
import {
  queryViralCreatorPins,
  queryBreakoutCreators,
  queryWinnersAndDomains
} from '../../src/modules/pulse/pulse-queries-creators.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch
} from './mock-harness.mjs';

export async function runWorkflowChoiceEnumGuardTests() {
  assert.deepEqual(VALID_WORKFLOW_CHOICES['crawler-pipeline.yml'].crawl_mode, ['sharded_boards', 'discovery', 'refresh', 'pulse_only']);
  assert.equal(VALID_WORKFLOW_CHOICES['keyword-intelligence-velocity.yml']?.crawl_scope, undefined, 'crawl_scope is permanently retired on keyword-intelligence-velocity.yml');
  assert.deepEqual(VALID_WORKFLOW_CHOICES['newborn-hunter.yml'].mode, ['auto_cycle', 'discovery', 'watchlist_poll', 'snowball', 'db_run']);
  assert.deepEqual(VALID_WORKFLOW_CHOICES['related-pins-crawler.yml'].mode, ['seed_deep', 'watchlist_pins']);

  // Valid choices & unknown workflows pass
  assert.deepEqual(validateWorkflowChoiceInputs('crawler-pipeline.yml', { crawl_mode: 'sharded_boards' }), { ok: true });
  assert.deepEqual(validateWorkflowChoiceInputs('.github/workflows/keyword-intelligence-velocity.yml', { intake_batch_id: 'intake_ws_2_abc123' }), { ok: true });
  assert.deepEqual(validateWorkflowChoiceInputs('newborn-hunter.yml', { mode: 'db_run' }), { ok: true });
  assert.deepEqual(validateWorkflowChoiceInputs('related-pins-crawler.yml', { mode: 'seed_deep' }), { ok: true });
  assert.deepEqual(validateWorkflowChoiceInputs('related-pins-crawler.yml', { mode: 'watchlist_pins' }), { ok: true });
  assert.deepEqual(validateWorkflowChoiceInputs('custom-unknown.yml', { mode: 'anything' }), { ok: true });
  assert.deepEqual(validateWorkflowChoiceInputs('crawler-pipeline.yml', {}), { ok: true });

  // Invalid choices across choice-guarded workflows fail with 400 BAD_REQUEST and 0 HTTP calls even without GITHUB_TOKEN
  let fetchCalls = 0;
  const invalidCases = [
    ['crawler-pipeline.yml', { crawl_mode: 'bogus_mode' }, 'crawl_mode'],
    ['newborn-hunter.yml', { mode: 'instant_scrape' }, 'mode'],
    ['related-pins-crawler.yml', { mode: 'full_graph' }, 'mode'],
    ['related-pins-crawler.yml', { mode: 'account_quick' }, 'mode']
  ];
  await withMockedGlobalFetch(
    async () => {
      fetchCalls++;
      return new Response(null, { status: 204 });
    },
    async () => {
      for (const [wf, inputs, field] of invalidCases) {
        const check = validateWorkflowChoiceInputs(wf, inputs);
        assert.equal(check.ok, false);
        assert.equal(check.status, 400);
        assert.equal(check.code, 'BAD_REQUEST');
        assert.equal(check.error, 'BAD_REQUEST');
        assert.match(check.message, new RegExp(`Invalid ${field}`));

        const dispatched = await dispatchGitHubWorkflow(
          { GITHUB_TOKEN: '', GITHUB_PAT: '' },
          { workflowFile: wf, inputs }
        );
        assert.equal(dispatched.ok, false);
        assert.equal(dispatched.status, 400);
        assert.equal(dispatched.code, 'BAD_REQUEST');
        assert.equal(dispatched.missingToken, false);
        assert.equal(dispatched.hasToken, false);
        assert.match(dispatched.error, new RegExp(`Invalid ${field}`));
      }
    }
  );
  assert.equal(fetchCalls, 0, 'Invalid workflow choices must never invoke fetch');
}

export async function runWatchlistFolderFleetParityTests() {
  const fetchLog = [];
  const sql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
    }
    if (q.includes('INSERT INTO workspace_watchlist')) {
      return [{
        id: 91,
        workspace_id: 1,
        entity_type: vals[1],
        entity_key: vals[2],
        sweep_mode: vals[3],
        is_paused: Boolean(vals[4]),
        notes: ''
      }];
    }
    if (q.includes('INSERT INTO competitor_profiles')) {
      return [{ id: 404, username: 'pat_creator' }];
    }
    return [];
  });

  await withMockedGlobalFetch(
    async (url, init) => {
      fetchLog.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(null, { status: 204 });
    },
    async () => {
      // 1. Retired bulk-pulse-track returns 405 (matched by DELETE /:id/creators/:cid) with 0 outbound HTTP calls
      const noTokApp = makeTestApp({ sql, env: { GITHUB_TOKEN: '', GITHUB_PAT: '' } });
      try {
        const r405 = await noTokApp.inject({
          method: 'POST',
          url: '/api/folders/12/creators/bulk-pulse-track',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { usernames: ['pat_creator'], sync_now: true }
        });
        assert.equal(r405.statusCode, 405);
        assert.equal(fetchLog.length, 0);
      } finally {
        await noTokApp.close();
      }

      // 2. GITHUB_PAT only -> watchlist full_sweep dispatches crawler-pipeline.yml with 0 Pinterest HTTP calls
      const patApp = makeTestApp({
        sql,
        env: { GITHUB_TOKEN: '', GITHUB_PAT: 'ghp_pat_only_987654', GITHUB_REPOSITORY: 'org/repo' }
      });
      try {
        const wlRes = await patApp.inject({
          method: 'POST',
          url: '/api/watchlist',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { entity_type: 'creator', entity_key: '@pat_creator', sweep_mode: 'full_sweep' }
        });
        assert.equal(wlRes.statusCode, 201);
        assert.equal(wlRes.json().fleet_dispatched, true);
        assert.equal(fetchLog.length, 1);
        assert.ok(fetchLog[0].url.includes('api.github.com') && fetchLog[0].url.includes('crawler-pipeline.yml'));
      } finally {
        await patApp.close();
      }
    }
  );
}

export async function runPulseCreatorBoundarySanitizerTests() {
  const viralSql = createMockSql(() => [{
    pin_id: '1000000001',
    title: 'Damn Delicious&#174; &amp; Fresh',
    description: 'Best &quot;Pasta&quot;',
    alt_text: 'Alt &apos;Text&apos;',
    board_name: 'Quick &amp; Easy',
    destination_url: '&#106;avascript:alert(1)',
    image_url: 'https://i.pinimg.com/736x/ab.jpg'
  }]);
  const viralRows = await queryViralCreatorPins(viralSql, null, 1, '24h');
  assert.equal(viralRows[0].title, 'Damn Delicious® & Fresh');
  assert.equal(viralRows[0].description, 'Best "Pasta"');
  assert.equal(viralRows[0].alt_text, "Alt 'Text'");
  assert.equal(viralRows[0].board_name, 'Quick & Easy');
  assert.equal(viralRows[0].destination_url, '');
  assert.equal(viralRows[0].image_url, 'https://i.pinimg.com/736x/ab.jpg');

  const breakoutSql = createMockSql(() => [{
    id: 7,
    username: 'chef',
    display_name: 'Chef &amp; Co&#174;',
    bio: 'Recipes &amp; Tips',
    website_url: '&#x6a;avascript:alert(2)',
    avatar_url: 'https://i.pinimg.com/avatars/chef.jpg',
    driver_pins: [{
      pin_id: '1000000002',
      title: 'Soup &amp; Bread',
      board_name: 'Fall &amp; Winter',
      destination_url: 'https://chef.example.com/soup?a=1&amp;b=2',
      image_url: 'javascript:evil()'
    }]
  }]);
  const breakoutRows = await queryBreakoutCreators(breakoutSql, null, 1);
  assert.equal(breakoutRows[0].display_name, 'Chef & Co®');
  assert.equal(breakoutRows[0].bio, 'Recipes & Tips');
  assert.equal(breakoutRows[0].website_url, '');
  assert.equal(breakoutRows[0].driver_pins[0].title, 'Soup & Bread');
  assert.equal(breakoutRows[0].driver_pins[0].board_name, 'Fall & Winter');
  assert.equal(breakoutRows[0].driver_pins[0].destination_url, 'https://chef.example.com/soup?a=1&b=2');
  assert.equal(breakoutRows[0].driver_pins[0].image_url, '');

  const winnersSql = createMockSql((q) => {
    if (q.includes('scoped_winner_pins') || q.includes('JOIN universal_master_pins ump')) {
      return [{
        pin_id: '1000000003',
        title: 'Cake &amp; Pie',
        description: 'Sweet &amp; Simple',
        board_name: 'Desserts &amp; More',
        link: '&#106;avascript:alert(3)',
        image_url: 'https://i.pinimg.com/736x/cd.jpg'
      }];
    }
    return [];
  });
  const { paWinners } = await queryWinnersAndDomains(winnersSql, 1, null);
  assert.equal(paWinners[0].title, 'Cake & Pie');
  assert.equal(paWinners[0].description, 'Sweet & Simple');
  assert.equal(paWinners[0].board_name, 'Desserts & More');
  assert.equal(paWinners[0].link, '');
  assert.equal(paWinners[0].image_url, 'https://i.pinimg.com/736x/cd.jpg');
}
