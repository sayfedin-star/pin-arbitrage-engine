/**
 * tests/helpers/phase4c-bundle-hygiene-audit.mjs
 *
 * Acorn AST + V5 Calm Slate hygiene audit across ALL 10 extracted client bundles,
 * `PAE_SHELL_TEXT`, and all 16 rendered SSR HTML views:
 * - Exact 10 registered client bundles (`clientAssetCount === 10`)
 * - `0` `x-html`, `0` `bg-black/`, `0` `#000000`, `0` `#070d18`, `0` `'Inter'`, `0` raw Unicode emojis
 * - `0` mixin object key collisions (inline ObjectExpression + Object.assign / spread literals)
 * - `0` template-literal backslash-eaten regexes (e.g. `\b` -> `\x08` in regex literals / RegExp())
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as acorn from 'acorn';

import { CLIENT_JS_ASSET_NAMES, listClientJsAssets } from '../../src/ui/client-assets.mjs';
import { PAE_SHELL_TEXT } from '../../src/ui/shell-asset.mjs';
import { getDashboardHtml } from '../../src/ui/dashboard/index.mjs';
import { getKeywordsPageHtml } from '../../src/ui/keywords/index.mjs';
import { getPinDetailPageHtml } from '../../src/ui/pin-details/index.mjs';
import { getCampaignFoldersPageHtml } from '../../src/ui/folders/index.mjs';
import { getDomainsPageHtml } from '../../src/ui/domains/index.mjs';
import { getNewbornPageHtml } from '../../src/ui/newborn/index.mjs';
import { getRadarPageHtml } from '../../src/ui/radar/index.mjs';
import { getWatchlistPageHtml } from '../../src/ui/watchlist/index.mjs';
import { getSettingsPageHtml } from '../../src/ui/settings/index.mjs';
import { getLoginPageHtml } from '../../src/ui/login/index.mjs';
import {
  assertNoXShowStringStyleCollisions,
  assertPhase4BV5HtmlHygiene
} from './ui-shell-alpine-audit.mjs';

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const EATEN_REGEX_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const val of Object.values(node)) {
    if (Array.isArray(val)) {
      for (const child of val) walkAst(child, visit);
    } else if (val && typeof val.type === 'string') {
      walkAst(val, visit);
    }
  }
}

function getPropertyKeyName(prop) {
  if (!prop || prop.type !== 'Property' || prop.computed) return null;
  if (prop.key?.type === 'Identifier') return prop.key.name;
  if (prop.key?.type === 'Literal') return String(prop.key.value);
  return null;
}

function collectObjectLiteralKeys(objNode, outMap, dupList) {
  if (!objNode || objNode.type !== 'ObjectExpression') return;
  for (const prop of objNode.properties) {
    if (prop.type === 'SpreadElement' && prop.argument?.type === 'ObjectExpression') {
      collectObjectLiteralKeys(prop.argument, outMap, dupList);
      continue;
    }
    const key = getPropertyKeyName(prop);
    if (key === null) continue;
    const prev = outMap.get(key);
    if (prev) {
      const isGetSetPair = (prev === 'get' && prop.kind === 'set') || (prev === 'set' && prop.kind === 'get');
      if (!isGetSetPair) {
        dupList.push(`${key}@L${prop.loc?.start?.line || '?'}`);
      }
    } else {
      outMap.set(key, prop.kind);
    }
  }
}

export function inspectBundleAstHygiene(code, label) {
  new vm.Script(code, { filename: `${label}.js` });
  const ast = acorn.parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'script',
    locations: true
  });

  const duplicateKeys = [];
  const eatenRegexes = [];
  const localConstObjects = new Map();

  walkAst(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init?.type === 'ObjectExpression') {
      localConstObjects.set(node.id.name, node.init);
    }
  });

  walkAst(ast, (node) => {
    if (node.type === 'ObjectExpression') {
      const seen = new Map();
      for (const prop of node.properties) {
        if (prop.type === 'SpreadElement') {
          const targetObj = prop.argument?.type === 'ObjectExpression'
            ? prop.argument
            : (prop.argument?.type === 'Identifier' ? localConstObjects.get(prop.argument.name) : null);
          if (targetObj) collectObjectLiteralKeys(targetObj, seen, duplicateKeys);
          continue;
        }
        const key = getPropertyKeyName(prop);
        if (key === null) continue;
        const prev = seen.get(key);
        if (prev) {
          const isGetSetPair = (prev === 'get' && prop.kind === 'set') || (prev === 'set' && prop.kind === 'get');
          if (!isGetSetPair) {
            duplicateKeys.push(`${key}@L${prop.loc?.start?.line || '?'}`);
          }
        } else {
          seen.set(key, prop.kind);
        }
      }
    }

    if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'MemberExpression' &&
      node.callee.object?.name === 'Object' &&
      node.callee.property?.name === 'assign' &&
      node.arguments.length >= 2
    ) {
      const seen = new Map();
      for (const arg of node.arguments) {
        const targetObj = arg?.type === 'ObjectExpression'
          ? arg
          : (arg?.type === 'Identifier' ? localConstObjects.get(arg.name) : null);
        if (targetObj) collectObjectLiteralKeys(targetObj, seen, duplicateKeys);
      }
    }

    if (node.type === 'Literal' && node.regex && EATEN_REGEX_CTRL_RE.test(node.regex.pattern)) {
      eatenRegexes.push(`/${JSON.stringify(node.regex.pattern)}/${node.regex.flags}@L${node.loc?.start?.line || '?'}`);
    }
    if (
      node.type === 'NewExpression' &&
      node.callee?.type === 'Identifier' &&
      node.callee.name === 'RegExp' &&
      node.arguments[0]?.type === 'Literal' &&
      typeof node.arguments[0].value === 'string' &&
      EATEN_REGEX_CTRL_RE.test(node.arguments[0].value)
    ) {
      eatenRegexes.push(`new RegExp(${JSON.stringify(node.arguments[0].value)})@L${node.loc?.start?.line || '?'}`);
    }
  });

  return { duplicateKeys, eatenRegexes };
}

export function runPhase4CBundleAndSsrHygieneAudits() {
  // 1. Exact 10 client JS asset bundles registered
  assert.equal(CLIENT_JS_ASSET_NAMES.length, 10, 'Expected strictly 10 registered client JS asset names');
  const assets = listClientJsAssets();
  assert.equal(assets.length, 10, 'Expected strictly 10 built client JS assets');

  // 2. Self-verify negative AST & x-show/:style collision probes (zero disk reads)
  const dupProbe = inspectBundleAstHygiene('function f(){ return { a: 1, b: 2, a: 3 }; }', 'dup-probe');
  assert.ok(dupProbe.duplicateKeys.length >= 1, 'AST detector must catch duplicate mixin object keys');
  const regexProbe = inspectBundleAstHygiene('const r = /\x08w/g;', 'regex-probe');
  assert.ok(regexProbe.eatenRegexes.length >= 1, 'AST detector must catch backslash-eaten regexes');
  assert.throws(
    () => assertNoXShowStringStyleCollisions('<div x-show="open" :style="\'left:\' + x + \'px\'"></div>', 'probe-xshow-str'),
    /Same-element x-show \+ string :style collision detected/,
    'Same-element x-show + string :style must fail CI unconditionally'
  );
  assert.throws(
    () => assertNoXShowStringStyleCollisions('<div x-show="annotationPopover.open" x-bind:style="\'left:\' + annotationPopover.x + \'px\'"></div>', 'probe-xshow-xbind'),
    /Same-element x-show \+ string :style collision detected/,
    'No legacy annotationPopover or x-bind:style exemption may bypass the x-show collision ban'
  );
  assert.doesNotThrow(
    () => assertNoXShowStringStyleCollisions('<div x-show="open" :style="{ left: x + \'px\' }"></div>', 'probe-xshow-obj'),
    'Same-element x-show + ObjectExpression :style must pass'
  );
  assert.doesNotThrow(
    () => assertNoXShowStringStyleCollisions('<template x-if="open"><div :style="\'left:\' + x + \'px\'"></div></template>', 'probe-xif-str'),
    'Separate <template x-if> + string :style child must pass'
  );

  // 3. Audit all 10 client bundles + PAE_SHELL_TEXT
  const bundles = [['pae-shell', PAE_SHELL_TEXT], ...assets.map((a) => [a.name, a.code])];
  for (const [label, code] of bundles) {
    assert.equal(typeof code, 'string', `[${label}] bundle must be a string`);
    assert.ok(code.length > 50, `[${label}] bundle must be non-empty`);
    assert.equal(/<\/?script\b/i.test(code), false, `[${label}] must not contain <script> wrappers`);
    assert.equal(/\bx-html\b/i.test(code), false, `[${label}] must contain 0 occurrences of x-html`);
    assert.equal(/\bbg-black(?:\/|\b)/.test(code), false, `[${label}] must contain 0 occurrences of bg-black`);
    assert.equal(/#000000\b/i.test(code), false, `[${label}] must contain 0 occurrences of #000000`);
    assert.equal(/#070d18\b/i.test(code), false, `[${label}] must contain 0 occurrences of #070d18`);
    assert.equal(/['"]Inter['"]|family=Inter\b/i.test(code), false, `[${label}] must contain 0 occurrences of Inter font`);
    assert.equal(EMOJI_RE.test(code), false, `[${label}] must contain 0 raw Unicode emojis`);

    const { duplicateKeys, eatenRegexes } = inspectBundleAstHygiene(code, label);
    assert.deepEqual(duplicateKeys, [], `[${label}] must have 0 mixin object key collisions`);
    assert.deepEqual(eatenRegexes, [], `[${label}] must have 0 template-literal backslash-eaten regexes`);
  }

  // 4. Audit ALL 16 rendered SSR views for V5 Calm Slate monochrome & hygiene parity
  const allSsrViews = [
    ['dashboard-ui', getDashboardHtml('test_folder_123')],
    ['keywords-ui', getKeywordsPageHtml()],
    ['keywords-ui (folder-scoped)', getKeywordsPageHtml('', '', 'test_folder_123')],
    ['pin-details-ui', getPinDetailPageHtml('1098245059167667976')],
    ['campaign-folders-ui', getCampaignFoldersPageHtml()],
    ['campaign-folders-ui (taxonomy)', getCampaignFoldersPageHtml('test_folder_123', 'taxonomy')],
    ['campaign-folders-ui (settings)', getCampaignFoldersPageHtml('test_folder_123', 'settings')],
    ['domains-ui', getDomainsPageHtml('example.com')],
    ['newborn-ui', getNewbornPageHtml()],
    ['newborn-ui (folder-scoped)', getNewbornPageHtml('test_folder_123')],
    ['newborn-ui (settings)', getNewbornPageHtml('', 'settings')],
    ['radar-ui', getRadarPageHtml()],
    ['radar-ui (folder-scoped)', getRadarPageHtml('pulse', 'test_folder_123')],
    ['watchlist-ui', getWatchlistPageHtml()],
    ['settings-ui', getSettingsPageHtml()],
    ['login-ui', getLoginPageHtml()]
  ];
  assert.equal(allSsrViews.length, 16, 'Expected strictly 16 active rendered SSR views');
  assertPhase4BV5HtmlHygiene(allSsrViews);
  for (const [label, html] of allSsrViews) {
    assert.equal(/#070d18\b/i.test(html), false, `[${label}] must contain 0 off-palette #070d18 hex references`);
    assert.equal(/Native VPS PostgreSQL SSOT/i.test(html), false, `[${label}] must contain 0 Native VPS PostgreSQL SSOT jargon`);
    assert.equal(/GHA 20-Runner/i.test(html), false, `[${label}] must contain 0 GHA 20-Runner jargon`);
    assert.ok(html.includes('id="main-content"'), `[${label}] must include id="main-content" target`);
    if (label !== 'login-ui') {
      assert.ok(html.includes('href="#main-content"'), `[${label}] must include #main-content skip link`);
    }
  }

  // 5. Phase 4C Stage 2 visual/WCAG/lifecycle regressions
  const creatorsRootHtml = getDashboardHtml('');
  assert.ok(/data-nav-key="creators"\s+aria-current="page"/.test(creatorsRootHtml), 'GET /creators must highlight activeNav="creators"');
  assert.equal(/fill="white"\s+stroke="#0f172a"/.test(creatorsRootHtml), false, 'Account Studio chart dots must use dark-mode-aware classes');
  assert.ok(creatorsRootHtml.includes('bg-white dark:bg-slate-900 border-2 border-slate-900 dark:border-slate-100'), 'Account Studio chart dots must adapt background and border in dark mode');
  assert.equal(/stroke="#94a3b8"/.test(getKeywordsPageHtml()), false, 'Keywords Repins SVG stroke must meet WCAG 1.4.11 >= 3:1 light contrast');
  assert.ok(getKeywordsPageHtml().includes('stroke-slate-500 dark:stroke-slate-400'), 'Keywords Repins SVG must use stroke-slate-500 dark:stroke-slate-400');

  const loginHtml = getLoginPageHtml();
  assert.equal(/#E11D48|#BE123C|#FFF1F2|#FECDD3|#9F1239|#09090B|#121215|#18181B|#27272A|\brose-|>V4</i.test(loginHtml), false, '/login must be 100% Calm Slate V5');
  assert.ok(loginHtml.includes('>V5<'), '/login badge must read V5');

  assert.equal(/x-data="radarApp\(\)"[^>]*x-init="init\(\)"/.test(getRadarPageHtml()), false, '/radar must not duplicate Alpine auto-init via x-init="init()"');
  assert.equal(/x-data="watchlistApp\(\)"[^>]*x-init="init\(\)"/.test(getWatchlistPageHtml()), false, '/watchlist must not duplicate Alpine auto-init via x-init="init()"');
  assert.equal(/\bSSOT\b/.test(assets.find((a) => a.name === 'newborn')?.code || ''), false, 'newborn bundle must contain 0 SSOT comment leaks');
}
