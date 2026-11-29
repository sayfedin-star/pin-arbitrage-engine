import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';

import {
  MIGRATION_ADVISORY_LOCK_ID,
  parseCliArgs,
  validateMigrationContent,
  getMigrationFiles,
  applyMigration,
  runMigrations,
  listMigrations
} from '../scripts/migrate.mjs';
import { searchMultiEntityAutocomplete } from '../src/modules/search/autocomplete-service.mjs';
import {
  buildDomainAggregationCtes,
  syncSingleDomainRollup,
  listDomainsIntelligenceFast
} from '../src/modules/domains/rollup-leaderboard-service.mjs';
import { getDatabaseEnrichmentStats } from '../src/modules/domains/whois-age-service.mjs';
import { getDatabaseMonetizationStats } from '../src/modules/domains/ad-network-service.mjs';
import { getDomainDeepDossier } from '../src/modules/domains/dossier-blueprint-service.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { formatPinSummary } from '../src/modules/pulse/pulse-payload-builder.mjs';
import { queryKPIs } from '../src/modules/pulse/pulse-queries.mjs';
import { getPulseClientAppScript } from '../src/ui/pulse/pulse-client-app.mjs';
import { getCompetitorDetail } from '../src/modules/creators/creator-analytics.mjs';
import { trackCompetitor, saveCompetitorRules } from '../src/modules/creators/competitors-crud.mjs';
import { toggleFolderCreatorTracking } from '../src/modules/keywords/folders-crud.mjs';
import {
  updateCreatorPhase1Metadata,
  flushCreatorProfilesChunk
} from '../scripts/creator-velocity-crawler.mjs';
import { evaluatePinGraphCandidateRules } from '../scripts/cluster-intelligence.mjs';

function flattenSqlFrag(frag) {
  if (!frag || !frag.__sqlFrag) return '';
  let out = frag.strings[0] || '';
  for (let i = 0; i < frag.values.length; i++) {
    const v = frag.values[i];
    out += (v && v.__sqlFrag ? flattenSqlFrag(v) : '?') + (frag.strings[i + 1] || '');
  }
  return out;
}

function buildQueryText(strings) {
  return Array.isArray(strings) ? strings.join('?').replace(/\s+/g, ' ').trim() : String(strings || '');
}

