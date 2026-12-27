/**
 * tests/helpers/t01-db-patch-dag-tests.mjs
 *
 * Suite 01: patchPostgresFiles idempotency and verifyAcyclicModuleDag behavioral tests.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { patchPostgresFiles } from '../../scripts/patch-postgres.mjs';
import { verifyAcyclicModuleDag } from '../../scripts/check-module-dag.mjs';
import { readTempFileText, withTempSyntheticRepo } from './mock-harness.mjs';

export async function runPatchPostgresIdempotencyTests() {
  const syntheticConnectionJs = [
    'function createHarness({ socket, options, b, Errors, error, idleTimer, lifeTimer, connectTimer, data, connected }) {',
    '  let chunk = Buffer.from("x")',
    '  let nextWriteTimer = null',
    '  let incoming = null',
    '  let remaining = 0',
    '  let incomings = null',
    '  function nextWrite(fn) {',
    '    const x = socket.write(chunk, fn)',
    '    nextWriteTimer !== null && clearImmediate(nextWriteTimer)',
    '    chunk = nextWriteTimer = null',
    '    return x',
    '  }',
    '  async function closed(hadError) {',
    '    incoming = Buffer.alloc(0)',
    '    remaining = 0',
    '    incomings = null',
    '    clearImmediate(nextWriteTimer)',
    "    socket.removeListener('data', data)",
    "    socket.removeListener('connect', connected)",
    '    idleTimer.cancel()',
    '    lifeTimer.cancel()',
    '    connectTimer.cancel()',
    '',
    '    socket.removeAllListeners()',
    '    socket = null',
    '  }',
    "  function Bind(parameters, types, statement = '', portal = '') {",
    '    let prev',
    '      , type',
    '',
    '    b().B().str(portal + b.N).str(statement + b.N).i16(0).i16(parameters.length)',
    '',
    '    parameters.forEach((x, i) => {',
    '      if (x === null)',
    '        return b.i32(0xFFFFFFFF)',
    '',
    '      type = types[i]',
    '      parameters[i] = x = type in options.serializers',
    '        ? options.serializers[type](x)',
    "        : '' + x",
    '',
    '      prev = b.i',
    '      b.inc(4).str(x).i32(b.i - prev - 4, prev)',
    '    })',
    '',
    '    b.i16(0)',
    '',
    '    return b.end()',
    '  }',
    '  return { nextWrite, closed, Bind }',
    '}',
    'createHarness'
  ].join('\n');

  const syntheticIndexJs = [
    'async function scope(sql, name, uncaughtError, PostgresError) {',
    '  try {',
    '    return await Promise.resolve(1)',
    '      } catch (e) {',
    '        await (name',
    '          ? sql`rollback to ${ sql(name) }`',
    '          : sql`rollback`',
    '        )',
    "        throw e instanceof PostgresError && e.code === '25P02' && uncaughtError || e",
    '      }',
    '}'
  ].join('\n');

  await withTempSyntheticRepo('pae-patch-pg-', {
    'node_modules/postgres/package.json': JSON.stringify({ name: 'postgres', version: '3.4.9' }),
    'node_modules/postgres/src/connection.js': syntheticConnectionJs,
    'node_modules/postgres/src/index.js': syntheticIndexJs
  }, async (rootDir) => {
    // Strict read-only --check mode fails before patching without mutating files on disk
    const preCheck = patchPostgresFiles(rootDir, { check: true });
    assert.equal(preCheck.ok, false);
    assert.equal(preCheck.nextWrite, 'unpatched');
    assert.equal(preCheck.closed, 'unpatched');
    assert.equal(preCheck.bindNonMutating, 'unpatched');
    assert.equal(preCheck.rollback, 'unpatched');
    assert.equal(
      await readTempFileText(path.join(rootDir, 'node_modules', 'postgres', 'src', 'connection.js')),
      syntheticConnectionJs,
      '--check mode must remain strictly read-only'
    );

    const first = patchPostgresFiles(rootDir);
    assert.equal(first.ok, true);
    assert.equal(first.version, '3.4.9');
    assert.equal(first.nextWrite, 'patched');
    assert.equal(first.closed, 'patched');
    assert.equal(first.bindNonMutating, 'patched');
    assert.equal(first.rollback, 'patched');

    // Execute the patched Bind() twice on the SAME parameters array to simulate prepared-statement retry
    const patchedConnSrc = await readTempFileText(path.join(rootDir, 'node_modules', 'postgres', 'src', 'connection.js'));
    const createHarness = vm.runInNewContext(patchedConnSrc, {
      Buffer,
      clearImmediate
    });

    const recordedPayloads = [];
    let currentStrings = [];
    const b = () => {
      currentStrings = [];
      return b;
    };
    b.N = '\0';
    b.i = 0;
    b.B = () => b;
    b.i16 = () => b;
    b.i32 = () => b;
    b.inc = () => b;
    b.str = (s) => {
      currentStrings.push(s);
      b.i += String(s).length;
      return b;
    };
    b.end = () => {
      const snapshot = currentStrings.slice();
      recordedPayloads.push(snapshot);
      return snapshot;
    };

    const errorsSeen = [];
    const harness = createHarness({
      socket: null,
      options: { serializers: { 3802: (v) => JSON.stringify(v) } },
      b,
      Errors: { connection: (code) => Object.assign(new Error(code), { code }) },
      error: (err) => errorsSeen.push(err),
      idleTimer: { cancel() {} },
      lifeTimer: { cancel() {} },
      connectTimer: { cancel() {} },
      data: () => {},
      connected: () => {}
    });

    const params = [{ a: 1 }, 'true', '900000000000000001', null];
    const types = [3802, 3802, 3802, 3802];
    const pass1 = harness.Bind(params, types);
    assert.deepEqual(params, [{ a: 1 }, 'true', '900000000000000001', null], 'Bind must NOT mutate parameters[i] in-place');
    const pass2 = harness.Bind(params, types);
    assert.deepEqual(pass1, ['\0', '\0', '{"a":1}', '"true"', '"900000000000000001"']);
    assert.deepEqual(pass2, pass1, 'Retry Bind() must produce identical single-encoded JSONB wire bytes');
    assert.equal(recordedPayloads.length, 2);

    // Guarded nextWrite rejects cleanly when socket is null instead of throwing TypeError
    assert.equal(harness.nextWrite(), false);
    assert.equal(errorsSeen.length, 1);
    assert.equal(errorsSeen[0].code, 'CONNECTION_CLOSED');

    // Second patch pass is strictly idempotent across all 4 patches
    const second = patchPostgresFiles(rootDir);
    assert.equal(second.ok, true);
    assert.equal(second.nextWrite, 'already_patched');
    assert.equal(second.closed, 'already_patched');
    assert.equal(second.bindNonMutating, 'already_patched');
    assert.equal(second.rollback, 'already_patched');

    // Strict read-only --check mode passes once all 4 markers are verified
    const postCheck = patchPostgresFiles(rootDir, { check: true });
    assert.equal(postCheck.ok, true);
    assert.equal(postCheck.nextWrite, 'already_patched');
    assert.equal(postCheck.closed, 'already_patched');
    assert.equal(postCheck.bindNonMutating, 'already_patched');
    assert.equal(postCheck.rollback, 'already_patched');
  });
}

export async function runVerifyAcyclicDagGuardTests() {
  await withTempSyntheticRepo('pae-dag-clean-', {
    'src/server.mjs': "import { runClean } from './clean.mjs';\nexport const serverTag = runClean;\n",
    'src/clean.mjs': [
      'export function runClean(sql, val) {',
      "  return sql`SELECT COALESCE(metadata, '{}'::jsonb), COALESCE(tags, '[]'::jsonb), ${val}`;",
      '}',
      'export function resetCleanForTest() {}'
    ].join('\n'),
    'src/worker-used.mjs': 'export function edgeHelper() { return 1; }\n',
    'scripts/worker.mjs': [
      "import { runClean } from '../src/clean.mjs';",
      'export function exec(sql) {',
      "  const q = sql`SELECT LOWER(elem #>> '{}') FROM jsonb_array_elements('[]'::jsonb) AS elem`;",
      '  return [runClean(sql, { a: 1 }), q];',
      '}'
    ].join('\n'),
    'scripts/instabox/cli.mjs': 'export function runInstaboxCli() { return 0; }\n',
    'workers/wake-shield/src/index.mjs': [
      "import { edgeHelper } from '../../../src/worker-used.mjs';",
      'export default { fetch() { return edgeHelper(); } };',
      'export class HibernationGuard {}'
    ].join('\n'),
    'tests/worker.test.mjs': "import { exec } from '../scripts/worker.mjs';\nimport { resetCleanForTest } from '../src/clean.mjs';\nvoid [exec, resetCleanForTest];\n"
  }, async (rootDir) => {
    const report = verifyAcyclicModuleDag(rootDir);
    assert.equal(report.ok, true);
    assert.deepEqual(report.rawJsonbViolations, []);
    assert.equal(report.totalDeadExportCount, 0);
  });

  await withTempSyntheticRepo('pae-dag-strict-dead-', {
    'src/test-only-helper.mjs': 'export function onlyImportedInTest() { return 1; }\n',
    'scripts/lib/dead-helper.mjs': 'export function unusedLibExport() { return 2; }\n',
    '.github/actions/setup-db-bridge/helper.mjs': 'export const unusedActionConst = 3;\n',
    'tests/dead-usage.test.mjs': [
      "import { onlyImportedInTest } from '../src/test-only-helper.mjs';",
      "import { unusedLibExport } from '../scripts/lib/dead-helper.mjs';",
      'void [onlyImportedInTest, unusedLibExport];'
    ].join('\n')
  }, async (rootDir) => {
    const report = verifyAcyclicModuleDag(rootDir);
    assert.equal(report.ok, false);
    assert.equal(report.totalDeadExportCount, 3);
    assert.ok(report.deadExports.some((e) => e.file === 'src/test-only-helper.mjs' && e.exports.includes('onlyImportedInTest')));
    assert.ok(report.deadExports.some((e) => e.file === 'scripts/lib/dead-helper.mjs' && e.exports.includes('unusedLibExport')));
    assert.ok(report.deadExports.some((e) => e.file === '.github/actions/setup-db-bridge/helper.mjs' && e.exports.includes('unusedActionConst')));
  });

  await withTempSyntheticRepo('pae-dag-bad-', {
    'src/bad.mjs': [
      'export function badWrite(sql, x) {',
      '  return sql`INSERT INTO t (meta) VALUES (${JSON.stringify(x)}::jsonb)`;',
      '}',
      'export function badRead(sql) {',
      "  return sql`SELECT ((metadata #>> '{}')::jsonb)->>'status' FROM t`;",
      '}'
    ].join('\n'),
    'scripts/bad-job.mjs': [
      "import { badWrite, badRead } from '../src/bad.mjs';",
      'export function run(sql, payload) {',
      '  const a = sql`SELECT * FROM jsonb_to_recordset(${payload}::jsonb) AS u(id int)`;',
      "  const b = sql`SELECT (metadata #>> '{}')::jsonb FROM t`;",
      '  return [badWrite(sql, payload), badRead(sql), a, b];',
      '}'
    ].join('\n')
  }, async (rootDir) => {
    const report = verifyAcyclicModuleDag(rootDir);
    assert.equal(report.ok, false);
    assert.equal(report.rawJsonbViolations.length, 4);
    assert.ok(report.rawJsonbViolations.some((v) => v.startsWith('src/bad.mjs:2')));
    assert.ok(report.rawJsonbViolations.some((v) => v.startsWith('src/bad.mjs:5')));
    assert.ok(report.rawJsonbViolations.some((v) => v.startsWith('scripts/bad-job.mjs:3')));
    assert.ok(report.rawJsonbViolations.some((v) => v.startsWith('scripts/bad-job.mjs:4')));
  });
}
