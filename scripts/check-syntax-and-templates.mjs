#!/usr/bin/env node

/**
 * scripts/check-syntax-and-templates.mjs
 *
 * Unified Fast Offline Static Verifier (Zero DB, Zero Network):
 * 1. Parses 100% of `.mjs` files across `src/`, `scripts/`, `workers/`, `.github/actions/`, and `tests/` via Acorn.
 * 2. Compiles inline `<script>` blocks across all 10 SSR UI page renderers via `new vm.Script`.
 * 3. Verifies balanced `<main>` / `<div>` DOM tags, Campaign Folders Room hierarchy, and
 *    Alpine.js `<template x-if>` single-root element nesting across all SSR views.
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

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

function scanMjsFiles(dir, fileList = []) {
  if (!fs.existsSync(dir)) return fileList;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.git' && entry.name !== 'scratch') {
        scanMjsFiles(fullPath, fileList);
      }
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      fileList.push(fullPath);
    }
  }
  return fileList;
}

function verifyAllMjsSyntax(rootDir = process.cwd()) {
  const dirs = ['src', 'scripts', 'workers', '.github/actions', 'tests'];
  const files = [];
  for (const d of dirs) {
    scanMjsFiles(path.join(rootDir, d), files);
  }

  let failedCount = 0;
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    try {
      acorn.parse(content, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        allowHashBang: true,
        locations: true
      });
    } catch (acornErr) {
      console.error(`❌ Syntax Error in ${file} at line ${acornErr?.loc?.line || '?'}:${acornErr?.loc?.column || '?'}:`);
      console.error(acornErr.message);
      try {
        execFileSync(process.execPath, ['-c', file], { stdio: 'pipe' });
      } catch (v8Err) {
        if (v8Err.stderr) console.error(v8Err.stderr.toString());
      }
      failedCount++;
    }
  }

  if (failedCount > 0) {
    throw new Error(`Acorn syntax verification failed on ${failedCount} of ${files.length} .mjs files.`);
  }
  return files.length;
}

function validateInlineScriptsForPage(name, html) {
  const scriptMatches = html.match(/<script\b[\s\S]*?<\/script>/gi) || [];
  let compiledCount = 0;

  scriptMatches.forEach((rawTag, idx) => {
    const openTagMatch = rawTag.match(/^<script\b([^>]*)>/i);
    const openAttrs = openTagMatch ? openTagMatch[1] : '';
    if (/\bsrc\s*=/i.test(openAttrs)) return;
    const typeMatch = openAttrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i);
    if (typeMatch && !/^(text\/javascript|application\/javascript|module)$/i.test(typeMatch[1])) {
      return;
    }

    const code = rawTag.replace(/^<script\b[^>]*>/i, '').replace(/<\/script>$/i, '');
    try {
      new vm.Script(code, { filename: `${name}-inline-script-${idx}.js` });
      compiledCount++;
    } catch (err) {
      const lines = code.split('\n');
      const lineMatch = String(err.stack || '').match(/:(\d+)\n/);
      if (lineMatch) {
        const lineNum = parseInt(lineMatch[1], 10);
        for (let l = Math.max(0, lineNum - 3); l <= Math.min(lines.length - 1, lineNum + 3); l++) {
          console.error(`    ${l + 1}: ${lines[l]}`);
        }
      }
      throw new Error(`[${name}] Inline <script> #${idx} syntax error: ${err.message}`);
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
    const full = match[0];
    if (full.startsWith('<!--')) continue;

    const isClosing = Boolean(match[1]);
    const tagName = match[2].toLowerCase();
    const rawAttrs = match[3] || '';
    const isSelfClosing = Boolean(match[4]) || VOID_HTML_TAGS.has(tagName);

    if (isClosing) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === tagName) {
          while (stack.length > i) {
            stack.pop();
          }
          break;
        }
      }
    } else {
      const attrs = {};
      const attrRegex = /([a-zA-Z0-9_:@.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let attrMatch;
      while ((attrMatch = attrRegex.exec(rawAttrs)) !== null) {
        const attrName = attrMatch[1];
        const attrVal = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
        attrs[attrName] = attrVal;
      }

      const node = {
        tag: tagName,
        attrs,
        children: [],
        parent: stack[stack.length - 1],
        index: match.index
      };

      stack[stack.length - 1].children.push(node);
      if (!isSelfClosing) {
        stack.push(node);
      }
    }
  }

  return root;
}

function findNodes(node, predicate, results = []) {
  if (predicate(node)) results.push(node);
  for (const child of node.children) {
    findNodes(child, predicate, results);
  }
  return results;
}

function countTagBalance(html, label) {
  const cleanHtml = stripRawTextElements(html);
  const openMain = (cleanHtml.match(/<main\b/gi) || []).length;
  const closeMain = (cleanHtml.match(/<\/main>/gi) || []).length;
  const openDiv = (cleanHtml.match(/<div\b/gi) || []).length;
  const closeDiv = (cleanHtml.match(/<\/div>/gi) || []).length;

  if (openMain !== 1 || closeMain !== 1) {
    throw new Error(`FAIL [${label}]: <main> count imbalance detected (open=${openMain}, close=${closeMain}, expected 1/1).`);
  }
  if (openDiv !== closeDiv) {
    throw new Error(`FAIL [${label}]: <div> tag imbalance detected (open=${openDiv}, close=${closeDiv}).`);
  }
  return { openMain, closeMain, openDiv, closeDiv };
}

function verifyAlpineTemplateXIfSingleRoot(root, label) {
  const xIfTemplates = findNodes(root, (n) => n.tag === 'template' && n.attrs && Object.hasOwn(n.attrs, 'x-if'));
  for (const tpl of xIfTemplates) {
    const expr = String(tpl.attrs['x-if'] || '').trim();
    if (tpl.children.length === 0) {
      throw new Error(
        `FAIL [${label}]: <template x-if="${expr}"> is empty (expected 1 root element).`
      );
    }
    if (tpl.children.length > 1) {
      throw new Error(
        `FAIL [${label}]: <template x-if="${expr}"> has ${tpl.children.length} root elements (Alpine.js strictly requires 1 root element).`
      );
    }
  }
  return xIfTemplates.length;
}

function validateClassicScript(code, filename) {
  try {
    new vm.Script(code, { filename });
    acorn.parse(code, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      locations: true
    });
  } catch (err) {
    const lines = String(code || '').split('\n');
    const lineNum = err?.loc?.line || Number(String(err.stack || '').match(/:(\d+)\n/)?.[1] || 0);
    if (lineNum > 0) {
      for (let l = Math.max(0, lineNum - 3); l <= Math.min(lines.length - 1, lineNum + 3); l++) {
        console.error(`    ${l + 1}: ${lines[l]}`);
      }
    }
    throw new Error(`[${filename}] Client JS syntax error: ${err.message}`);
  }
}

function validateShellAssets(rootDir) {
  let checkedCount = 0;
  const paeShellPath = path.join(rootDir, 'public', 'pae-shell.js');
  if (!fs.existsSync(paeShellPath)) {
    throw new Error('FAIL [shell-asset]: Missing public/pae-shell.js.');
  }
  validateClassicScript(fs.readFileSync(paeShellPath, 'utf8'), 'public/pae-shell.js');
  checkedCount++;

  const shellDir = path.join(rootDir, 'public', 'shell');
  const shellFiles = fs.existsSync(shellDir)
    ? fs.readdirSync(shellDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
        .map((entry) => entry.name)
        .sort()
    : [];
  if (shellFiles.length === 0) {
    throw new Error('FAIL [shell-asset]: Expected at least 1 public/shell/*.js module (got 0).');
  }
  if (!Array.isArray(SHELL_MODULE_FILENAMES) || SHELL_MODULE_FILENAMES.length === 0) {
    throw new Error('FAIL [shell-asset]: SHELL_MODULE_FILENAMES must be a non-empty array.');
  }
  const expectedRelPaths = ['pae-shell.js', ...shellFiles.map((fileName) => `shell/${fileName}`)];
  const registeredRelPaths = SHELL_MODULE_FILENAMES.map((p) => String(p).replace(/\\/g, '/').replace(/^\/+/, ''));
  if (new Set(registeredRelPaths).size !== registeredRelPaths.length) {
    throw new Error('FAIL [shell-asset]: Duplicate entries detected in SHELL_MODULE_FILENAMES.');
  }
  const expectedSet = new Set(expectedRelPaths);
  const registeredSet = new Set(registeredRelPaths);
  const missingFromManifest = expectedRelPaths.filter((p) => !registeredSet.has(p));
  const missingOnDisk = registeredRelPaths.filter((p) => !expectedSet.has(p));
  if (missingFromManifest.length > 0 || missingOnDisk.length > 0) {
    throw new Error(
      `FAIL [shell-asset]: 1:1 parity mismatch between SHELL_MODULE_FILENAMES and public/ shell modules` +
      (missingFromManifest.length > 0 ? ` | unregistered on disk: ${missingFromManifest.join(', ')}` : '') +
      (missingOnDisk.length > 0 ? ` | missing on disk: ${missingOnDisk.join(', ')}` : '')
    );
  }
  for (const fileName of shellFiles) {
    const fullPath = path.join(shellDir, fileName);
    validateClassicScript(fs.readFileSync(fullPath, 'utf8'), `public/shell/${fileName}`);
    checkedCount++;
  }
  if (typeof PAE_SHELL_TEXT !== 'string' || PAE_SHELL_TEXT.trim().length === 0) {
    throw new Error('FAIL [shell-asset]: Concatenated PAE_SHELL_TEXT is empty.');
  }
  validateClassicScript(PAE_SHELL_TEXT, 'PAE_SHELL_TEXT (concatenated)');
  checkedCount++;
  return checkedCount;
}

function validateExtractedClientJsAssets() {
  const assets = listClientJsAssets();
  if (!Array.isArray(assets) || assets.length !== 10) {
    throw new Error(`FAIL [client-assets]: Expected 10 extracted client JS assets (got ${Array.isArray(assets) ? assets.length : 0}).`);
  }

  for (const asset of assets) {
    validateClassicScript(asset.code, `assets/js/${asset.name}.js`);
  }

  return assets.length;
}

function verifyReferencedClientAssetTags(name, html) {
  const scriptSrcMatches = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)];
  let verifiedRefs = 0;
  for (const m of scriptSrcMatches) {
    const src = m[1] || '';
    const assetMatch = src.match(/^\/assets\/js\/([a-z0-9-]+)\.js(?:\?v=([a-f0-9]+))?$/i);
    if (!assetMatch) continue;
    const assetName = assetMatch[1];
    const queryVersion = assetMatch[2] || '';
    const asset = getClientJsAsset(assetName);
    if (!asset) {
      throw new Error(`FAIL [${name}]: Referenced unknown extracted JS asset "${src}".`);
    }
    if (!queryVersion || queryVersion !== asset.version) {
      throw new Error(`FAIL [${name}]: Asset "${src}" version mismatch (got "${queryVersion}", expected "${asset.version}").`);
    }
    verifiedRefs++;
  }
  return verifiedRefs;
}

function verifyCampaignFoldersHierarchy(html, label) {
  const foldersRoot = parseHtmlElementTree(html);
  const embeddedSettings = findNodes(foldersRoot, (n) => {
    const xs = n.attrs?.['x-show'] || '';
    return xs === "currentRoom === 'settings'" || xs === "currentRoom !== 'settings'";
  });
  if (embeddedSettings.length > 0) {
    throw new Error(`FAIL [${label}]: Embedded settings room markup must not exist in Campaign Folders page.`);
  }

  const room1 = findNodes(foldersRoot, (n) => n.attrs?.['x-show'] === "currentRoom !== 'promoted' && currentRoom !== 'taxonomy'")[0];
  const roomPromoted = findNodes(foldersRoot, (n) => n.attrs?.['x-show'] === "currentRoom === 'promoted'")[0];
  const roomTaxonomy = findNodes(foldersRoot, (n) => n.attrs?.['x-show'] === "currentRoom === 'taxonomy'")[0];
  const viewA = findNodes(foldersRoot, (n) => n.attrs?.['x-show'] === 'activeFolderId')[0];
  const viewB = findNodes(foldersRoot, (n) => n.attrs?.['x-show'] === '!activeFolderId')[0];

  if (!room1 || !roomPromoted || !roomTaxonomy || !viewA || !viewB) {
    throw new Error(`FAIL [${label}]: Missing Room 1, Promoted, Taxonomy, VIEW A, or VIEW B container.`);
  }

  for (const [roomName, roomNode] of [['Room 1', room1], ['Promoted', roomPromoted], ['Taxonomy', roomTaxonomy]]) {
    const ancestors = [];
    let curr = roomNode.parent;
    while (curr && curr.tag !== 'ROOT') {
      ancestors.push(curr);
      curr = curr.parent;
    }
    const xShowAncestors = ancestors.filter((a) => a.attrs && a.attrs['x-show']);
    if (xShowAncestors.length !== 1 || xShowAncestors[0].attrs['x-show'] !== 'activeFolderId') {
      throw new Error(
        `FAIL [${label}]: ${roomName} x-show ancestors are [${xShowAncestors.map((a) => a.attrs['x-show']).join(', ')}]; expected ['activeFolderId'].`
      );
    }
    if (!ancestors.includes(viewA) || ancestors.includes(viewB)) {
      throw new Error(`FAIL [${label}]: ${roomName} must be inside VIEW A and outside VIEW B.`);
    }
  }
  if (room1.parent !== roomPromoted.parent || room1.parent !== roomTaxonomy.parent) {
    throw new Error(`FAIL [${label}]: Room 1, Promoted, and Taxonomy must share the same parent container inside VIEW A.`);
  }
  if (viewA.parent !== viewB.parent) {
    throw new Error(`FAIL [${label}]: VIEW A and VIEW B must share the same parent container.`);
  }
}

function verifyCampaignSettingsPage(html, label) {
  const settingsRoot = parseHtmlElementTree(html);
  const forbiddenViews = findNodes(settingsRoot, (n) => {
    const xs = n.attrs?.['x-show'] || '';
    return xs === 'activeFolderId' || xs === '!activeFolderId' || xs === "currentRoom === 'promoted'" || xs === "currentRoom === 'taxonomy'";
  });
  if (forbiddenViews.length > 0) {
    throw new Error(`FAIL [${label}]: Dedicated Campaign Settings SSR page must not embed Overview/Hub/Promoted/Taxonomy views.`);
  }
  if (!html.includes("foldersApp('test_folder_123', 'settings')") || !html.includes('Campaign Settings &amp; Pruning')) {
    throw new Error(`FAIL [${label}]: Missing Campaign Settings SSR initialization or heading.`);
  }
}

export function runSyntaxAndTemplateChecks(rootDir = process.cwd()) {
  const startTime = performance.now();

  // 1. Parse 100% of .mjs files across src/, scripts/, workers/, and tests/, plus shell JS files & concatenated PAE_SHELL_TEXT
  const mjsCount = verifyAllMjsSyntax(rootDir);
  const shellAssetCount = validateShellAssets(rootDir);

  // 1B. Validate syntax of all extracted content-hashed client JS assets via vm.Script + Acorn
  const clientAssetCount = validateExtractedClientJsAssets();

  // 2. Render all 10 SSR UI page renderers (17 active variants including folder-scoped, taxonomy & settings views) with zero DB/network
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

  // 3. Compile inline <script> blocks via vm.Script, verify extracted asset refs & DOM tag balance + <template x-if> single-root nesting
  let totalInlineScripts = 0;
  let totalAssetRefs = 0;
  let totalXIfTemplates = 0;
  for (const [label, html] of ssrPages) {
    totalInlineScripts += validateInlineScriptsForPage(label, html);
    totalAssetRefs += verifyReferencedClientAssetTags(label, html);
    countTagBalance(html, label);
    const tree = parseHtmlElementTree(html);
    totalXIfTemplates += verifyAlpineTemplateXIfSingleRoot(tree, label);
  }

  // 4. Verify Campaign Folders Overview/Taxonomy hierarchy and dedicated Campaign Settings SSR page
  verifyCampaignFoldersHierarchy(foldersOverviewHtml, 'campaign-folders-ui (overview)');
  verifyCampaignFoldersHierarchy(foldersTaxonomyHtml, 'campaign-folders-ui (taxonomy)');
  verifyCampaignSettingsPage(foldersSettingsHtml, 'campaign-folders-ui (settings)');

  // 5. Verify GitHub Workflow Zero-Secret Vault Isolation & Dual-Mode VPS/InstaBox Hygiene
  const wfHygiene = verifyWorkflowVaultAndDualModeHygiene(rootDir);

  const durationMs = (performance.now() - startTime).toFixed(1);
  console.log(
    `✅ [STATIC CHECK PASSED] ${mjsCount} .mjs files, ${shellAssetCount} shell JS units, ${clientAssetCount} extracted JS assets (${totalAssetRefs} SSR refs), ${totalInlineScripts} inline <script> blocks, ${ssrPages.length} SSR DOM trees, ${totalXIfTemplates} <template x-if> roots, and ${wfHygiene.workflowCount} workflows verified in ${durationMs}ms.`
  );
  return { mjsCount, shellAssetCount, clientAssetCount, totalAssetRefs, totalInlineScripts, ssrViews: ssrPages.length, totalXIfTemplates, workflowCount: wfHygiene.workflowCount };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runSyntaxAndTemplateChecks(process.cwd());
  } catch (err) {
    console.error(`❌ [STATIC CHECK FAILED] ${err?.message || err}`);
    process.exit(1);
  }
}
