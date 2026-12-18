/**
 * tests/96-verify-live-bare-node-closure.test.mjs
 *
 * Permanent Offline Behavioral Test for Bare-Node Live Read-Only Verification:
 * - Asserts the transitive static ECMAScript module import closure rooted at
 *   `scripts/verify-live-readonly.mjs` contains ZERO bare third-party package
 *   specifiers (no `postgres`, `fastify`, `undici`, etc.) and ZERO `node_modules` edges.
 * - Verifies `inspectStaticImportClosure` and `verifyAcyclicModuleDag` fail closed
 *   when any transitive static or dynamic third-party import is introduced.
 * - Spawns a real child Node process with a strict bare-Node ESM resolve hook
 *   blocking all third-party packages and `node_modules` resolution, proving
 *   `scripts/verify-live-readonly.mjs` links and executes cleanly without installed packages.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { inspectStaticImportClosure, verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import {
  appendStepSummary as matrixAppendStepSummary,
  renderMarkdownTable as matrixRenderMarkdownTable
} from '../scripts/lib/fleet-matrix.mjs';
import {
  appendStepSummary as runnerAppendStepSummary,
  renderMarkdownTable as runnerRenderMarkdownTable
} from '../scripts/lib/fleet-runner.mjs';
import { withTempSyntheticRepo } from './helpers/mock-harness.mjs';

function buildBareNodeImportLoaderDataUrl() {
  const hookSource = [
    "import { isBuiltin } from 'node:module';",
    'export async function resolve(specifier, context, nextResolve) {',
    "  if (specifier.startsWith('node:') || isBuiltin(specifier)) {",
    '    return nextResolve(specifier, context);',
    '  }',
    "  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('file:')) {",
    '    const resolved = await nextResolve(specifier, context);',
    '    const decoded = decodeURIComponent(resolved.url);',
    '    if (/(?:^|\\/)node_modules(?:\\/|$)/i.test(decoded)) {',
    "      const err = new Error('Bare-Node runtime forbids node_modules resolution: ' + specifier);",
    "      err.code = 'ERR_MODULE_NOT_FOUND';",
    '      throw err;',
    '    }',
    '    return resolved;',
    '  }',
    "  const err = new Error('Cannot find package ' + JSON.stringify(specifier) + ' on bare Node runtime');",
    "  err.code = 'ERR_MODULE_NOT_FOUND';",
    '  throw err;',
    '}'
  ].join('\n');
  const hookUrl = `data:text/javascript,${encodeURIComponent(hookSource)}`;
  const regSource = `import { register } from 'node:module'; register(${JSON.stringify(hookUrl)});`;
  return `data:text/javascript,${encodeURIComponent(regSource)}`;
}

describe('96. Bare-Node Post-Deploy Live Read-Only Verifier Import Closure', () => {
  it('transitive static import closure of scripts/verify-live-readonly.mjs contains zero bare third-party specifiers', () => {
    const closure = inspectStaticImportClosure('scripts/verify-live-readonly.mjs', process.cwd());

    assert.equal(closure.ok, true, `Unexpected non-stdlib imports: ${JSON.stringify(closure)}`);
    assert.deepEqual(closure.bareThirdPartySpecifiers, []);
    assert.deepEqual(closure.dynamicThirdPartySpecifiers, []);
    assert.deepEqual(closure.missingRelativeImports, []);

    assert.ok(closure.builtinSpecifiers.length > 0, 'Expected Node stdlib builtins in closure');
    for (const spec of closure.builtinSpecifiers) {
      assert.equal(spec.startsWith('node:'), true, `Builtin specifier should use node: prefix: ${spec}`);
      assert.equal(isBuiltin(spec), true, `Expected valid Node builtin specifier: ${spec}`);
    }

    for (const expectedFile of [
      'scripts/verify-live-readonly.mjs',
      'scripts/lib/fleet-matrix.mjs',
      'scripts/lib/verify-live-evaluators.mjs',
      'scripts/lib/verify-live-v6-evaluators.mjs',
      'scripts/lib/verify-live-v6-parity.mjs',
      'src/utils.mjs'
    ]) {
      assert.ok(closure.visitedFiles.includes(expectedFile), `Expected ${expectedFile} in static closure`);
    }

    for (const forbiddenFile of [
      'scripts/lib/fleet-runner.mjs',
      'scripts/lib/fleet-lease-and-http.mjs',
      'src/db/client.mjs',
      'src/lib/net-guard.mjs'
    ]) {
      assert.equal(
        closure.visitedFiles.includes(forbiddenFile),
        false,
        `Third-party-dependent module must be severed from live verifier closure: ${forbiddenFile}`
      );
    }

    const dagReport = verifyAcyclicModuleDag(process.cwd());
    assert.equal(dagReport.ok, true, `DAG gate failed: ${JSON.stringify(dagReport.liveVerifierThirdPartyImports)}`);
    assert.deepEqual(dagReport.liveVerifierThirdPartyImports, []);
  });

  it('fails closed when any transitive static, re-export, dynamic, or node_modules third-party edge is introduced', async () => {
    await withTempSyntheticRepo('pae-bare-closure-neg-', {
      'scripts/verify-live-readonly.mjs': [
        "import { runHelper } from './lib/helper.mjs';",
        'export function main() { return runHelper(); }',
        ''
      ].join('\n'),
      'scripts/lib/helper.mjs': [
        "import postgres from 'postgres';",
        "export { default as fastify } from 'fastify';",
        'export async function runHelper() {',
        "  const u = await import('undici');",
        '  return [postgres, u];',
        '}',
        ''
      ].join('\n'),
      'tests/ref.test.mjs': [
        "import { main } from '../scripts/verify-live-readonly.mjs';",
        "import { fastify } from '../scripts/lib/helper.mjs';",
        'void main; void fastify;',
        ''
      ].join('\n')
    }, (rootDir) => {
      const closure = inspectStaticImportClosure('scripts/verify-live-readonly.mjs', rootDir);
      assert.equal(closure.ok, false);
      assert.deepEqual(
        closure.bareThirdPartySpecifiers.map((e) => e.specifier).sort(),
        ['fastify', 'postgres']
      );
      assert.deepEqual(
        closure.dynamicThirdPartySpecifiers.map((e) => e.specifier),
        ['undici']
      );

      const dagReport = verifyAcyclicModuleDag(rootDir);
      assert.equal(dagReport.ok, false);
      assert.ok(dagReport.liveVerifierThirdPartyImports.some((v) => v.includes('postgres')));
      assert.ok(dagReport.liveVerifierThirdPartyImports.some((v) => v.includes('fastify')));
      assert.ok(dagReport.liveVerifierThirdPartyImports.some((v) => v.includes('undici')));
    });

    await withTempSyntheticRepo('pae-bare-closure-nm-', {
      'scripts/verify-live-readonly.mjs': "import '../node_modules/postgres/index.js';\n"
    }, (rootDir) => {
      const closure = inspectStaticImportClosure('scripts/verify-live-readonly.mjs', rootDir);
      assert.equal(closure.ok, false);
      assert.equal(closure.bareThirdPartySpecifiers.length, 1);
      assert.ok(closure.bareThirdPartySpecifiers[0].specifier.includes('node_modules'));
    });
  });

  it('links and executes scripts/verify-live-readonly.mjs cleanly on a bare Node runtime without installed packages', () => {
    const loaderUrl = buildBareNodeImportLoaderDataUrl();
    const verifierUrl = pathToFileURL(path.resolve(process.cwd(), 'scripts/verify-live-readonly.mjs')).href;
    const evaluatorsUrl = pathToFileURL(path.resolve(process.cwd(), 'scripts/lib/verify-live-evaluators.mjs')).href;
    const fleetRunnerUrl = pathToFileURL(path.resolve(process.cwd(), 'scripts/lib/fleet-runner.mjs')).href;

    // 1. Static link & pure evaluation inside bare-Node subprocess (zero third-party resolution permitted)
    const linkEvalScript = [
      `import { runLiveReadOnlyVerification, shaMatches } from ${JSON.stringify(verifierUrl)};`,
      `import { formatMarkdownSummary } from ${JSON.stringify(evaluatorsUrl)};`,
      'const md = formatMarkdownSummary({',
      "  allPassed: true, target: 'http://127.0.0.1:0', timestamp: '2026-12-14T00:00:00.000Z',",
      "  commit: 'abcdef1', workspacesChecked: [1], checks: [{ name: 'health', pass: true, detail: 'HTTP 200' }]",
      '});',
      'console.log(JSON.stringify({',
      "  hasRunner: typeof runLiveReadOnlyVerification === 'function',",
      "  shaOk: shaMatches('abcdef1234567', 'abcdef1'),",
      "  hasTable: md.includes('| Check | Status | Details |') && md.includes('| health | PASS | HTTP 200 |')",
      '}));'
    ].join('\n');

    const linkRes = spawnSync(
      process.execPath,
      ['--import', loaderUrl, '--input-type=module', '-e', linkEvalScript],
      { encoding: 'utf8', cwd: process.cwd() }
    );
    assert.equal(linkRes.status, 0, `Bare-Node ESM link failed:\nstdout=${linkRes.stdout}\nstderr=${linkRes.stderr}`);
    const parsed = JSON.parse(linkRes.stdout.trim());
    assert.deepEqual(parsed, { hasRunner: true, shaOk: true, hasTable: true });

    // 2. Direct CLI invocation reaches fail-closed API_SECRET_KEY check (not ERR_MODULE_NOT_FOUND)
    const cliRes = spawnSync(
      process.execPath,
      ['--import', loaderUrl, 'scripts/verify-live-readonly.mjs'],
      { encoding: 'utf8', cwd: process.cwd(), env: { ...process.env, API_SECRET_KEY: '' } }
    );
    assert.equal(cliRes.status, 1);
    assert.doesNotMatch(cliRes.stderr, /ERR_MODULE_NOT_FOUND|Cannot find package|Cannot find module/i);
    assert.match(cliRes.stderr, /API_SECRET_KEY environment variable is required/i);

    // 3. Negative proof: bare-Node resolve hook genuinely rejects modules depending on postgres/undici
    const negRes = spawnSync(
      process.execPath,
      ['--import', loaderUrl, '--input-type=module', '-e', `import ${JSON.stringify(fleetRunnerUrl)};`],
      { encoding: 'utf8', cwd: process.cwd() }
    );
    assert.notEqual(negRes.status, 0, 'Bare-Node hook must reject modules with third-party package imports');
    assert.match(negRes.stderr, /ERR_MODULE_NOT_FOUND/);
    assert.match(negRes.stderr, /postgres|undici/i);
  });

  it('preserves renderMarkdownTable and appendStepSummary identity across fleet-matrix.mjs and fleet-runner.mjs', () => {
    assert.equal(runnerRenderMarkdownTable, matrixRenderMarkdownTable);
    assert.equal(runnerAppendStepSummary, matrixAppendStepSummary);
    const md = matrixRenderMarkdownTable(['Col A', 'Col B', 'Col C'], [['1', '2', '3']], ['left', 'center', 'right']);
    assert.equal(
      md,
      '| Col A | Col B | Col C |\n| :--- | :---: | ---: |\n| 1 | 2 | 3 |\n'
    );
  });
});