test('Wave 2.1: migrate.mjs acquires pg_advisory_lock, unlocks in finally on success & error, and never closes injected sqlClient', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pae-w2-lock-'));
  try {
    await writeFile(path.join(tmpDir, '027a_valid_tx.sql'), 'SELECT 1;\n', 'utf8');

    // 1. Success path: advisory lock -> schema_migrations -> apply -> unlock, injected sqlClient.end NOT called
    const events = [];
    let injectedEndCalls = 0;
    const makeSpySql = ({ failApply = false } = {}) => {
      const fn = async (strings, ...values) => {
        const q = buildQueryText(strings);
        events.push({ kind: 'query', q, values });
        if (q.includes('FROM schema_migrations')) return [];
        return [];
      };
      fn.unsafe = async (stmt) => {
        events.push({ kind: 'unsafe', stmt });
        if (failApply) throw new Error('simulated DDL failure');
        return [];
      };
      fn.begin = async (cb) => {
        events.push({ kind: 'begin' });
        const tx = async (strings, ...values) => {
          events.push({ kind: 'tx_query', q: buildQueryText(strings), values });
          return [];
        };
        tx.unsafe = async (stmt) => {
          events.push({ kind: 'tx_unsafe', stmt });
          if (failApply) throw new Error('simulated tx DDL failure');
          return [];
        };
        await cb(tx);
        events.push({ kind: 'commit' });
      };
      fn.end = async () => {
        injectedEndCalls++;
      };
      return fn;
    };

    const okSql = makeSpySql();
    const res = await runMigrations({ migrationsDir: tmpDir, sqlClient: okSql });
    assert.equal(res.applied, 1);
    assert.equal(injectedEndCalls, 0, 'Externally injected sqlClient MUST NOT be closed by runMigrations');

    const lockIdx = events.findIndex((e) => e.kind === 'query' && e.q.includes('pg_advisory_lock'));
    const appliedIdx = events.findIndex((e) => e.kind === 'query' && e.q.includes('FROM schema_migrations'));
    const commitIdx = events.findIndex((e) => e.kind === 'commit');
    const unlockIdx = events.findIndex((e) => e.kind === 'query' && e.q.includes('pg_advisory_unlock'));
    assert.ok(lockIdx >= 0, 'pg_advisory_lock must be acquired');
    assert.equal(events[lockIdx].values[0], MIGRATION_ADVISORY_LOCK_ID);
    assert.ok(appliedIdx > lockIdx, 'pg_advisory_lock must run before querying schema_migrations');
    assert.ok(unlockIdx > commitIdx, 'pg_advisory_unlock must run in finally after migrations complete');
    assert.equal(events[unlockIdx].values[0], MIGRATION_ADVISORY_LOCK_ID);

    // 2. Failure path: pg_advisory_unlock MUST still fire in finally and injected sqlClient.end MUST NOT be called
    events.length = 0;
    const failSql = makeSpySql({ failApply: true });
    await assert.rejects(() => runMigrations({ migrationsDir: tmpDir, sqlClient: failSql }), /simulated tx DDL failure/);
    assert.equal(injectedEndCalls, 0, 'Externally injected sqlClient MUST NOT be closed even on error');
    assert.ok(events.some((e) => e.kind === 'query' && e.q.includes('pg_advisory_lock')));
    assert.ok(events.some((e) => e.kind === 'query' && e.q.includes('pg_advisory_unlock')));

    // 3. listMigrations also never closes externally injected sqlClient, while owned clients ARE closed
    await listMigrations({ migrationsDir: tmpDir, sqlClient: okSql });
    assert.equal(injectedEndCalls, 0, 'Externally injected sqlClient MUST NOT be closed by listMigrations');

    let ownedEndCalls = 0;
    const ownedFactory = () => {
      const c = makeSpySql();
      c.end = async () => { ownedEndCalls++; };
      return c;
    };
    await runMigrations({ dbUrl: 'postgresql://u:p@127.0.0.1:5432/db', migrationsDir: tmpDir, dryRun: true, createClientFn: ownedFactory });
    await listMigrations({ dbUrl: 'postgresql://u:p@127.0.0.1:5432/db', migrationsDir: tmpDir, createClientFn: ownedFactory });
    assert.equal(ownedEndCalls, 2, 'Internally created sql clients MUST be closed in finally');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2.1b: migrate.mjs pins a single sql.reserve() session for advisory lock, manual BEGIN/COMMIT/ROLLBACK, unlock, and release()', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pae-w2-reserve-'));
  try {
    await writeFile(path.join(tmpDir, '027AB_reserved_tx.sql'), 'ALTER TABLE public.demo ADD COLUMN x INT;\n', 'utf8');

    // Verify P3: multi-letter uppercase suffix is matched and lowercased in version
    const discovered = getMigrationFiles(tmpDir);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].version, '027ab');
    assert.equal(discovered[0].name, 'reserved_tx');

    const makeReservedPoolMock = ({ failDdl = false } = {}) => {
      const log = [];
      let poolEndCalls = 0;

      // Outer multi-connection pool: MUST NEVER receive lock, unlock, or migration SQL directly
      const pool = async (strings) => {
        const q = buildQueryText(strings);
        throw new Error(`Outer pool must NOT execute session/migration SQL when .reserve() exists: ${q}`);
      };
      pool.unsafe = async (stmt) => {
        throw new Error(`Outer pool.unsafe must NOT run when .reserve() exists: ${stmt}`);
      };
      pool.begin = async () => {
        throw new Error('Outer pool.begin must NOT run when .reserve() exists');
      };
      pool.end = async () => {
        poolEndCalls++;
      };
      pool.reserve = async () => {
        log.push({ kind: 'reserve' });
        // Dedicated reserved connection: has tagged-template, .unsafe(), .release(), and NO .begin()
        const conn = async (strings, ...values) => {
          const q = buildQueryText(strings);
          log.push({ kind: 'conn_query', q, values });
          if (q.includes('FROM schema_migrations')) return [];
          return [];
        };
        conn.unsafe = async (stmt) => {
          log.push({ kind: 'conn_unsafe', stmt });
          if (failDdl && stmt.includes('ALTER TABLE')) {
            throw new Error('ECONNRESET mid-tx DDL failure');
          }
          return [];
        };
        conn.release = () => {
          log.push({ kind: 'release' });
        };
        return conn;
      };

      return { pool, log, getPoolEndCalls: () => poolEndCalls };
    };

    // 1. Success path on reserved connection
    const okMock = makeReservedPoolMock({ failDdl: false });
    const okRes = await runMigrations({ migrationsDir: tmpDir, sqlClient: okMock.pool });
    assert.equal(okRes.applied, 1);
    assert.equal(okMock.getPoolEndCalls(), 0, 'Externally injected pool.end() must never be called');

    const okOps = okMock.log.map((e) => {
      if (e.kind === 'reserve' || e.kind === 'release') return e.kind;
      if (e.kind === 'conn_unsafe') {
        if (e.stmt === 'BEGIN' || e.stmt === 'COMMIT' || e.stmt === 'ROLLBACK') return e.stmt;
        return 'DDL';
      }
      if (e.q.includes('pg_advisory_lock')) return 'LOCK';
      if (e.q.includes('pg_advisory_unlock')) return 'UNLOCK';
      if (e.q.includes('CREATE TABLE IF NOT EXISTS schema_migrations')) return 'ENSURE_SM';
      if (e.q.includes('FROM schema_migrations')) return 'SELECT_SM';
      if (e.q.includes('INSERT INTO schema_migrations')) return 'INSERT_SM';
      return e.q;
    });
    assert.deepEqual(
      okOps,
      ['reserve', 'LOCK', 'ENSURE_SM', 'SELECT_SM', 'BEGIN', 'DDL', 'INSERT_SM', 'COMMIT', 'UNLOCK', 'release'],
      `Expected strict reserved-session order, got: ${JSON.stringify(okOps)}`
    );

    // 2. Failure path on reserved connection: ROLLBACK -> UNLOCK -> release, zero mid-tx retry replay
    const failMock = makeReservedPoolMock({ failDdl: true });
    await assert.rejects(
      () => runMigrations({ migrationsDir: tmpDir, sqlClient: failMock.pool }),
      /ECONNRESET mid-tx DDL failure/
    );
    assert.equal(failMock.getPoolEndCalls(), 0, 'Externally injected pool.end() must never be called on error');

    const failOps = failMock.log.map((e) => {
      if (e.kind === 'reserve' || e.kind === 'release') return e.kind;
      if (e.kind === 'conn_unsafe') {
        if (e.stmt === 'BEGIN' || e.stmt === 'COMMIT' || e.stmt === 'ROLLBACK') return e.stmt;
        return 'DDL';
      }
      if (e.q.includes('pg_advisory_lock')) return 'LOCK';
      if (e.q.includes('pg_advisory_unlock')) return 'UNLOCK';
      if (e.q.includes('CREATE TABLE IF NOT EXISTS schema_migrations')) return 'ENSURE_SM';
      if (e.q.includes('FROM schema_migrations')) return 'SELECT_SM';
      if (e.q.includes('INSERT INTO schema_migrations')) return 'INSERT_SM';
      return e.q;
    });
    assert.deepEqual(
      failOps,
      ['reserve', 'LOCK', 'ENSURE_SM', 'SELECT_SM', 'BEGIN', 'DDL', 'ROLLBACK', 'UNLOCK', 'release'],
      `Expected strict rollback + unlock + release order with zero replay, got: ${JSON.stringify(failOps)}`
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2.2: migrate.mjs parseCliArgs preserves = inside --url= query parameters and --up-to=/--file=', () => {
  const parsed = parseCliArgs(
    [
      '--url=postgresql://pae:p=ss@db.example.internal:5432/pin_arbitrage?sslmode=require&application_name=pae-migrate',
      '--up-to=027a',
      '--file=027a_integrity_and_schema_hardening.sql',
      '--dry-run',
      '--allow-offline'
    ],
    { DATABASE_URL: 'postgresql://fallback/db' }
  );

  assert.equal(
    parsed.dbUrl,
    'postgresql://pae:p=ss@db.example.internal:5432/pin_arbitrage?sslmode=require&application_name=pae-migrate'
  );
  assert.equal(parsed.upToVersion, '027a');
  assert.equal(parsed.singleFile, '027a_integrity_and_schema_hardening.sql');
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.allowOffline, true);
  assert.equal(parsed.force, false);
  assert.equal(parsed.isList, false);

  const fallbackParsed = parseCliArgs(['--status'], { DATABASE_URL: 'postgresql://env/db?sslmode=verify-full' });
  assert.equal(fallbackParsed.dbUrl, 'postgresql://env/db?sslmode=verify-full');
  assert.equal(fallbackParsed.isList, true);
});

