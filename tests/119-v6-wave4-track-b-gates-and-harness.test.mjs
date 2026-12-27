/**
 * tests/119-v6-wave4-track-b-gates-and-harness.test.mjs
 *
 * Wave 4 Track B Behavioral Proof Suite (< 480 NL, 0 node:fs, 0 public IPv4):
 *  - 119A: R2-GT-P0-01 / R2-GT-P1-01 Dynamic migrations parity, contiguous prefixes & DDL hygiene
 *  - 119B: R2-GT-P1-02 Pulse jsonb_object_agg + CROSS JOIN / multi-lateral Cartesian ban
 *  - 119C: R2-GT-P1-03 Hardened raw/unsafe/concat/double-encoded JSONB AST ban
 *  - 119D: R2-GT-P1-04 & R2-GT-P1-05 DOM XSS ban + Alpine static binding/handler/catalogs audit
 *  - 119E: R2-GT-P1-06 Test fs-bypass closures, multi-line YAML workflow bypasses & Wave-4 line caps
 *  - 119F: GT-P1-09 Mock harness OID-3802 (42883/22023) & AsyncLocalStorage tx isolation
 *  - 119G: GT-SP-01..08 Pooled Fastify test-app-lifecycle isolation, env reset & reuse speedup
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as acorn from 'acorn';
import { verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import { verifyMigrationsDirectoryParity } from '../scripts/lib/dag-migration-parity.mjs';
import { inspectRuntimeRawJsonbHygiene, inspectTestFileAstHygiene, inspectRuntimeDomXssHygiene } from '../scripts/lib/dag-ast-hygiene.mjs';
import { inspectPulseFileSqlHygiene } from '../scripts/lib/dag-pulse-sql-hygiene.mjs';
import { inspectRepositoryFileHygiene } from '../scripts/lib/dag-file-hygiene.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { inspectClientJsDuplicateKeysAndXss, auditAlpineTemplateHtml, verifyAllStudioAlpineTemplates } from '../scripts/lib/ui-alpine-static-check.mjs';
import { jsonbParam, runInTx } from '../src/db/client.mjs';
import { attachTransactionBridge } from '../src/db/tx-bridge.mjs';
import { crossoverCache, pulseMemoryCache } from '../src/lib/cache-registry.mjs';
import { bumpWorkspaceScopeEpoch, getWorkspaceScopeEpoch } from '../src/lib/cache-epochs.mjs';
import { tripPinterestCircuitBreaker, checkPinterestCircuitBreaker, getCachedOrFetch } from '../src/http/security-and-response.mjs';
import { OID_3802_SYM, TEST_API_KEY, TEST_SHIELD_PIN, TWO_WORKSPACES_FIXTURE, createMockSql, makeTestApp, withTempSyntheticRepo } from './helpers/mock-harness.mjs';
import { computeAppPoolSignature, acquireTestApp, withTestApp, createPooledTestApp, getTestAppPoolStats, closeAllPooledTestApps } from './helpers/test-app-lifecycle.mjs';

const parseMod = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
const parseScr = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', locations: true });

describe('119A. R2-GT-P0-01 / R2-GT-P1-01 — Dynamic Migrations Parity & DDL Hygiene', () => {
  it('verifies live repo parity, allows contiguous multi-migration chains, and rejects stray/retired/gap/dupe/unsafe DDL', async () => {
    const live = verifyMigrationsDirectoryParity();
    assert.equal(live.ok, true, `Live migrations must pass: ${live.violations.join('; ')}`);
    assert.equal(live.migrations[0], '001_clean_schema.sql');
    if (process.platform === 'win32') {
      const lowerLive = verifyMigrationsDirectoryParity(path.resolve(process.cwd(), 'scripts', 'migrations').toLowerCase());
      assert.equal(lowerLive.ok, true);
      assert.deepEqual(lowerLive.migrations, live.migrations);
    }

    await withTempSyntheticRepo('pae-w4-mig-ok-', {
      'migrations/001_clean_schema.sql': 'CREATE TABLE IF NOT EXISTS public.t1 (id INT);\n',
      'migrations/002_add_idx.sql': 'CREATE INDEX IF NOT EXISTS idx_t1 ON public.t1 (id);\n',
      'migrations/003_backfill.sql': 'ALTER TABLE public.t1 ADD COLUMN IF NOT EXISTS note TEXT;\n'
    }, (root) => {
      const multi = verifyMigrationsDirectoryParity(path.join(root, 'migrations'), { checkCanonicalParity: false });
      assert.equal(multi.ok, true, `Contiguous 001..003 must pass: ${multi.violations.join('; ')}`);
      assert.deepEqual(multi.migrations, ['001_clean_schema.sql', '002_add_idx.sql', '003_backfill.sql']);

      const parityFail = verifyMigrationsDirectoryParity(path.join(root, 'migrations'), { checkCanonicalParity: true });
      assert.equal(parityFail.ok, false);
      assert.ok(parityFail.violations.some((v) => /parity mismatch/i.test(v)));
    });

    const negCases = [
      ['stray non-sql', { 'm/001_clean_schema.sql': 'SELECT 1;\n', 'm/notes.txt': 'hi\n' }, /Stray non-\.sql/i],
      ['stray subdir', { 'm/001_clean_schema.sql': 'SELECT 1;\n', 'm/nested/002_x.sql': 'SELECT 1;\n' }, /Stray non-file|subdirectory/i],
      ['uppercase .SQL', { 'm/001_clean_schema.sql': 'SELECT 1;\n', 'm/002_UPPER.SQL': 'SELECT 1;\n' }, /Unparseable or non-canonical/i],
      ['retired V5 file', { 'm/001_clean_schema.sql': 'SELECT 1;\n', 'm/002_competitor_intelligence.sql': 'SELECT 1;\n' }, /Retired V5/i],
      ['wrong first file', { 'm/001_wrong_baseline.sql': 'SELECT 1;\n' }, /First canonical migration must be 001_clean_schema\.sql/i],
      ['prefix gap', { 'm/001_clean_schema.sql': 'SELECT 1;\n', 'm/003_skip_two.sql': 'SELECT 1;\n' }, /Non-contiguous migration prefix/i],
      ['duplicate prefix', { 'm/001_clean_schema.sql': 'SELECT 1;\n', 'm/002_a.sql': 'SELECT 1;\n', 'm/002_b.sql': 'SELECT 1;\n' }, /Duplicate numeric migration prefix 002/i],
      ['CRLF ending', { 'm/001_clean_schema.sql': 'SELECT 1;\r\n' }, /CRLF|CR \(0x0d\)/i],
      ['UTF-8 BOM', { 'm/001_clean_schema.sql': '\uFEFFSELECT 1;\n' }, /UTF-8 BOM/i],
      ['manual BEGIN/COMMIT', { 'm/001_clean_schema.sql': 'BEGIN;\nSELECT 1;\nCOMMIT;\n' }, /manual BEGIN\/COMMIT/i],
      ['CONCURRENTLY DDL', { 'm/001_clean_schema.sql': 'CREATE INDEX CONCURRENTLY idx_bad ON public.t1 (id);\n' }, /CONCURRENTLY/i],
      ['DELETE schema_migrations', { 'm/001_clean_schema.sql': 'DELETE FROM schema_migrations;\n' }, /DELETE FROM schema_migrations/i]
    ];
    for (const [label, files, re] of negCases) {
      await withTempSyntheticRepo('pae-w4-mig-bad-', files, (root) => {
        const res = verifyMigrationsDirectoryParity(path.join(root, 'm'), { checkCanonicalParity: false });
        assert.equal(res.ok, false, `Case "${label}" must fail`);
        assert.ok(res.violations.some((v) => re.test(v)), `Case "${label}" expected ${re}, got: ${res.violations.join('; ')}`);
      });
    }
  });
});

describe('119B. R2-GT-P1-02 — Pulse jsonb_object_agg + CROSS JOIN / Multi-Lateral Ban', () => {
  it('permits isolated CTE jsonb_object_agg and rejects CROSS JOIN, CROSS JOIN LATERAL, multi-LATERAL, comma Cartesian, and cross-file composition', async () => {
    const okAgg = 'export const safePulse = (sql) => sql`WITH agg AS (SELECT jsonb_object_agg(k, v) AS obj FROM t GROUP BY 1) SELECT * FROM agg`;';
    const okCross = 'export const safeCross = (sql) => sql`SELECT * FROM a CROSS JOIN b`;';
    assert.deepEqual(inspectPulseFileSqlHygiene(parseMod(okAgg), okAgg, 'src/modules/pulse/safe-agg.mjs').violations, []);
    assert.deepEqual(inspectPulseFileSqlHygiene(parseMod(okCross), okCross, 'src/modules/pulse/safe-cross.mjs').violations, []);

    const badSnippets = [
      ['CROSS JOIN', 'export const q = (sql) => sql`SELECT jsonb_object_agg(a.k, a.v) FROM a CROSS JOIN b`;'],
      ['CROSS JOIN LATERAL', 'export const q = (sql) => sql`SELECT jsonb_object_agg(a.k, b.v) FROM a CROSS JOIN LATERAL (SELECT 1 AS v) b`;'],
      ['2+ LATERAL', 'export const q = (sql) => sql`SELECT jsonb_object_agg(a.k, b.v) FROM a LEFT JOIN LATERAL (SELECT 1 AS v) b ON true LEFT JOIN LATERAL (SELECT 2 AS w) c ON true`;'],
      ['comma Cartesian', 'export const q = (sql) => sql`SELECT jsonb_object_agg(a.k, b.v) FROM alpha a, beta b`;'],
      ['computed sql[unsafe]', "export const q = (sql) => sql['unsafe']('SELECT jsonb_object_agg(k,v) FROM a CROSS JOIN b');"],
      ['nested tagged template', 'export const q = (sql, wrap) => sql`WITH a AS (SELECT jsonb_object_agg(k,v) FROM t) ${wrap(sql`CROSS JOIN b`)}`;'],
      ['subquery comma Cartesian', 'export const q = (sql) => sql`SELECT jsonb_object_agg(a.k, b.v) FROM (SELECT 1 k) a, (SELECT 2 v) b`;']
    ];
    for (const [label, src] of badSnippets) {
      const { violations } = inspectPulseFileSqlHygiene(parseMod(src), src, 'src/modules/pulse/bad.mjs');
      assert.ok(violations.length > 0, `Pulse SQL ban must reject ${label}`);
    }

    await withTempSyntheticRepo('pae-w4-pulse-dag-', {
      'src/modules/pulse/a.mjs': 'export const buildAgg = (sql) => sql`SELECT jsonb_object_agg(k, v) FROM metrics`;\n',
      'src/modules/pulse/b.mjs': 'import { buildAgg } from "./a.mjs";\nexport const run = (sql) => sql`SELECT * FROM (${buildAgg(sql)}) x CROSS JOIN other_tbl`;\n',
      'src/server.mjs': 'import { run } from "./modules/pulse/b.mjs";\nexport { run };\n'
    }, (root) => {
      const report = verifyAcyclicModuleDag(root, { checkDeadExports: false });
      assert.equal(report.ok, false);
      assert.ok(report.pulseSqlViolations.length > 0, 'DAG gate must catch cross-file Pulse jsonb_object_agg + CROSS JOIN');
    });
  });
});

describe('119C. R2-GT-P1-03 — Hardened Raw/Unsafe/Concat/Double-Encoded JSONB AST Ban', () => {
  it('permits safe jsonbParam & static literals while catching template, sql.unsafe $1, string concat, double-encoding & legacy unwrap', () => {
    const clean = `
      import { jsonbParam } from '../db/jsonb-param.mjs';
      export const ok = (sql, payload) => [
        sql\`SELECT \${jsonbParam(sql, payload)}, '{}'::jsonb\`,
        sql.json([1, 2, 3]),
        sql.unsafe('SELECT $1::int', [42])
      ];
    `;
    assert.deepEqual(inspectRuntimeRawJsonbHygiene(parseMod(clean), clean, 'src/clean.mjs'), []);

    const badCases = [
      ['template ::jsonb', 'export const f = (sql, x) => sql`SELECT ${x}::jsonb`;'],
      ['template CAST AS jsonb', 'export const f = (sql, x) => sql`SELECT CAST(${x} AS jsonb)`;'],
      ['sql.unsafe $1::jsonb', "export const f = (sql, x) => sql.unsafe('SELECT $1::jsonb', [x]);"],
      ['sql.unsafe CAST($1 AS jsonb)', "export const f = (sql, x) => sql.unsafe('SELECT CAST($1 AS jsonb)', [x]);"],
      ['sql.unsafe variable indirection', "export const f = (sql, x) => { const q = 'SELECT $2::jsonb'; return sql.unsafe(q, [1, x]); };"],
      ['string concat + ::jsonb', "export const f = (x) => 'SELECT ' + x + '::jsonb';"],
      ['jsonbParam(JSON.stringify)', 'export const f = (sql, x) => jsonbParam(sql, JSON.stringify(x));'],
      ["jsonbParam(JSON['stringify'])", "export const f = (sql, x) => jsonbParam(sql, JSON['stringify'](x));"],
      ['jsonbParam(var = JSON.stringify)', 'export const f = (sql, x) => { const s = JSON.stringify(x); return jsonbParam(sql, s); };'],
      ['jsonbParam(JSON.stringify || fallback)', "export const f = (sql, x) => { const s = JSON.stringify(x) || '{}'; return jsonbParam(sql, s); };"],
      ['jsonbParam(chained alias)', 'export const f = (sql, x) => { const s1 = JSON.stringify(x); const s2 = s1; return jsonbParam(sql, s2); };'],
      ['jsonbParam(fn alias JSON.stringify)', 'export const f = (sql, x) => { const fn = JSON.stringify; return jsonbParam(sql, fn(x)); };'],
      ['sql.json(JSON.stringify)', 'export const f = (sql, x) => sql.json(JSON.stringify(x));'],
      ['legacy (#>> {})::jsonb', "export const f = (sql) => sql`SELECT (col #>> '{}')::jsonb FROM t`;"]
    ];
    for (const [label, src] of badCases) {
      const v = inspectRuntimeRawJsonbHygiene(parseMod(src), src, 'src/bad.mjs');
      assert.ok(v.length > 0, `JSONB AST ban must reject: ${label}`);
    }
  });
});

describe('119D. R2-GT-P1-04 & R2-GT-P1-05 — DOM XSS Ban & Alpine Static Binding/Catalogs Audit', () => {
  it('blocks every DOM XSS sink variant in UI/shell AST and audits Alpine undefined refs, non-fn calls, duplicate keys, :style collisions & catalogs-first eval', async () => {
    const safeUi = "export const render = (el) => { el.textContent = 'safe'; return '<div x-text=\"title\"></div>'; };";
    assert.deepEqual(inspectRuntimeDomXssHygiene(parseMod(safeUi), 'src/ui/ok.mjs', { checkHtmlAttr: true, code: safeUi }), []);

    const xssSnippets = [
      ['.innerHTML', 'el.innerHTML = v;'],
      ["['innerHTML']", "el['innerHTML'] = v;"],
      ["['inner'+'HTML']", "el['inner' + 'HTML'] = v;"],
      ['.outerHTML', 'el.outerHTML = v;'],
      ['.insertAdjacentHTML', "el.insertAdjacentHTML('beforeend', v);"],
      ['document.write', 'document.write(v);'],
      ["document['writeln']", "document['writeln'](v);"],
      ['Reflect.set innerHTML', "Reflect.set(el, 'innerHTML', v);"],
      ['Reflect.get document.write', "Reflect.get(document, 'write')(v);"],
      ['Object.defineProperty outerHTML', "Object.defineProperty(el, 'outerHTML', { value: v });"],
      ['destructure innerHTML', 'const { innerHTML } = el;'],
      ['destructure document.write', 'const { write } = document; write(v);'],
      ['template x-html', 'const h = `<div x-html="rawHtml"></div>`;']
    ];
    for (const [label, src] of xssSnippets) {
      const v = inspectRuntimeDomXssHygiene(parseScr(src), 'public/shell/bad.js', { checkHtmlAttr: true, code: src });
      assert.ok(v.length > 0, `DOM XSS ban must reject: ${label}`);
    }

    await withTempSyntheticRepo('pae-w4-xss-dag-', {
      'src/ui/bad-view.mjs': 'export const h = () => `<div x-html="payload"></div>`;\n',
      'public/shell/bad-shell.js': "window.bad = (el, v) => { el['inner' + 'HTML'] = v; };\n"
    }, (root) => {
      const rep = verifyAcyclicModuleDag(root, { checkDeadExports: false });
      assert.equal(rep.ok, false);
      assert.ok(rep.domXssViolations.some((v) => v.includes('src/ui/bad-view.mjs')));
      assert.ok(rep.domXssViolations.some((v) => v.includes('public/shell/bad-shell.js')));
    });

    const dupeViolations = inspectClientJsDuplicateKeysAndXss('window.studio = () => ({ count: 1, label: "a", count: 2 });', 'dup.js');
    assert.ok(dupeViolations.some((v) => /duplicate object\/mixin key "count"/i.test(v)));

    const goodHtml = '<div x-data="{ open: false, count: 1, items: [1], save() {} }">' +
      '<button @click="save($event)" x-show="open" :style="{ color: open ? \'red\' : \'blue\' }" x-text="count"></button>' +
      '<template x-for="(it, idx) in items"><span x-text="it + idx"></span></template>' +
      '<span x-text="typeof maybeGlobal !== \'undefined\' ? maybeGlobal : count"></span></div>';
    assert.equal(auditAlpineTemplateHtml({ html: goodHtml, label: 'good' }).ok, true);

    const badAlpineCases = [
      ['undefined identifier', '<div x-data="{ ok: true }"><span x-text="missingProp"></span></div>', /ReferenceError: missingProp/],
      ['calling non-function', '<div x-data="{ count: 5 }"><button @click="count()"></button></div>', /TypeError: count is not a function/],
      ['broken x-effect', '<div x-data="{ a: 1 }" x-effect="ghostFn()"></div>', /ReferenceError: ghostFn/],
      ['x-show + string :style', '<div x-data="{ ok: true }" x-show="ok" :style="\'display:block\'"></div>', /x-show \+ string :style collision/],
      ['x-show.important + string :style', '<div x-data="{ ok: true }" x-show.important="ok" :style="\'display:block\'"></div>', /x-show \+ string :style collision/],
      ['x-show.important undefined', '<div x-data="{ ok: true }" x-show.important="missingVar"></div>', /ReferenceError: missingVar/],
      ['this.missingProp', '<div x-data="{ ok: true }"><span x-text="this.missingProp"></span></div>', /ReferenceError: this\.missingProp/],
      ['x-html directive', '<div x-data="{ raw: \'\' }" x-html="raw"></div>', /forbidden raw HTML injection/],
      ['x-html.ignore modifier', '<div x-data="{ raw: \'\' }" x-html.ignore="raw"></div>', /forbidden raw HTML injection/],
      ['@click innerHTML sink', '<div x-data="{ msg: \'\' }"><button @click="$el.innerHTML = msg"></button></div>', /forbidden DOM XSS sink \.innerHTML/],
      ['x-init document.write sink', '<div x-data="{ msg: \'\' }" x-init="document.write(msg)"></div>', /forbidden DOM XSS sink document\.write/],
      ['x-effect outerHTML sink', '<div x-data="{ msg: \'\' }" x-effect="$refs.box.outerHTML = msg"></div>', /forbidden DOM XSS sink \.outerHTML/],
      ['inline x-data XSS sink', '<div x-data="{ run() { document.write(\'x\'); } }"></div>', /forbidden DOM XSS sink document\.write/],
      ['duplicate x-data key', '<div x-data="{ a: 1, a: 2 }"><span x-text="a"></span></div>', /duplicate object\/mixin key "a"/]
    ];
    for (const [label, html, re] of badAlpineCases) {
      const res = auditAlpineTemplateHtml({ html, label });
      assert.equal(res.ok, false, `Alpine audit must fail for ${label}`);
      assert.ok(res.errors.some((e) => re.test(e)), `Expected ${re} for ${label}, got: ${res.errors.join('; ')}`);
    }

    // Cross-track compatibility: 'catalogs' first + Track A shell globals (PAE, paeIconHref, CustomEvent, dispatchEvent) on inline x-data
    const catalogsOrderCount = verifyAllStudioAlpineTemplates(
      [['synthetic-studio', '<html><body><script src="/assets/js/synth.js"></script><div x-data="synthApp()"><span x-text="catalogTitle"></span></div><div x-data="{ ok: true }"><a :href="PAE.keywordHref(\'x\')"><svg><use :href="paeIconHref(\'star\')"></use></svg></a></div></body></html>']],
      {
        shellCode: 'window.PAE = { keywordHref: (k) => "/keywords/" + k }; window.paeIconHref = (id) => "/vendor/pae-icons.svg#i-" + id; window.dispatchEvent(new CustomEvent("pae:ready"));',
        clientAssets: [
          { name: 'synth', code: 'window.synthApp = () => ({ catalogTitle: window.__PAE_CATALOGS_READY__ ? "ok" : "" }); if (!window.__PAE_CATALOGS_READY__) throw new Error("catalogs not loaded first");' },
          { name: 'catalogs', code: 'window.__PAE_CATALOGS_READY__ = true;' }
        ]
      }
    );
    assert.equal(catalogsOrderCount, 1);
  });
});

describe('119E. R2-GT-P1-06 — Test FS-Bypass Closures, Multi-Line YAML Workflows & Wave-4 Line Caps', () => {
  it('closes globalThis/getBuiltinModule/Reflect/ChainExpression fs bypasses, multi-line workflow bypasses, and Wave-4 418/490 caps', async () => {
    const cleanTest = "import assert from 'node:assert/strict'; assert.equal(process.env.NODE_ENV || 'test', 'test');";
    assert.equal(inspectTestFileAstHygiene(parseMod(cleanTest), cleanTest).hasFsReadViolation, false);

    const bypassSnippets = [
      ["globalThis['process']['getBuiltinModule']", "const fs = globalThis['process']['getBuiltinModule']('node:fs');"],
      ['concat pro+cess & getBuiltin+Module', "const p = globalThis['pro' + 'cess']; const g = p['getBuiltin' + 'Module']; g('node:' + 'fs');"],
      ['Reflect.get(process, getBuiltinModule)', "const fn = Reflect.get(process, 'getBuiltinModule'); fn('node:fs');"],
      ['ChainExpression optional chaining', "const fs = process?.getBuiltinModule?.('node:fs');"],
      ['.bind(process) indirection', "const fn = process.getBuiltinModule.bind(process); fn('node:fs');"],
      ['process.binding', "const fsb = process.binding('fs');"],
      ['destructured globalThis process + _linkedBinding', "const { process: pr } = globalThis; pr._linkedBinding('fs');"],
      ['dynamic concatenated import', "const m = await import('node:' + 'fs');"],
      ['chained createRequire IIFE', "import { createRequire } from 'node:module'; createRequire('file:///x.mjs')('node:fs');"],
      ['getBuiltinModule(node:module)', "process.getBuiltinModule('node:module');"]
    ];
    for (const [label, src] of bypassSnippets) {
      const res = inspectTestFileAstHygiene(parseMod(src), src);
      assert.equal(res.hasFsReadViolation, true, `Test AST hygiene must block bypass: ${label}`);
    }

    const baseSafeWf = [
      'name: Safe',
      'on:',
      '  workflow_dispatch: {}',
      'jobs:',
      '  run:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/setup-node@v4',
      '        with:',
      "          cache: 'npm'",
      '      - uses: actions/cache@v4',
      '        with:',
      '          path: ~/.npm',
      '      - run: echo ok'
    ].join('\n') + '\n';
    const badWfCases = [
      ['multiline if: | secrets', 'if: |\n      secrets.APP_PUBLIC_URL != \'\'', /secrets\.\* cannot be used directly in if:/i],
      ['multiline DB_HOSTNAME: >', 'env:\n      DB_HOSTNAME: >\n        db.hymum.com', /DB_HOSTNAME/i],
      ['YAML 1.2 indent-before-chomp >2-', 'env:\n      DB_HOSTNAME: >2-\n        db.hymum.com', /DB_HOSTNAME/i],
      ['multiline APP_PUBLIC_URL: >', 'env:\n      APP_PUBLIC_URL: >\n        https://app.hymum.com', /APP_PUBLIC_URL/i],
      ['bracket secrets COOKIE_ENCRYPTION_KEY', "env:\n      K: ${{ secrets['COOKIE_ENCRYPTION_KEY'] }}", /COOKIE_ENCRYPTION_KEY/i],
      ['multiline node_modules cache path', '      - uses: actions/cache@v4\n        with:\n          path: |\n            node_modules\n', /redundant cache: 'npm'.*node_modules/i]
    ];
    for (const [label, injection, re] of badWfCases) {
      const wfText = label.includes('node_modules')
        ? baseSafeWf.replace('      - uses: actions/cache@v4\n        with:\n          path: ~/.npm', injection.trimEnd())
        : baseSafeWf.replace('    runs-on: ubuntu-latest', `    runs-on: ubuntu-latest\n    ${injection}`);
      await withTempSyntheticRepo('pae-w4-wf-', { '.github/workflows/bad.yml': wfText }, (root) => {
        assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(root), re, `Workflow gate must reject ${label}`);
      });
    }
    await withTempSyntheticRepo('pae-w4-wf-sched-', {
      '.github/workflows/newborn-hunter.yml': 'name: Newborn\non: [workflow_dispatch, schedule]\njobs:\n  dispatch:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n'
    }, (root) => {
      assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(root), /0 schedule triggers/i);
    });

    await withTempSyntheticRepo('pae-w4-caps-', {
      'src/ok418.mjs': '// ok\n'.repeat(417) + 'export const a = 1;\n',
      'src/over419.mjs': '// over\n'.repeat(418) + 'export const b = 1;\n',
      'tests/ok490.test.mjs': '// ok\n'.repeat(489) + 'export const t = 1;\n',
      'tests/over491.test.mjs': '// over\n'.repeat(490) + 'export const u = 1;\n'
    }, (root) => {
      const defaultRes = inspectRepositoryFileHygiene(root);
      assert.equal(defaultRes.locViolations.length, 2, 'Locked Wave-4 default caps reject 419 prod & 491 test');
      assert.equal(defaultRes.locViolations.some((v) => v.includes('src/ok418.mjs')), false);
      assert.equal(defaultRes.locViolations.some((v) => v.includes('src/over419.mjs') && v.includes('> 418')), true);
      assert.equal(defaultRes.locViolations.some((v) => v.includes('tests/ok490.test.mjs')), false);
      assert.equal(defaultRes.locViolations.some((v) => v.includes('tests/over491.test.mjs') && v.includes('> 490')), true);

      const dagDefault = verifyAcyclicModuleDag(root, { checkDeadExports: false });
      assert.equal(dagDefault.ok, false);
      assert.equal(dagDefault.locViolations.length, 2);

      const customRes = inspectRepositoryFileHygiene(root, { maxProdNewlines: 420, maxTestNewlines: 495 });
      assert.equal(customRes.locViolations.length, 0, 'Explicit custom caps override defaults cleanly');
    });
  });
});

describe('119F. GT-P1-09 — Mock Harness OID-3802 PG16 Fidelity & AsyncLocalStorage Tx Isolation', () => {
  it('enforces Oid3802Param box, PG16 42883/22023 JSONB rules, MOCK_TX_LEAK, MOCK_TX_CLOSED & tx-bridge compatibility', async () => {
    const sql = createMockSql(() => [{ ok: 1 }]);
    const boxed = jsonbParam(sql, [{ id: 1 }]);
    assert.deepEqual([boxed[OID_3802_SYM], boxed.oid, boxed.ownerClient === sql, boxed.serialized], [true, 3802, true, '[{"id":1}]']);

    // Valid OID-3802 array & object calls pass and record paramOids
    await sql`SELECT * FROM jsonb_to_recordset(${jsonbParam(sql, [{ id: 1 }])}) AS x(id int)`;
    await sql`SELECT * FROM jsonb_array_elements_text(${jsonbParam(sql, ['a', 'b'])})`;
    await sql`SELECT jsonb_array_length(${jsonbParam(sql, [1, 2])})`;
    await sql`SELECT * FROM jsonb_to_record(${jsonbParam(sql, { id: 1 })}) AS x(id int)`;
    await sql`SELECT * FROM jsonb_each_text(${jsonbParam(sql, { k: 'v' })})`;
    await sql`SELECT * FROM jsonb_object_keys(${jsonbParam(sql, { k: 'v' })})`;
    assert.equal(sql.calls[0].paramOids[0], 3802);
    assert.equal(sql.calls[0].values[0], '[{"id":1}]');

    // PG16 42883 (raw text instead of OID-3802) & 22023 (double-stringified scalar or shape mismatch)
    await assert.rejects(() => sql`SELECT * FROM jsonb_to_recordset(${'[{"id":1}]'}) AS x(id int)`, (e) => e.code === '42883');
    await assert.rejects(() => sql`SELECT * FROM jsonb_each(${'{"a":1}'})`, (e) => e.code === '42883');
    await assert.rejects(() => sql`SELECT * FROM jsonb_to_recordset(${sql.json(JSON.stringify([{ id: 1 }]))}) AS x(id int)`, (e) => e.code === '22023');
    await assert.rejects(() => sql`SELECT * FROM jsonb_array_elements(${sql.json({ not: 'array' })})`, (e) => e.code === '22023');
    await assert.rejects(() => sql`SELECT * FROM jsonb_object_keys(${sql.json(['not', 'obj'])})`, (e) => e.code === '22023');
    await assert.rejects(() => sql`SELECT * FROM jsonb_to_record(${sql.json(JSON.stringify({ a: 1 }))}) AS x(a int)`, (e) => e.code === '22023');

    // AsyncLocalStorage transaction isolation + tx-bridge compatibility
    attachTransactionBridge(sql);
    let leakedTx = null;
    let leakedSp = null;
    const txRes = await runInTx(sql, async (tx) => {
      assert.notEqual(tx, sql, 'tx client must be distinct from root sql');
      leakedTx = tx;
      await tx`SELECT * FROM jsonb_array_elements(${jsonbParam(tx, [1])})`;
      await assert.rejects(() => sql`SELECT 1`, /\[MOCK_TX_LEAK\]/);
      await assert.rejects(() => sql.begin(async () => {}), /\[MOCK_TX_LEAK\]/);
      await assert.rejects(() => tx`SELECT ${sql.json({ cross: true })}`, /\[MOCK_TX_LEAK\]/);
      await tx.savepoint(async (sp) => {
        leakedSp = sp;
        await sp`SELECT 1`;
      });
      await assert.rejects(() => leakedSp`SELECT 1`, /\[MOCK_TX_CLOSED\]/);
      return 'tx-ok';
    });
    assert.equal(txRes, 'tx-ok');
    await assert.rejects(() => leakedTx`SELECT 1`, /\[MOCK_TX_CLOSED\]/);
    await assert.rejects(() => leakedTx.unsafe('SELECT 1'), /\[MOCK_TX_CLOSED\]/);
    assert.equal((await sql`SELECT 1`)[0].ok, 1, 'Root sql must remain usable after tx settles');
  });
});

describe('119G. GT-SP-01..08 — Pooled Fastify test-app-lifecycle Isolation, Env Reset & Speedup', () => {
  it('pools by immutable plugin signature, resets env/caches/epochs/breakers/lockouts atomically, and speeds up sequential apps', async () => {
    await closeAllPooledTestApps();

    const sigDefault = computeAppPoolSignature({ NODE_ENV: 'test', ENVIRONMENT: 'test' });
    const sigProxy = computeAppPoolSignature({ NODE_ENV: 'test', TRUSTED_PROXY_CIDRS: '10.0.0.0/8' });
    const sigCf = computeAppPoolSignature({ NODE_ENV: 'test', TRUST_CLOUDFLARE_HEADER: '1' });
    const sigDev = computeAppPoolSignature({ NODE_ENV: 'development', ENVIRONMENT: 'development' });
    const sigProd = computeAppPoolSignature({ NODE_ENV: 'production', ENVIRONMENT: 'production' });
    assert.equal(new Set([sigDefault.signature, sigProxy.signature, sigCf.signature, sigDev.signature, sigProd.signature]).size, 5);
    assert.equal(computeAppPoolSignature({ ACTIVITY_NOW_FN: () => 1 }).poolable, false);

    // Atomic env + SQL_CLIENT + cache + epoch + breaker + login-lockout isolation across reused pool entry
    let edgeCalls = 0;
    let firstRawInstance = null;
    await withTestApp({
      sql: createMockSql((q) => (/FROM workspaces w/i.test(q) ? TWO_WORKSPACES_FIXTURE : [])),
      env: { API_SECRET_KEY: 'lease-one-custom-key-0001' }
    }, async (app, lease) => {
      firstRawInstance = lease.app;
      assert.equal((await app.inject({ method: 'GET', url: '/api/workspaces', headers: { 'x-api-key': 'lease-one-custom-key-0001' } })).statusCode, 200);
      assert.equal((await app.inject({ method: 'GET', url: '/api/workspaces', headers: { 'x-api-key': TEST_API_KEY } })).statusCode, 401);
      crossoverCache.set('ws:1:folder:99', { dirty: true });
      pulseMemoryCache.set('ws:1:pulse:all:24h', { dirty: true });
      bumpWorkspaceScopeEpoch(1, 'domains');
      await getCachedOrFetch('ws:1:test-edge-key', async () => ({ n: ++edgeCalls }), 60000);
      await tripPinterestCircuitBreaker({}, 'lease-1-trip', 60, 'www');
      for (let i = 0; i < 5; i++) {
        await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1', payload: { pin: '000000' } });
      }
      assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1', payload: { pin: TEST_SHIELD_PIN } })).statusCode, 429);
    });

    // Lease 2 with default signature MUST reuse same Fastify instance with 100% clean state
    const sql2 = createMockSql((q) => (/FROM workspaces w/i.test(q) ? [{ id: 1, name: 'Lease2', slug: 'default', icon: 'home', is_default: true }] : []));
    const lease2 = await acquireTestApp({ sql: sql2 });
    try {
      assert.equal(lease2.app, firstRawInstance, 'Second sequential lease with identical signature must reuse pooled app');
      assert.equal(crossoverCache.get('ws:1:folder:99'), undefined);
      assert.equal(pulseMemoryCache.get('ws:1:pulse:all:24h'), undefined);
      assert.equal(getWorkspaceScopeEpoch(1, 'domains'), 0);
      assert.equal(await checkPinterestCircuitBreaker({}, 'www'), null);
      await getCachedOrFetch('ws:1:test-edge-key', async () => ({ n: ++edgeCalls }), 60000);
      assert.equal(edgeCalls, 2, 'Edge cache must have been invalidated between leases');
      assert.equal((await lease2.app.inject({ method: 'GET', url: '/api/workspaces', headers: { 'x-api-key': 'lease-one-custom-key-0001' } })).statusCode, 401);
      const wsRes = await lease2.app.inject({ method: 'GET', url: '/api/workspaces', headers: { 'x-api-key': TEST_API_KEY } });
      assert.equal(wsRes.statusCode, 200);
      assert.equal(wsRes.json().workspaces[0].name, 'Lease2');
      const loginRes = await lease2.app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '127.0.0.1', payload: { pin: TEST_SHIELD_PIN } });
      assert.equal(loginRes.statusCode, 200, 'Login rate limiter must be reset between leases');
    } finally {
      await lease2.release();
    }

    // Fresh process.env per lease (no stale baseProcessEnv leak) + taskQueue drain before release
    const prevGh = process.env.GITHUB_TOKEN;
    const prevCustom = process.env.PAE_CUSTOM_FLAG;
    try {
      process.env.GITHUB_TOKEN = 'LEAK_TEST_TOKEN';
      let drainedDone = false;
      await withTestApp({ sql: createMockSql(() => []) }, async (app, lease) => {
        assert.equal(lease.env.GITHUB_TOKEN, 'LEAK_TEST_TOKEN');
        app.taskQueue.add(async () => { await new Promise((r) => setTimeout(r, 40)); drainedDone = true; });
      });
      assert.equal(drainedDone, true, 'release() must drain app.taskQueue before returning');
      delete process.env.GITHUB_TOKEN;
      process.env.PAE_CUSTOM_FLAG = 'FRESH_X';
      await withTestApp({ sql: createMockSql(() => []) }, async (_app, lease) => {
        assert.equal(lease.env.GITHUB_TOKEN, undefined, 'Deleted process.env key must not leak from stale baseProcessEnv');
        assert.equal(lease.env.PAE_CUSTOM_FLAG, 'FRESH_X', 'Newly set process.env key must be visible to reused pooled app');
      });
    } finally {
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevGh;
      if (prevCustom === undefined) delete process.env.PAE_CUSTOM_FLAG; else process.env.PAE_CUSTOM_FLAG = prevCustom;
    }

    // Benchmark speedup: 5 pooled leases vs 3 cold makeTestApp boots
    const tPooled = performance.now();
    for (let i = 0; i < 5; i++) {
      const app = await createPooledTestApp({ sql: createMockSql(() => [{ alive: 1 }]) });
      try { assert.equal((await app.inject({ method: 'GET', url: '/api/health' })).statusCode, 200); }
      finally { await app.close(); }
    }
    const pooledMs = performance.now() - tPooled;
    const tCold = performance.now();
    for (let i = 0; i < 3; i++) {
      const cold = makeTestApp({ sql: createMockSql(() => [{ alive: 1 }]) });
      try { assert.equal((await cold.inject({ method: 'GET', url: '/api/health' })).statusCode, 200); }
      finally { await cold.close(); }
    }
    const coldMs = performance.now() - tCold;
    const statsBeforeClose = getTestAppPoolStats();
    assert.ok(statsBeforeClose.totalReused >= 8, `Expected >=8 pool reuses, got ${statsBeforeClose.totalReused}`);
    assert.ok(pooledMs < coldMs, `Expected 5 pooled (${pooledMs.toFixed(1)}ms) < 3 cold (${coldMs.toFixed(1)}ms)`);

    await closeAllPooledTestApps();
    const statsAfterClose = getTestAppPoolStats();
    assert.deepEqual([statsAfterClose.idleCount, statsAfterClose.activeLeases, statsAfterClose.signatures.length], [0, 0, 0]);
  });
});
