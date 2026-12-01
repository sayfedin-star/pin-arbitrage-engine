#!/usr/bin/env node

/**
 * scripts/check-module-dag.mjs
 *
 * Wave 6 Architectural Integrity Gate (Acorn AST):
 *   1. Tarjan Strongly Connected Components (SCC) verification over ALL `.mjs`
 *      modules in `src/`, `scripts/`, and `workers/` -> enforces strictly `0` cycles,
 *      `0` broken relative imports, and `0` non-literal dynamic `import(...)` expressions.
 *   2. Exact Export Reachability over `src/`, `scripts/`, `workers/`, and `tests/`
 *      (resolving static imports, re-exports, `export *`, and destructured dynamic
 *      `const { x } = await import('./mod.mjs')` accurately) -> enforces `0` dead
 *      exports in `src/` modules.
 *   3. Behavioral Testing & Runtime Hygiene:
 *      - `0` `readFileSync` anywhere under `tests/`, and `0` `node:fs` / `readFile` /
 *        `createReadStream` source-regex checks in `tests/01..10` and `tests/pg16`
 *        (allowing only `tests/helpers/mock-harness.mjs` fixture/temp loading and
 *        `mkdtemp`/`writeFile`/`rm` temp-dir setup).
 *      - `0` hardcoded `93.184.216.34` or public IPv4 URL/host dials anywhere under `tests/`.
 *      - `0` legacy `newborn_daily_anchors` queries anywhere in runtime `src/` or `scripts/`.
 *      - `0` raw `${...}::jsonb` / `${...JSON.stringify(...)}::jsonb` parameter casts and `0` legacy `(#>> '{}')::jsonb` unwraps in `src/` or `scripts/`.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as acorn from 'acorn';

const ALLOWED_TEST_FS_PROMISES_IMPORTS = new Set(['mkdtemp', 'writeFile', 'rm']);
const FORBIDDEN_TEST_FS_IDENTIFIERS = new Set(['readFileSync', 'readFile', 'createReadStream', 'openSync']);

const NON_PUBLIC_IPV4_BLOCKLIST = (() => {
  const bl = new net.BlockList();
  bl.addSubnet('0.0.0.0', 8, 'ipv4');
  bl.addSubnet('10.0.0.0', 8, 'ipv4');
  bl.addSubnet('100.64.0.0', 10, 'ipv4');
  bl.addSubnet('127.0.0.0', 8, 'ipv4');
  bl.addSubnet('169.254.0.0', 16, 'ipv4');
  bl.addSubnet('172.16.0.0', 12, 'ipv4');
  bl.addSubnet('192.0.0.0', 24, 'ipv4');
  bl.addSubnet('192.0.2.0', 24, 'ipv4');
  bl.addSubnet('192.168.0.0', 16, 'ipv4');
  bl.addSubnet('198.18.0.0', 15, 'ipv4');
  bl.addSubnet('198.51.100.0', 24, 'ipv4');
  bl.addSubnet('203.0.113.0', 24, 'ipv4');
  bl.addSubnet('224.0.0.0', 4, 'ipv4');
  bl.addSubnet('240.0.0.0', 4, 'ipv4');
  return bl;
})();

function isPublicIpv4(candidate) {
  if (!net.isIPv4(candidate)) return false;
  return !NON_PUBLIC_IPV4_BLOCKLIST.check(candidate, 'ipv4');
}

function containsPublicIpv4Url(str) {
  if (!str || typeof str !== 'string') return false;
  const re = /[a-z][a-z0-9+.-]*:\/\/(?:[^/@\s]+@)?(\d{1,3}(?:\.\d{1,3}){3})(?=[:/?#\s'"]|$)/gi;
  let m;
  while ((m = re.exec(str)) !== null) {
    if (isPublicIpv4(m[1])) return true;
  }
  return false;
}

function collectMjsFiles(rootDir, relativeDirs) {
  const results = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'fixtures') continue;
        walk(fullPath);
      } else if (entry.name.endsWith('.mjs')) {
        results.push(path.resolve(fullPath));
      }
    }
  };
  for (const rel of relativeDirs) {
    walk(path.join(rootDir, rel));
  }
  return results.sort();
}

function walkAllTestFiles(rootDir) {
  const results = [];
  const testsRoot = path.join(rootDir, 'tests');
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'fixtures' || entry.name === 'node_modules') continue;
        walk(fullPath);
      } else if (entry.name.endsWith('.mjs') || entry.name.endsWith('.js')) {
        results.push(path.resolve(fullPath));
      }
    }
  };
  walk(testsRoot);
  return results.sort();
}

function parseModuleInfo(filePath) {
  const code = fs.readFileSync(filePath, 'utf8');
  const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const dir = path.dirname(filePath);

  const deps = new Set();
  const missingImports = [];
  const nonLiteralDynamicImports = [];
  const declaredExports = new Set();
  const usedImports = []; // { target, name }

  const recordDep = (specifier) => {
    if (!specifier || !specifier.startsWith('.')) return null;
    const resolved = path.resolve(dir, specifier);
    if (!fs.existsSync(resolved)) {
      missingImports.push(specifier);
    }
    deps.add(resolved);
    return resolved;
  };

  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration') {
      const target = recordDep(node.source?.value);
      if (target) {
        for (const spec of (node.specifiers || [])) {
          if (spec.type === 'ImportNamespaceSpecifier') {
            usedImports.push({ target, name: '*' });
          } else if (spec.type === 'ImportDefaultSpecifier') {
            usedImports.push({ target, name: 'default' });
          } else if (spec.type === 'ImportSpecifier') {
            usedImports.push({ target, name: spec.imported.name });
          }
        }
      }
    } else if (node.type === 'ExportNamedDeclaration') {
      if (node.source?.value) {
        const target = recordDep(node.source.value);
        for (const spec of (node.specifiers || [])) {
          declaredExports.add(spec.exported.name);
          if (target) {
            usedImports.push({ target, name: spec.local.name });
          }
        }
      } else {
        if (node.declaration) {
          if (node.declaration.id?.name) {
            declaredExports.add(node.declaration.id.name);
          }
          if (Array.isArray(node.declaration.declarations)) {
            for (const decl of node.declaration.declarations) {
              if (decl.id?.name) {
                declaredExports.add(decl.id.name);
              } else if (decl.id?.type === 'ObjectPattern') {
                for (const prop of decl.id.properties) {
                  if (prop.value?.name) declaredExports.add(prop.value.name);
                }
              }
            }
          }
        }
        for (const spec of (node.specifiers || [])) {
          declaredExports.add(spec.exported.name);
        }
      }
    } else if (node.type === 'ExportDefaultDeclaration') {
      declaredExports.add('default');
    } else if (node.type === 'ExportAllDeclaration') {
      const target = recordDep(node.source?.value);
      if (target) {
        usedImports.push({ target, name: '*' });
        if (node.exported?.name) {
          declaredExports.add(node.exported.name);
        }
      }
    }
  }

  // Walk AST for ALL dynamic `import(...)` expressions (fail on non-literal specifiers)
  const visit = (node, parent, grandParent) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ImportExpression') {
      if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
        if (node.source.value.startsWith('.')) {
          const target = recordDep(node.source.value);
          if (target) {
            if (
              parent?.type === 'AwaitExpression' &&
              grandParent?.type === 'VariableDeclarator' &&
              grandParent.id?.type === 'ObjectPattern'
            ) {
              for (const prop of grandParent.id.properties) {
                if (prop.type === 'Property' && prop.key?.name) {
                  usedImports.push({ target, name: prop.key.name });
                } else {
                  usedImports.push({ target, name: '*' });
                }
              }
            } else {
              usedImports.push({ target, name: '*' });
            }
          }
        }
      } else {
        const line = node.loc?.start?.line ?? 0;
        nonLiteralDynamicImports.push(`line ${line}`);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const child of val) {
          if (child && typeof child === 'object' && child.type) {
            visit(child, node, parent);
          }
        }
      } else if (val && typeof val === 'object' && val.type) {
        visit(val, node, parent);
      }
    }
  };
  visit(ast, null, null);

  return { filePath, ast, deps: [...deps], missingImports, nonLiteralDynamicImports, declaredExports, usedImports, code };
}

function inspectTestFileAstHygiene(ast, code, { isMockHarness = false } = {}) {
  let hasFsReadViolation = false;
  let hasPublicIpViolation = false;

  if (/\breadFileSync\b/.test(code)) {
    hasFsReadViolation = true;
  }
  if (code.includes('93.184.216.34')) {
    hasPublicIpViolation = true;
  }

  const walk = (node, parent) => {
    if (!node || typeof node !== 'object') return;

    if (!isMockHarness) {
      if (node.type === 'ImportDeclaration') {
        const src = String(node.source?.value || '');
        if (src === 'node:fs' || src === 'fs') {
          hasFsReadViolation = true;
        } else if (src === 'node:fs/promises' || src === 'fs/promises') {
          for (const spec of (node.specifiers || [])) {
            if (spec.type !== 'ImportSpecifier' || !ALLOWED_TEST_FS_PROMISES_IMPORTS.has(spec.imported?.name)) {
              hasFsReadViolation = true;
            }
          }
        }
      } else if (node.type === 'ImportExpression' && node.source?.type === 'Literal') {
        const src = String(node.source.value || '');
        if (src === 'node:fs' || src === 'fs' || src === 'node:fs/promises' || src === 'fs/promises') {
          hasFsReadViolation = true;
        }
      } else if (node.type === 'Identifier' && FORBIDDEN_TEST_FS_IDENTIFIERS.has(node.name)) {
        // Ignore non-computed property keys in object literals only if not a call/member target
        const isObjPropKey = parent?.type === 'Property' && parent.key === node && !parent.computed;
        if (!isObjPropKey) {
          hasFsReadViolation = true;
        }
      }
    }

    if (node.type === 'Literal' && typeof node.value === 'string') {
      if (containsPublicIpv4Url(node.value)) {
        hasPublicIpViolation = true;
      }
      if (
        parent?.type === 'Property' &&
        parent.value === node &&
        (parent.key?.name === 'host' || parent.key?.name === 'hostname') &&
        isPublicIpv4(node.value.trim())
      ) {
        hasPublicIpViolation = true;
      }
    } else if (node.type === 'TemplateElement' && typeof node.value?.raw === 'string') {
      if (containsPublicIpv4Url(node.value.raw)) {
        hasPublicIpViolation = true;
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const child of val) {
          if (child && typeof child === 'object' && child.type) {
            walk(child, node);
          }
        }
      } else if (val && typeof val === 'object' && val.type) {
        walk(val, node);
      }
    }
  };

  walk(ast, null);
  return { hasFsReadViolation, hasPublicIpViolation };
}

function containsJsonStringifyCall(node) {
  if (!node || typeof node !== 'object') return false;
  if (
    node.type === 'CallExpression' &&
    node.callee?.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.object?.type === 'Identifier' &&
    node.callee.object.name === 'JSON' &&
    node.callee.property?.type === 'Identifier' &&
    node.callee.property.name === 'stringify'
  ) {
    return true;
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const child of val) {
        if (child && typeof child === 'object' && child.type && containsJsonStringifyCall(child)) {
          return true;
        }
      }
    } else if (val && typeof val === 'object' && val.type && containsJsonStringifyCall(val)) {
      return true;
    }
  }
  return false;
}

function inspectRuntimeRawJsonbHygiene(ast, code, rel) {
  const violations = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'TemplateLiteral' && Array.isArray(node.expressions) && Array.isArray(node.quasis)) {
      for (let i = 0; i < node.expressions.length; i++) {
        const nextQuasi = String(node.quasis[i + 1]?.value?.raw || '');
        const expr = node.expressions[i];
        const hasDirectCast = /^\s*::\s*jsonb\b/i.test(nextQuasi);
        const hasStringifyCast = !hasDirectCast && /^\s*['")]*\s*::\s*jsonb\b/i.test(nextQuasi) && containsJsonStringifyCall(expr);
        if (hasDirectCast || hasStringifyCast) {
          const line = expr?.loc?.start?.line ?? node.quasis[i + 1]?.loc?.start?.line ?? node.loc?.start?.line ?? 0;
          violations.push(`${rel}:${line} (interpolated ::jsonb cast — use jsonbParam(sql, val))`);
        }
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const child of val) {
          if (child && typeof child === 'object' && child.type) {
            walk(child);
          }
        }
      } else if (val && typeof val === 'object' && val.type) {
        walk(val);
      }
    }
  };
  walk(ast);

  const doubleDecodeRe = /#>>\s*'\{\}'\s*\)?\s*::\s*jsonb\b/gi;
  let match;
  while ((match = doubleDecodeRe.exec(String(code || ''))) !== null) {
    const line = String(code).slice(0, match.index).split('\n').length;
    violations.push(`${rel}:${line} (legacy (#>> '{}')::jsonb double-encoding unwrap)`);
  }

  return violations;
}

function findStronglyConnectedComponents(adj) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  const strongConnect = (v) => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of (adj.get(v) || [])) {
      if (!adj.has(w)) continue;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== v);

      if (component.length > 1 || (adj.get(v) || []).includes(v)) {
        sccs.push(component);
      }
    }
  };

  for (const v of adj.keys()) {
    if (!indices.has(v)) {
      strongConnect(v);
    }
  }

  return sccs;
}

export function verifyAcyclicModuleDag(rootDir = process.cwd(), { checkDeadExports = true } = {}) {
  const absRoot = path.resolve(rootDir);
  const runtimeFiles = collectMjsFiles(absRoot, ['src', 'scripts', 'workers']);
  const testFiles = walkAllTestFiles(absRoot);
  const allGraphFiles = [...new Set([...runtimeFiles, ...testFiles.filter((f) => f.endsWith('.mjs'))])];

  const runtimeSet = new Set(runtimeFiles);
  const adj = new Map();
  const missingImports = [];
  const nonLiteralDynamicImports = [];
  const exportsByFile = new Map();
  const usedByTarget = new Map();
  const parsedByFile = new Map();

  const markUsed = (target, name) => {
    if (!usedByTarget.has(target)) usedByTarget.set(target, new Set());
    usedByTarget.get(target).add(name);
  };

  for (const filePath of allGraphFiles) {
    const info = parseModuleInfo(filePath);
    parsedByFile.set(filePath, info);
    const rel = path.relative(absRoot, filePath).replace(/\\/g, '/');
    for (const miss of info.missingImports) {
      missingImports.push(`${rel} -> ${miss}`);
    }
    for (const dyn of info.nonLiteralDynamicImports) {
      nonLiteralDynamicImports.push(`${rel} (${dyn})`);
    }
    if (runtimeSet.has(filePath)) {
      adj.set(filePath, info.deps);
    }
    exportsByFile.set(filePath, info.declaredExports);
    for (const ref of info.usedImports) {
      markUsed(ref.target, ref.name);
    }
  }

  // 1. Tarjan SCC check over src/, scripts/, workers/
  const rawSccs = findStronglyConnectedComponents(adj);
  const sccs = rawSccs.map((comp) =>
    comp.map((f) => path.relative(absRoot, f).replace(/\\/g, '/')).sort()
  );

  // 2. Dead exports check across src/**/*.mjs
  const srcPrefix = path.resolve(absRoot, 'src') + path.sep;
  const deadExports = [];
  if (checkDeadExports) {
    for (const [filePath, declared] of [...exportsByFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (!filePath.startsWith(srcPrefix)) continue;
      const used = usedByTarget.get(filePath) || new Set();
      if (used.has('*')) continue;
      const unreferenced = [...declared].filter((name) => !used.has(name));
      if (unreferenced.length > 0) {
        deadExports.push({
          file: path.relative(absRoot, filePath).replace(/\\/g, '/'),
          exports: unreferenced
        });
      }
    }
  }

  // 3. Test & runtime hygiene checks (AST-verified fs/readFile ban & general public-IP URL/host ban)
  const testReadFileSyncViolations = [];
  const testPublicIpViolations = [];
  const mockHarnessAbs = path.resolve(absRoot, 'tests', 'helpers', 'mock-harness.mjs');
  for (const tf of testFiles) {
    const parsed = parsedByFile.get(tf) || parseModuleInfo(tf);
    const rel = path.relative(absRoot, tf).replace(/\\/g, '/');
    const isMockHarness = path.resolve(tf) === mockHarnessAbs;
    const { hasFsReadViolation, hasPublicIpViolation } = inspectTestFileAstHygiene(parsed.ast, parsed.code, { isMockHarness });
    if (hasFsReadViolation) {
      testReadFileSyncViolations.push(rel);
    }
    if (hasPublicIpViolation) {
      testPublicIpViolations.push(rel);
    }
  }

  const anchorTableViolations = [];
  const rawJsonbViolations = [];
  const scriptsPrefix = path.resolve(absRoot, 'scripts') + path.sep;
  const migrationsPrefix = path.resolve(absRoot, 'scripts', 'migrations') + path.sep;
  const selfPath = path.resolve(absRoot, 'scripts', 'check-module-dag.mjs');
  for (const rf of runtimeFiles) {
    if (rf.startsWith(migrationsPrefix) || rf === selfPath) continue;
    const parsed = parsedByFile.get(rf) || parseModuleInfo(rf);
    const txt = parsed.code;
    const rel = path.relative(absRoot, rf).replace(/\\/g, '/');
    // Allow read-only schema-drop verification via to_regclass('public.newborn_daily_anchors')
    const stripped = txt.replace(/to_regclass\(\s*\\?['"]public\.newborn_daily_anchors\\?['"]\s*\)/g, '');
    if (/\bnewborn_daily_anchors\b/.test(stripped)) {
      anchorTableViolations.push(rel);
    }
    if (rf.startsWith(srcPrefix) || rf.startsWith(scriptsPrefix)) {
      rawJsonbViolations.push(...inspectRuntimeRawJsonbHygiene(parsed.ast, txt, rel));
    }
  }

  const totalDeadExportCount = deadExports.reduce((sum, entry) => sum + entry.exports.length, 0);
  const ok =
    missingImports.length === 0 &&
    nonLiteralDynamicImports.length === 0 &&
    sccs.length === 0 &&
    totalDeadExportCount === 0 &&
    testReadFileSyncViolations.length === 0 &&
    testPublicIpViolations.length === 0 &&
    anchorTableViolations.length === 0 &&
    rawJsonbViolations.length === 0;

  return {
    ok,
    scannedRuntimeFiles: runtimeFiles.length,
    scannedTestFiles: testFiles.length,
    missingImports,
    nonLiteralDynamicImports,
    sccs,
    deadExports,
    totalDeadExportCount,
    testReadFileSyncViolations,
    testPublicIpViolations,
    anchorTableViolations,
    rawJsonbViolations
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const startedAt = performance.now();
  const report = verifyAcyclicModuleDag(process.cwd());
  const elapsedMs = (performance.now() - startedAt).toFixed(1);

  if (report.ok) {
    console.log(
      `✅ [DAG & HYGIENE GATE PASSED] ${report.scannedRuntimeFiles} runtime .mjs files, ` +
      `${report.scannedTestFiles} test files, 0 SCCs, 0 non-literal dynamic imports, 0 dead exports in src/, ` +
      `0 fs-read checks in tests/, 0 public-IP dials in tests/, 0 newborn_daily_anchors refs, ` +
      `0 raw ::jsonb violations (${elapsedMs}ms).`
    );
    process.exit(0);
  }

  console.error('❌ [DAG & HYGIENE GATE FAILED]');
  if (report.missingImports.length > 0) {
    console.error(`  - Missing relative imports (${report.missingImports.length}):`);
    for (const m of report.missingImports) console.error(`      ${m}`);
  }
  if (report.nonLiteralDynamicImports.length > 0) {
    console.error(`  - Non-literal dynamic import() expressions (${report.nonLiteralDynamicImports.length}):`);
    for (const d of report.nonLiteralDynamicImports) console.error(`      ${d}`);
  }
  if (report.sccs.length > 0) {
    console.error(`  - Circular Strongly Connected Components (${report.sccs.length}):`);
    for (const comp of report.sccs) console.error(`      [${comp.join(' -> ')}]`);
  }
  if (report.deadExports.length > 0) {
    console.error(`  - Dead exports in src/ (${report.totalDeadExportCount} across ${report.deadExports.length} files):`);
    for (const entry of report.deadExports) {
      console.error(`      ${entry.file}: ${entry.exports.join(', ')}`);
    }
  }
  if (report.testReadFileSyncViolations.length > 0) {
    console.error(`  - Forbidden fs/readFile usage in tests/ (${report.testReadFileSyncViolations.length}):`);
    for (const f of report.testReadFileSyncViolations) console.error(`      ${f}`);
  }
  if (report.testPublicIpViolations.length > 0) {
    console.error(`  - Forbidden public IP dial in tests/ (${report.testPublicIpViolations.length}):`);
    for (const f of report.testPublicIpViolations) console.error(`      ${f}`);
  }
  if (report.anchorTableViolations.length > 0) {
    console.error(`  - Forbidden legacy newborn_daily_anchors reference (${report.anchorTableViolations.length}):`);
    for (const f of report.anchorTableViolations) console.error(`      ${f}`);
  }
  if (report.rawJsonbViolations.length > 0) {
    console.error(`  - Forbidden raw ::jsonb cast or (#>> '{}')::jsonb unwrap (${report.rawJsonbViolations.length}):`);
    for (const v of report.rawJsonbViolations) console.error(`      ${v}`);
  }
  process.exit(1);
}