test('Wave 2.3: migrate.mjs NEVER replays non-transactional CONCURRENTLY migrations from statement #1 on mid-file transient failure', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pae-w2-conc-'));
  try {
    const filePath = path.join(tmpDir, '027b_conc_retry_test.sql');
    await writeFile(
      filePath,
      'DROP INDEX CONCURRENTLY IF EXISTS public.idx_a;\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_b ON public.t (col);\n',
      'utf8'
    );

    const executed = [];
    const mockSql = async (strings) => {
      executed.push(buildQueryText(strings));
      return [];
    };
    mockSql.unsafe = async (stmt) => {
      executed.push(stmt);
      if (stmt.includes('CREATE INDEX CONCURRENTLY')) {
        throw new Error('connection reset ECONNRESET timeout');
      }
      return [];
    };
    mockSql.begin = async () => {
      throw new Error('CONCURRENTLY migration must never enter sql.begin()');
    };

    await assert.rejects(
      () => applyMigration(
        mockSql,
        { version: '027b', name: 'conc_retry_test', filename: '027b_conc_retry_test.sql', filepath: filePath, numericPrefix: 27 },
        { maxRetries: 3 }
      ),
      /ECONNRESET/
    );

    const dropRuns = executed.filter((s) => s.includes('DROP INDEX CONCURRENTLY IF EXISTS public.idx_a'));
    const createRuns = executed.filter((s) => s.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_b'));
    assert.equal(dropRuns.length, 1, 'Statement #1 MUST execute strictly once (zero mid-file replay)');
    assert.equal(createRuns.length, 1, 'Failing statement #2 MUST execute strictly once');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Wave 2.4: migrate.mjs static pre-flight guard rejects CRLF, embedded BEGIN/COMMIT, DELETE FROM schema_migrations, and mixed CONCURRENTLY+DML on >= 027, and validates real 027a/027b', async () => {
  // 1. Rejection cases for >= 027
  assert.throws(
    () => validateMigrationContent(
      { version: '027a', filename: '027a_bad_crlf.sql', numericPrefix: 27 },
      'SELECT 1;\r\n'
    ),
    /CRLF/i
  );

  assert.throws(
    () => validateMigrationContent(
      { version: '027a', filename: '027a_bad_tx.sql', numericPrefix: 27 },
      'BEGIN;\nALTER TABLE public.t ADD COLUMN x INT;\nCOMMIT;\n'
    ),
    /BEGIN\/COMMIT/i
  );

  assert.throws(
    () => validateMigrationContent(
      { version: '027a', filename: '027a_bad_del.sql', numericPrefix: 27 },
      "DELETE FROM public.schema_migrations WHERE version = '001';\n"
    ),
    /DELETE FROM schema_migrations/i
  );

  assert.throws(
    () => validateMigrationContent(
      { version: '027b', filename: '027b_bad_mixed.sql', numericPrefix: 27 },
      'UPDATE public.competitor_profiles SET metadata = \'{}\'::jsonb;\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_x ON public.t (id);\n'
    ),
    /mixes CONCURRENTLY/i
  );

  // 2. Legacy < 027 skips strict guard
  const legacyRes = validateMigrationContent(
    { version: '015', filename: '015_legacy.sql', numericPrefix: 15 },
    'BEGIN;\r\nUPDATE t SET a = 1;\r\nDROP INDEX CONCURRENTLY IF EXISTS idx_x;\r\nCOMMIT;\r\n'
  );
  assert.equal(legacyRes.valid, true);
  assert.equal(legacyRes.skippedStrict, true);

  // 3. Valid >= 027 with PL/pgSQL BEGIN...END inside FUNCTION and DO $$ passes without false positive
  const plpgsqlRes = validateMigrationContent(
    { version: '027a', filename: '027a_plpgsql.sql', numericPrefix: 27 },
    "CREATE OR REPLACE FUNCTION public.f() RETURNS void LANGUAGE plpgsql AS $_$\nBEGIN\n  PERFORM 1;\nEND;\n$_$;\nDO $$\nBEGIN\n  PERFORM 1;\nEND $$;\n"
  );
  assert.equal(plpgsqlRes.valid, true);
  assert.equal(plpgsqlRes.hasConcurrently, false);

  // 4. Real 027a & 027b discovered via getMigrationFiles() pass pre-flight & execute in expected tx/non-tx modes
  const allMigrations = getMigrationFiles();
  const idx026 = allMigrations.findIndex((m) => m.version === '026');
  const idx027a = allMigrations.findIndex((m) => m.version === '027a');
  const idx027b = allMigrations.findIndex((m) => m.version === '027b');
  assert.ok(idx026 >= 0 && idx027a === idx026 + 1 && idx027b === idx027a + 1, '027a and 027b must sort strictly after 026 in order');

  const mig027a = allMigrations[idx027a];
  const mig027b = allMigrations[idx027b];
  assert.equal(mig027a.name, 'integrity_and_schema_hardening');
  assert.equal(mig027b.name, 'concurrent_index_hygiene');

  const tx027aStatements = [];
  let entered027aTx = false;
  const mock027aSql = async () => [];
  mock027aSql.unsafe = async () => { throw new Error('027a MUST run inside sql.begin transaction'); };
  mock027aSql.begin = async (cb) => {
    entered027aTx = true;
    const tx = async () => [];
    tx.unsafe = async (stmt) => { tx027aStatements.push(stmt); return []; };
    await cb(tx);
  };
  const applied027a = await applyMigration(mock027aSql, mig027a);
  assert.equal(applied027a.success, true);
  assert.equal(entered027aTx, true, '027a must run inside sql.begin() transaction');
  assert.ok(tx027aStatements.length >= 20, `027a should contain all repair + FK statements (got ${tx027aStatements.length})`);
  assert.equal(
    tx027aStatements.some((s) => /\bFOREIGN\s+KEY\b/i.test(s) && /pin_visual_search_cache/i.test(s)),
    false,
    '027a MUST NOT add a FOREIGN KEY on pin_visual_search_cache'
  );

  const nonTx027bStatements = [];
  let entered027bTx = false;
  const mock027bSql = async () => [];
  mock027bSql.unsafe = async (stmt) => { nonTx027bStatements.push(stmt); return []; };
  mock027bSql.begin = async () => { entered027bTx = true; };
  const applied027b = await applyMigration(mock027bSql, mig027b);
  assert.equal(applied027b.success, true);
  assert.equal(entered027bTx, false, '027b must run non-transactionally outside sql.begin()');
  assert.equal(nonTx027bStatements.length, 11, '027b must execute exact 8 DROP + 3 CREATE CONCURRENTLY statements');
  for (const stmt of nonTx027bStatements) {
    assert.match(stmt, /\bCONCURRENTLY\s+IF\s+(?:NOT\s+)?EXISTS\b/i, `Every 027b statement must be idempotent CONCURRENTLY: ${stmt}`);
  }
});

test('Wave 2.5: Organic Vault canonical lowercase "uploaded by user" parity & Campaign Pin Graph linkless_only recall', async () => {
  // 1. autocomplete-service.mjs excludes organic vault case-insensitively
  const autoQueries = [];
  await searchMultiEntityAutocomplete(
    async (strings) => {
      autoQueries.push(buildQueryText(strings));
      return [];
    },
    { query: 'recipes', types: ['domain'], workspaceId: 1 }
  );
  const domAutoQuery = autoQueries.find((q) => q.includes('FROM domain_intelligence_rollup'));
  assert.ok(domAutoQuery && domAutoQuery.includes("LOWER(r.domain) <> 'uploaded by user'"));

  // 2. rollup-leaderboard-service.mjs emits canonical lowercase 'uploaded by user'
  const ctesSql = flattenSqlFrag(buildDomainAggregationCtes({
    fId: null,
    kId: null,
    pillar: 'all',
    searchPattern: null,
    minPins: 1,
    preset: 'all',
    adNetwork: 'all',
    referenceTime: new Date().toISOString(),
    forRollupRefresh: true
  }));
  assert.ok(ctesSql.includes("THEN 'uploaded by user'"));
  assert.equal(ctesSql.includes("'Uploaded by user'"), false);

  const syncCalls = [];
  await syncSingleDomainRollup(
    async (strings, ...values) => {
      syncCalls.push({ q: buildQueryText(strings), values });
      return [{ domain: 'uploaded by user' }];
    },
    'Uploaded by user',
    { summary: { total_pins: 12, total_saves: 500, unique_urls: 0 } }
  );
  const rollupInsert = syncCalls.find((c) => c.q.includes('INSERT INTO domain_intelligence_rollup'));
  assert.equal(rollupInsert.values[0], 'uploaded by user');

  const fastCalls = [];
  await listDomainsIntelligenceFast(
    async (strings, ...values) => {
      fastCalls.push({ q: buildQueryText(strings), values });
      return [];
    },
    { allowedDomains: ['Uploaded by user', 'www.Example.com'] }
  );
  const fastQuery = fastCalls.find((c) => c.q.includes('FROM domain_intelligence_rollup r'));
  assert.ok(fastQuery.values.some((v) => Array.isArray(v) && v.includes('uploaded by user') && v.includes('example.com')));

  // 3. whois-age-service.mjs & ad-network-service.mjs exclude organic vault case-insensitively
  const whoisQueries = [];
  await getDatabaseEnrichmentStats(async (strings) => {
    whoisQueries.push(buildQueryText(strings));
    return [{ total_domains: 5, checked_domains: 5, resolved_domains: 5, failed_domains: 0, unchecked_domains: 0, percent_complete: 100 }];
  });
  assert.ok(whoisQueries[0].includes("LOWER(domain) <> 'uploaded by user'"));

  const adsQueries = [];
  await getDatabaseMonetizationStats(async (strings) => {
    adsQueries.push(buildQueryText(strings));
    return [{ total_domains: 5, total_checked: 5 }];
  });
  assert.ok(adsQueries[0].includes("LOWER(domain) <> 'uploaded by user'"));

  // 4. dossier-blueprint-service.mjs & ui/domains/index.mjs canonicalize to lowercase 'uploaded by user'
  const dossier = await getDomainDeepDossier(async () => [], 'Uploaded by user');
  assert.equal(dossier.domain, 'uploaded by user');
  assert.equal(dossier.age_info.domain, 'uploaded by user');
  assert.equal(dossier.ad_info.domain, 'uploaded by user');
  assert.ok(getDomainsPageHtml('Uploaded by user').includes("domainsApp('uploaded by user')"));

  // 5. Pulse payload builder, pulse-queries.mjs, & Pulse client VM treat both lowercase & mixed-case as domainless
  const lowerSummary = formatPinSummary({ pin_id: '10000000001', domain: 'uploaded by user', destination_url: '', save_count: 100 });
  const upperSummary = formatPinSummary({ pin_id: '10000000002', domain: 'Uploaded by user', destination_url: '', save_count: 100 });
  const extSummary = formatPinSummary({ pin_id: '10000000003', domain: 'recipes.com', destination_url: 'https://recipes.com/a', save_count: 100 });
  assert.equal(lowerSummary.is_domainless_viral, true);
  assert.equal(upperSummary.is_domainless_viral, true);
  assert.equal(Boolean(extSummary.is_domainless_viral), false);
  assert.equal(extSummary.destination_url, 'https://recipes.com/a');

  const kpiQueries = [];
  await queryKPIs(async (strings) => {
    kpiQueries.push(buildQueryText(strings));
    return [{ active_pins_24h: 1, active_domains_24h: 1, active_creators_24h: 1, avg_velocity_24h: 1, max_velocity_24h: 1, total_delta_saves_24h: 1 }];
  }, 13, 1);
  assert.ok(kpiQueries[0].includes("THEN 'uploaded by user'"));
  assert.equal(kpiQueries[0].includes("'Uploaded by user'"), false);

  const pulseSandbox = {
    window: { location: { pathname: '/pulse', search: '' }, PAE: {} },
    document: { addEventListener: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    URLSearchParams,
    console
  };
  vm.createContext(pulseSandbox);
  const pulseJs = getPulseClientAppScript().replace(/^\s*<script[^>]*>/i, '').replace(/<\/script>\s*$/i, '');
  vm.runInContext(pulseJs, pulseSandbox);
  const pulseVm = pulseSandbox.pulseStudioApp();
  pulseVm.breakout_pins = {
    top_breakouts: [
      { pin_id: '10000000010', domain: 'uploaded by user', destination_url: 'https://ignored.example/x', save_count: 500, daily_save_velocity: 25 },
      { pin_id: '10000000011', domain: 'Uploaded by user', destination_url: 'https://ignored.example/y', save_count: 300, daily_save_velocity: 15 },
      { pin_id: '10000000012', domain: 'realblog.com', destination_url: 'https://realblog.com/post', save_count: 900, daily_save_velocity: 50 }
    ],
    fresh_rockets: [],
    vault_surge_pins: []
  };
  pulseVm.hidden_gems_telemetry = { domainless_viral_pins: [], vacuum_hijack_pins: [] };
  pulseVm.keyword_vacuums_and_bridges = { bridge_pins: [] };
  pulseVm.radarFilter = 'domainless';
  const filteredDomainless = pulseVm.getFilteredRadarPins();
  assert.deepEqual(Array.from(filteredDomainless, (p) => p.pin_id).sort(), ['10000000010', '10000000011']);
  const domainlessTab = pulseVm.getDomainlessViralPins();
  assert.deepEqual(Array.from(domainlessTab, (p) => p.pin_id), ['10000000010', '10000000011']);

  // 6. creator-analytics.mjs uses case-insensitive LOWER(BTRIM(COALESCE(dp.clean_domain, '')))
  const creatorQueries = [];
  await getCompetitorDetail(async (strings) => {
    const q = buildQueryText(strings);
    creatorQueries.push(q);
    if (q.includes('FROM competitor_profiles')) {
      return [{ id: 1, username: 'chef_demo', website_url: 'https://chefdemo.com' }];
    }
    return [];
  }, 'chef_demo');
  assert.ok(
    creatorQueries.some((q) => q.includes("LOWER(BTRIM(COALESCE(dp.clean_domain, ''))) IN ('', 'uploaded by user'")),
    'creator-analytics.mjs must evaluate organic domains case-insensitively'
  );

  // 7. Campaign Pin Graph linkless_only recall accepts canonical 'uploaded by user' & mixed-case variants
  assert.equal(
    evaluatePinGraphCandidateRules({ pin_id: '100100000001', repins: 600, domain: 'uploaded by user', destination_url: '' }, { linkless_only: true, min_repins: 500 }),
    true
  );
  assert.equal(
    evaluatePinGraphCandidateRules({ pin_id: '100100000002', repins: 600, domain: 'Uploaded by user', destination_url: '' }, { linkless_only: true, min_repins: 500 }),
    true
  );
  assert.equal(
    evaluatePinGraphCandidateRules({ pin_id: '100100000003', repins: 600, domain: 'organic', destination_url: '' }, { linkless_only: true, min_repins: 500 }),
    true
  );
  assert.equal(
    evaluatePinGraphCandidateRules({ pin_id: '100100000004', repins: 600, domain: 'example.com', destination_url: '' }, { linkless_only: true, min_repins: 500 }),
    false
  );
  assert.equal(
    evaluatePinGraphCandidateRules({ pin_id: '100100000005', repins: 600, domain: 'uploaded by user', destination_url: 'https://example.com/a' }, { linkless_only: true, min_repins: 500 }),
    false
  );
});

test('Wave 2.6: All competitor_profiles SQL metadata || merges guard non-object JSONB values', async () => {
  const capturedSql = [];
  const spySql = async (strings) => {
    const q = buildQueryText(strings);
    capturedSql.push(q);
    if (q.includes('FROM keyword_folders')) return [{ id: 13, workspace_id: 1, name: 'Folder 13' }];
    if (q.includes('SELECT id FROM competitor_profiles WHERE LOWER(username)')) return [];
    if (q.includes('SELECT id FROM competitor_profiles')) return [{ id: 189 }];
    if (q.includes('INSERT INTO competitor_profiles')) return [{ id: 189, username: 'demo_user' }];
    if (q.includes('UPDATE competitor_profiles')) return [{ id: 189, username: 'demo_user', rules: {} }];
    if (q.includes('SELECT id FROM folder_competitor_items')) return [];
    return [];
  };

  await trackCompetitor(spySql, { username: 'demo_user', tracking_mode: 'pulse_only' });
  await saveCompetitorRules(spySql, 189, { tier1_min_saves: 150 });
  await updateCreatorPhase1Metadata(spySql, 189, 'boards_ready', 'run_123');
  await flushCreatorProfilesChunk(spySql, [
    {
      competitor_id: 189,
      display_name: 'Demo',
      avatar_url: null,
      monthly_reach: 50000,
      delta_reach_24h: 100,
      reach_delta_7d: 500,
      profile_views: 60000,
      delta_views_24h: 120,
      views_delta_7d: 600,
      total_pins: 20,
      delta_pins_24h: 1,
      pins_delta_7d: 2,
      total_boards: 3,
      delta_boards_24h: 0,
      boards_delta_7d: 0,
      follower_count: 500,
      activity_status: 'active',
      tracking_mode: 'full',
      custom_label: '',
      meta_update: { last_mode: 'A' }
    }
  ]);
  await toggleFolderCreatorTracking(spySql, 13, 'demo_user');

  const mergeQueries = capturedSql.filter((q) => q.includes('competitor_profiles') && q.includes('||'));
  assert.equal(mergeQueries.length, 5, `Expected 5 competitor_profiles metadata merge queries, got ${mergeQueries.length}`);
  for (const q of mergeQueries) {
    assert.match(
      q,
      /CASE\s+WHEN\s+jsonb_typeof\((?:(?:competitor_profiles|cp)\.)?metadata\)\s*=\s*'object'\s+THEN\s+(?:(?:competitor_profiles|cp)\.)?metadata\s+ELSE\s+'\{\}'::jsonb\s+END/i,
      `Every competitor_profiles metadata || merge MUST guard jsonb_typeof(...) = 'object': ${q}`
    );
    assert.equal(
      /COALESCE\((?:(?:competitor_profiles|cp)\.)?metadata,\s*'\{\}'::jsonb\)\s*\|\|/i.test(q),
      false,
      `Bare COALESCE(metadata, '{}'::jsonb) || merge is forbidden: ${q}`
    );
  }
});
