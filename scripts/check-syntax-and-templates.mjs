#!/usr/bin/env node

/**
 * scripts/check-syntax-and-templates.mjs
 *
 * Unified Fast Offline Static Verifier (`<= 418 NL`, Zero DB, Zero Network):
 * 1. Parses 100% of `.mjs` files across `src/`, `scripts/`, `workers/`, `.github/actions/`, and `tests/` via Acorn.
 * 2. Validates `public/pae-shell.js`, `public/shell/*.js`, and extracted client JS assets (10 or 11 with `'catalogs'`)
 *    via `vm.Script` + Acorn + duplicate-key & DOM XSS ban (`R2-GT-P1-04`, `R2-GT-P1-05`).
 * 3. Renders all SSR studio views (including `/domains` & `/domains/:domain`), audits `<script>`, `<main>`/`<div>`
 *    balance, `<template x-if>` single-root nesting, Campaign Folders hierarchy, Alpine bindings & handlers (`ui-alpine-static-check.mjs`),
 *    and GitHub workflow vault/dual-mode hygiene (`workflow-hygiene-check.mjs`).
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';

import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { getCampaignFoldersPageHtml, getCampaignSettingsPageHtml } from '../src/ui/folders/index.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { getNewbornPageHtml } from '../src/ui/newborn/index.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { getWatchlistPageHtml } from '../src/ui/watchlist/index.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { getLoginPageHtml } from '../src/ui/login/index.mjs';
import { getClientJsAsset, listClientJsAssets } from '../src/ui/client-assets.mjs';
import { PAE_SHELL_TEXT, SHELL_MODULE_FILENAMES } from '../src/ui/shell-asset.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from './lib/workflow-hygiene-check.mjs';
import {
  inspectClientJsDuplicateKeysAndXss,
  auditAlpineTemplateHtml,
  verifyAllStudioAlpineTemplates
} from './lib/ui-alpine-static-check.mjs';

export { inspectClientJsDuplicateKeysAndXss, auditAlpineTemplateHtml };

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'
]);
const BASE_CLIENT_JS_ASSETS = Object.freeze([
  'command-palette', 'dashboard', 'keywords', 'folders', 'newborn',
  'domains', 'pin-details', 'radar', 'watchlist', 'settings'
]);

function scanMjsFiles(dir, fileList = []) {
  if (!fs.existsSync(dir)) return fileList;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.git' && entry.name !== 'scratch') scanMjsFiles(fullPath, fileList);
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      fileList.push(fullPath);
    }
  }
  return fileList;
}

function verifyAllMjsSyntax(rootDir = process.cwd()) {
  const files = [];
  for (const d of ['src', 'scripts', 'workers', '.github/actions', 'tests']) scanMjsFiles(path.join(rootDir, d), files);

  let failedCount = 0;
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    try {
      acorn.parse(content, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
    } catch (acornErr) {
      console.error(`❌ Syntax Error in ${file} at line ${acornErr?.loc?.line || '?'}:${acornErr?.loc?.column || '?'}:`);
      console.error(acornErr.message);
      try { execFileSync(process.execPath, ['-c', file], { stdio: 'pipe' }); }
      catch (v8Err) { if (v8Err.stderr) console.error(v8Err.stderr.toString()); }
      failedCount++;
    }
  }
  if (failedCount > 0) throw new Error(`Acorn syntax verification failed on ${failedCount} of ${files.length} .mjs files.`);
  return files.length;
}

function validateInlineScriptsForPage(name, html) {
  const scriptMatches = html.match(/<script\b[\s\S]*?<\/script>/gi) || [];
  let compiledCount = 0;
  scriptMatches.forEach((rawTag, idx) => {
    const openAttrs = rawTag.match(/^<script\b([^>]*)>/i)?.[1] || '';
    if (/\bsrc\s*=/i.test(openAttrs)) return;
    const typeMatch = openAttrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
    if (typeMatch && !/^(text\/javascript|application\/javascript|module)$/i.test(typeMatch[1])) return;
    const code = rawTag.replace(/^<script\b[^>]*>/i, '').replace(/<\/script>$/i, '');
    const filename = `${name}-inline-script-${idx}.js`;
    try {
      new vm.Script(code, { filename });
      const violations = inspectClientJsDuplicateKeysAndXss(code, filename);
      if (violations.length > 0) throw new Error(violations.join('; '));
      compiledCount++;
    } catch (err) {
      throw new Error(`[${name}] Inline <script> #${idx} error: ${err.message}`);
    }
  });
  return compiledCount;
}

function stripRawTextElements(html) {
  return String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
}

function parseHtmlElementTree(html) {
  const cleanHtml = stripRawTextElements(html);
  const tagRegex = /<!--[\s\S]*?-->|<(\/)?([a-zA-Z0-9-]+)((?:\s+[^"'/>\s]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/)?>/g;
  const root = { tag: 'ROOT', attrs: {}, children: [], parent: null };
  const stack = [root];

  let match;
  while ((match = tagRegex.exec(cleanHtml)) !== null) {
    if (match[0].startsWith('<!--')) continue;
    const isClosing = Boolean(match[1]);
    const tagName = match[2].toLowerCase();
    const rawAttrs = match[3] || '';
    const isSelfClosing = Boolean(match[4]) || VOID_HTML_TAGS.has(tagName);
    if (isClosing) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === tagName) { stack.length = i; break; }
      }
    } else {
      const attrs = {};
      const attrRegex = /([a-zA-Z0-9_:@.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      for (let m; (m = attrRegex.exec(rawAttrs)) !== null;) attrs[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
      const node = { tag: tagName, attrs, children: [], parent: stack[stack.length - 1], index: match.index };
      stack[stack.length - 1].children.push(node);
      if (!isSelfClosing) stack.push(node);
    }
  }
  return root;
}

function findNodes(node, predicate, results = []) {
  if (predicate(node)) results.push(node);
  for (const child of node.children) findNodes(child, predicate, results);
  return results;
}

function countTagBalance(html, label) {
  const cleanHtml = stripRawTextElements(html);
  const openMain = (cleanHtml.match(/<main\b/gi) || []).length;
  const closeMain = (cleanHtml.match(/<\/main>/gi) || []).length;
  const openDiv = (cleanHtml.match(/<div\b/gi) || []).length;
  const closeDiv = (cleanHtml.match(/<\/div>/gi) || []).length;
  if (openMain !== 1 || closeMain !== 1) throw new Error(`FAIL [${label}]: <main> count imbalance (open=${openMain}, close=${closeMain}).`);
  if (openDiv !== closeDiv) throw new Error(`FAIL [${label}]: <div> tag imbalance (open=${openDiv}, close=${closeDiv}).`);
}

function verifyAlpineTemplateXIfSingleRoot(root, label) {
  const xIfTemplates = findNodes(root, (n) => n.tag === 'template' && n.attrs && Object.hasOwn(n.attrs, 'x-if'));
  for (const tpl of xIfTemplates) {
    const expr = String(tpl.attrs['x-if'] || '').trim();
    if (tpl.children.length !== 1) {
      throw new Error(`FAIL [${label}]: <template x-if="${expr}"> has ${tpl.children.length} root elements (Alpine.js requires 1).`);
    }
  }
  return xIfTemplates.length;
}

function validateClassicScript(code, filename) {
  try {
    new vm.Script(code, { filename });
    const violations = inspectClientJsDuplicateKeysAndXss(code, filename);
    if (violations.length > 0) throw new Error(violations.join('; '));
  } catch (err) {
    throw new Error(`[${filename}] Client JS validation error: ${err.message}`);
  }
}

function validateShellAssets(rootDir) {
  let checkedCount = 0;
  const paeShellPath = path.join(rootDir, 'public', 'pae-shell.js');
  if (!fs.existsSync(paeShellPath)) throw new Error('FAIL [shell-asset]: Missing public/pae-shell.js.');
  validateClassicScript(fs.readFileSync(paeShellPath, 'utf8'), 'public/pae-shell.js');
  checkedCount++;

  const shellDir = path.join(rootDir, 'public', 'shell');
  const shellFiles = fs.existsSync(shellDir)
    ? fs.readdirSync(shellDir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.js')).map((e) => e.name).sort()
    : [];
  if (shellFiles.length === 0) throw new Error('FAIL [shell-asset]: Expected at least 1 public/shell/*.js module (got 0).');
  if (!Array.isArray(SHELL_MODULE_FILENAMES) || SHELL_MODULE_FILENAMES.length === 0) {
    throw new Error('FAIL [shell-asset]: SHELL_MODULE_FILENAMES must be a non-empty array.');
  }
  const expectedRelPaths = ['pae-shell.js', ...shellFiles.map((f) => `shell/${f}`)];
  const registeredRelPaths = SHELL_MODULE_FILENAMES.map((p) => String(p).replace(/\\/g, '/').replace(/^\/+/, ''));
  if (new Set(registeredRelPaths).size !== registeredRelPaths.length) {
    throw new Error('FAIL [shell-asset]: Duplicate entries detected in SHELL_MODULE_FILENAMES.');
  }
  const missingFromManifest = expectedRelPaths.filter((p) => !registeredRelPaths.includes(p));
  const missingOnDisk = registeredRelPaths.filter((p) => !expectedRelPaths.includes(p));
  if (missingFromManifest.length > 0 || missingOnDisk.length > 0) {
    throw new Error(
      `FAIL [shell-asset]: 1:1 parity mismatch between SHELL_MODULE_FILENAMES and public/ shell modules` +
      (missingFromManifest.length ? ` | unregistered on disk: ${missingFromManifest.join(', ')}` : '') +
      (missingOnDisk.length ? ` | missing on disk: ${missingOnDisk.join(', ')}` : '')
    );
  }
  for (const fileName of shellFiles) {
    validateClassicScript(fs.readFileSync(path.join(shellDir, fileName), 'utf8'), `public/shell/${fileName}`);
    checkedCount++;
  }
  if (typeof PAE_SHELL_TEXT !== 'string' || !PAE_SHELL_TEXT.trim()) {
    throw new Error('FAIL [shell-asset]: Concatenated PAE_SHELL_TEXT is empty.');
  }
  validateClassicScript(PAE_SHELL_TEXT, 'PAE_SHELL_TEXT (concatenated)');
  return checkedCount + 1;
}

function validateExtractedClientJsAssets() {
  const assets = listClientJsAssets();
  const actualNames = Array.isArray(assets) ? assets.map((a) => a.name) : [];
  const hasCatalogs = actualNames.includes('catalogs');
  const expectedNames = hasCatalogs ? [...BASE_CLIENT_JS_ASSETS, 'catalogs'] : [...BASE_CLIENT_JS_ASSETS];
  const expectedSet = new Set(expectedNames);
  const actualSet = new Set(actualNames);
  const validCount = (assets.length === 10 || assets.length === 11) && assets.length === expectedNames.length;
  const exactParity = validCount && actualSet.size === expectedSet.size && expectedNames.every((n) => actualSet.has(n));
  if (!exactParity) {
    throw new Error(`FAIL [client-assets]: Expected ${expectedNames.length} extracted client JS assets [${expectedNames.join(', ')}], got ${actualNames.length} [${actualNames.join(', ')}].`);
  }
  for (const asset of assets) validateClassicScript(asset.code, `assets/js/${asset.name}.js`);
  return assets;
}

function verifyReferencedClientAssetTags(name, html) {
  let verifiedRefs = 0;
  for (const m of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    const src = m[1] || '';
    const assetMatch = src.match(/^\/assets\/js\/([a-z0-9-]+)\.js(?:\?v=([a-f0-9]+))?$/i);
    if (!assetMatch) continue;
    const asset = getClientJsAsset(assetMatch[1]);
    if (!asset) throw new Error(`FAIL [${name}]: Referenced unknown extracted JS asset "${src}".`);
    if (!assetMatch[2] || assetMatch[2] !== asset.version) {
      throw new Error(`FAIL [${name}]: Asset "${src}" version mismatch (got "${assetMatch[2] || ''}", expected "${asset.version}").`);
    }
    verifiedRefs++;
  }
  return verifiedRefs;
}

function verifyCampaignFoldersHierarchy(html, label) {
  const root = parseHtmlElementTree(html);
  const embeddedSettings = findNodes(root, (n) => {
    const xs = n.attrs?.['x-show'] || '';
    return xs === "currentRoom === 'settings'" || xs === "currentRoom !== 'settings'";
  });
  if (embeddedSettings.length > 0) throw new Error(`FAIL [${label}]: Embedded settings room markup must not exist in Campaign Folders page.`);

  const room1 = findNodes(root, (n) => n.attrs?.['x-show'] === "currentRoom !== 'promoted' && currentRoom !== 'taxonomy'")[0];
  const roomPromoted = findNodes(root, (n) => n.attrs?.['x-show'] === "currentRoom === 'promoted'")[0];
  const roomTaxonomy = findNodes(root, (n) => n.attrs?.['x-show'] === "currentRoom === 'taxonomy'")[0];
  const viewA = findNodes(root, (n) => n.attrs?.['x-show'] === 'activeFolderId')[0];
  const viewB = findNodes(root, (n) => n.attrs?.['x-show'] === '!activeFolderId')[0];
  if (!room1 || !roomPromoted || !roomTaxonomy || !viewA || !viewB) {
    throw new Error(`FAIL [${label}]: Missing Room 1, Promoted, Taxonomy, VIEW A, or VIEW B container.`);
  }
  for (const [roomName, roomNode] of [['Room 1', room1], ['Promoted', roomPromoted], ['Taxonomy', roomTaxonomy]]) {
    const ancestors = [];
    for (let curr = roomNode.parent; curr && curr.tag !== 'ROOT'; curr = curr.parent) ancestors.push(curr);
    const xShowAnc = ancestors.filter((a) => a.attrs?.['x-show']);
    if (xShowAnc.length !== 1 || xShowAnc[0].attrs['x-show'] !== 'activeFolderId') {
      throw new Error(`FAIL [${label}]: ${roomName} x-show ancestors are [${xShowAnc.map((a) => a.attrs['x-show']).join(', ')}]; expected ['activeFolderId'].`);
    }
    if (!ancestors.includes(viewA) || ancestors.includes(viewB)) {
      throw new Error(`FAIL [${label}]: ${roomName} must be inside VIEW A and outside VIEW B.`);
    }
  }
  if (room1.parent !== roomPromoted.parent || room1.parent !== roomTaxonomy.parent) {
    throw new Error(`FAIL [${label}]: Room 1, Promoted, and Taxonomy must share the same parent container inside VIEW A.`);
  }
  if (viewA.parent !== viewB.parent) throw new Error(`FAIL [${label}]: VIEW A and VIEW B must share the same parent container.`);
}

function verifyCampaignSettingsPage(html, label) {
  const root = parseHtmlElementTree(html);
  const forbidden = findNodes(root, (n) => {
    const xs = n.attrs?.['x-show'] || '';
    return xs === 'activeFolderId' || xs === '!activeFolderId' || xs === "currentRoom === 'promoted'" || xs === "currentRoom === 'taxonomy'";
  });
  if (forbidden.length > 0) throw new Error(`FAIL [${label}]: Dedicated Campaign Settings SSR page must not embed Overview/Hub/Promoted/Taxonomy views.`);
  if (!html.includes("foldersApp('test_folder_123', 'settings')") || !html.includes('Campaign Settings &amp; Pruning')) {
    throw new Error(`FAIL [${label}]: Missing Campaign Settings SSR initialization or heading.`);
  }
}

export function runSyntaxAndTemplateChecks(rootDir = process.cwd()) {
  const startTime = performance.now();
  const mjsCount = verifyAllMjsSyntax(rootDir);
  const shellAssetCount = validateShellAssets(rootDir);
  const clientAssets = validateExtractedClientJsAssets();

  const foldersOverviewHtml = getCampaignFoldersPageHtml('test_folder_123');
  const foldersTaxonomyHtml = getCampaignFoldersPageHtml('test_folder_123', 'taxonomy');
  const foldersSettingsHtml = getCampaignSettingsPageHtml('test_folder_123');
  const ssrPages = [
    ['dashboard-ui', getDashboardHtml('test_folder_123')],
    ['keywords-ui', getKeywordsPageHtml()],
    ['keywords-ui (folder-scoped)', getKeywordsPageHtml('', '', 'test_folder_123')],
    ['pin-details-ui', getPinDetailPageHtml('1098245059167667976')],
    ['campaign-folders-ui', getCampaignFoldersPageHtml()],
    ['campaign-folders-ui (overview)', foldersOverviewHtml],
    ['campaign-folders-ui (taxonomy)', foldersTaxonomyHtml],
    ['campaign-folders-ui (settings)', foldersSettingsHtml],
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
  const domainsLeaderboardVariant = ['domains-ui (leaderboard)', getDomainsPageHtml()];

  let totalInlineScripts = 0;
  let totalAssetRefs = 0;
  let totalXIfTemplates = 0;
  for (const [label, html] of ssrPages) {
    totalInlineScripts += validateInlineScriptsForPage(label, html);
    totalAssetRefs += verifyReferencedClientAssetTags(label, html);
    countTagBalance(html, label);
    totalXIfTemplates += verifyAlpineTemplateXIfSingleRoot(parseHtmlElementTree(html), label);
  }
  validateInlineScriptsForPage(domainsLeaderboardVariant[0], domainsLeaderboardVariant[1]);
  verifyReferencedClientAssetTags(domainsLeaderboardVariant[0], domainsLeaderboardVariant[1]);
  countTagBalance(domainsLeaderboardVariant[1], domainsLeaderboardVariant[0]);
  verifyAlpineTemplateXIfSingleRoot(parseHtmlElementTree(domainsLeaderboardVariant[1]), domainsLeaderboardVariant[0]);

  verifyCampaignFoldersHierarchy(foldersOverviewHtml, 'campaign-folders-ui (overview)');
  verifyCampaignFoldersHierarchy(foldersTaxonomyHtml, 'campaign-folders-ui (taxonomy)');
  verifyCampaignSettingsPage(foldersSettingsHtml, 'campaign-folders-ui (settings)');

  const alpineAuditedViews = verifyAllStudioAlpineTemplates(
    [...ssrPages, domainsLeaderboardVariant],
    { shellCode: PAE_SHELL_TEXT, clientAssets }
  );
  const wfHygiene = verifyWorkflowVaultAndDualModeHygiene(rootDir);

  const durationMs = (performance.now() - startTime).toFixed(1);
  console.log(
    `✅ [STATIC CHECK PASSED] ${mjsCount} .mjs files, ${shellAssetCount} shell JS units, ${clientAssets.length} extracted JS assets (${totalAssetRefs} SSR refs), ${totalInlineScripts} inline <script> blocks, ${ssrPages.length} SSR DOM trees (${alpineAuditedViews} Alpine-audited), ${totalXIfTemplates} <template x-if> roots, and ${wfHygiene.workflowCount} workflows verified in ${durationMs}ms.`
  );
  return {
    mjsCount,
    shellAssetCount,
    clientAssetCount: clientAssets.length,
    totalAssetRefs,
    totalInlineScripts,
    ssrViews: ssrPages.length,
    alpineAuditedViews,
    totalXIfTemplates,
    workflowCount: wfHygiene.workflowCount
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runSyntaxAndTemplateChecks(process.cwd());
  } catch (err) {
    console.error(`❌ [STATIC CHECK FAILED] ${err?.message || err}`);
    process.exit(1);
  }
}
