/**
 * scripts/lib/dag-ast-hygiene.mjs
 *
 * Acorn AST file collector, import/export parser, and DOM XSS hygiene inspector
 * (R2-GT-P1-04 & R2-GT-P1-06; split `<= 418 NL` alongside `dag-test-hygiene.mjs`
 * and `dag-jsonb-hygiene.mjs`).
 */

import fs from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';
import { inspectRuntimeRawJsonbHygiene as inspectRawJsonbCore } from './dag-jsonb-hygiene.mjs';
import { inspectTestFileAstHygiene } from './dag-test-hygiene.mjs';

export { inspectTestFileAstHygiene };

const FORBIDDEN_DOM_XSS_PROPS = new Set(['innerHTML', 'outerHTML', 'insertAdjacentHTML']);
const FORBIDDEN_DOC_WRITE_PROPS = new Set(['write', 'writeln']);
const X_HTML_ATTR_RE = /(?:^|[\s<"'`])x-html(?:\s*=|\s|>|\/|$)/i;
const DATE_LOCALE_METHODS = new Set(['toLocaleDateString', 'toLocaleTimeString']);
const DATE_LOCALE_OPT_KEYS = new Set([
  'year', 'month', 'day', 'weekday', 'hour', 'minute', 'second', 'era',
  'dateStyle', 'timeStyle', 'timeZoneName', 'hour12', 'hourCycle',
  'dayPeriod', 'fractionalSecondDigits', 'timeZone'
]);
const LOCALE_CALL_RE = /\btoLocale(?:Date|Time)?String\b/;
const ALPINE_ATTR_RE = /\b(?:x-text|x-bind:[a-z0-9_.:-]+|:[a-z][a-z0-9_.-]*|@[a-z][a-z0-9_.-]*)\s*=\s*"([^"]*)"/gi;

function collectBindingNames(pattern, targetSet) {
  if (!pattern || typeof pattern !== 'object') return;
  if (pattern.type === 'Identifier' && pattern.name) {
    targetSet.add(pattern.name);
  } else if (pattern.type === 'ObjectPattern') {
    for (const prop of (pattern.properties || [])) {
      if (prop.type === 'RestElement') collectBindingNames(prop.argument, targetSet);
      else if (prop.type === 'Property') collectBindingNames(prop.value, targetSet);
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const elem of (pattern.elements || [])) {
      if (!elem) continue;
      if (elem.type === 'RestElement') collectBindingNames(elem.argument, targetSet);
      else collectBindingNames(elem, targetSet);
    }
  } else if (pattern.type === 'AssignmentPattern') {
    collectBindingNames(pattern.left, targetSet);
  }
}

function walkDirMatching(dir, predicate, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.git' && entry.name !== 'fixtures') walkDirMatching(fullPath, predicate, out);
    } else if (predicate(entry.name)) out.push(path.resolve(fullPath));
  }
}

export function collectMjsFiles(rootDir, relativeDirs) {
  const results = [];
  for (const rel of relativeDirs) walkDirMatching(path.join(rootDir, rel), (n) => n.endsWith('.mjs'), results);
  return results.sort();
}

export function walkAllTestFiles(rootDir) {
  const results = [];
  walkDirMatching(path.join(rootDir, 'tests'), (n) => n.endsWith('.mjs') || n.endsWith('.js'), results);
  return results.sort();
}

function forEachAstChild(node, fn) {
  for (const key in node) {
    if (key === 'type' || key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) { const c = val[i]; if (c && typeof c === 'object' && c.type) fn(c); }
    } else if (val && typeof val === 'object' && val.type) fn(val);
  }
}

function lineAtOffset(code, offset) {
  if (!Number.isInteger(offset) || offset <= 0) return 1;
  let line = 1;
  for (let i = 0; i < offset && i < code.length; i++) {
    if (code.charCodeAt(i) === 10) line++;
  }
  return line;
}

export function parseModuleInfo(filePath, { sourceType = 'module', knownExistingFiles = null } = {}) {
  const code = fs.readFileSync(filePath, 'utf8');
  const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType });
  const dir = path.dirname(filePath);

  const deps = new Set();
  const missingImports = [];
  const nonLiteralDynamicImports = [];
  const declaredExports = new Set();
  const usedImports = [];
  const reExportAllTargets = [];

  const recordDep = (specifier) => {
    if (!specifier || !specifier.startsWith('.')) return null;
    const resolved = path.resolve(dir, specifier);
    if (!(knownExistingFiles && knownExistingFiles.has(resolved)) && !fs.existsSync(resolved)) missingImports.push(specifier);
    deps.add(resolved);
    return resolved;
  };

  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration') {
      const target = recordDep(node.source?.value);
      if (target) {
        for (const spec of (node.specifiers || [])) {
          if (spec.type === 'ImportNamespaceSpecifier') usedImports.push({ target, name: '*' });
          else if (spec.type === 'ImportDefaultSpecifier') usedImports.push({ target, name: 'default' });
          else if (spec.type === 'ImportSpecifier') usedImports.push({ target, name: spec.imported.name });
        }
      }
    } else if (node.type === 'ExportNamedDeclaration') {
      if (node.source?.value) {
        const target = recordDep(node.source.value);
        for (const spec of (node.specifiers || [])) {
          declaredExports.add(spec.exported.name);
          if (target) usedImports.push({ target, name: spec.local.name });
        }
      } else {
        if (node.declaration) {
          if (node.declaration.id?.name) declaredExports.add(node.declaration.id.name);
          if (Array.isArray(node.declaration.declarations)) {
            for (const decl of node.declaration.declarations) collectBindingNames(decl.id, declaredExports);
          }
        }
        for (const spec of (node.specifiers || [])) declaredExports.add(spec.exported.name);
      }
    } else if (node.type === 'ExportDefaultDeclaration') {
      declaredExports.add('default');
    } else if (node.type === 'ExportAllDeclaration') {
      const target = recordDep(node.source?.value);
      if (target) {
        if (node.exported?.name) {
          declaredExports.add(node.exported.name);
          usedImports.push({ target, name: '*' });
        } else {
          reExportAllTargets.push(target);
        }
      }
    }
  }

  const visit = (node, parent, grandParent) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ImportExpression') {
      if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
        if (node.source.value.startsWith('.')) {
          const target = recordDep(node.source.value);
          if (target) {
            if (parent?.type === 'AwaitExpression' && grandParent?.type === 'VariableDeclarator' && grandParent.id?.type === 'ObjectPattern') {
              for (const prop of grandParent.id.properties) {
                usedImports.push({ target, name: (prop.type === 'Property' && prop.key?.name) ? prop.key.name : '*' });
              }
            } else {
              usedImports.push({ target, name: '*' });
            }
          }
        }
      } else {
        nonLiteralDynamicImports.push(`line ${node.loc?.start?.line ?? lineAtOffset(code, node.start)}`);
      }
    }
    forEachAstChild(node, (child) => visit(child, node, parent));
  };
  if (/\bimport\s*\(/.test(code)) visit(ast, null, null);

  return { filePath, ast, deps: [...deps], missingImports, nonLiteralDynamicImports, declaredExports, usedImports, reExportAllTargets, code };
}

function resolveSimpleStaticString(node, stringVars, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'Identifier' && stringVars.has(node.name)) return stringVars.get(node.name);
  if (node.type === 'TemplateLiteral' && node.expressions?.length === 0) {
    return String(node.quasis?.[0]?.value?.cooked ?? '');
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const l = resolveSimpleStaticString(node.left, stringVars, depth + 1);
    const r = resolveSimpleStaticString(node.right, stringVars, depth + 1);
    return (l !== null && r !== null) ? (l + r) : null;
  }
  return null;
}

function getXssMemberName(memberNode, stringVars) {
  if (!memberNode || memberNode.type !== 'MemberExpression') return '';
  if (!memberNode.computed && memberNode.property?.type === 'Identifier') return memberNode.property.name;
  if (memberNode.computed) return resolveSimpleStaticString(memberNode.property, stringVars) || '';
  return '';
}

function isDocumentRef(node, docAliases, stringVars) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'Identifier') return node.name === 'document' || docAliases.has(node.name);
  if (node.type === 'MemberExpression') return getXssMemberName(node, stringVars) === 'document';
  return false;
}

function isDateLikeExpr(node, dateVars) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'ChainExpression') return isDateLikeExpr(node.expression, dateVars);
  if (node.type === 'NewExpression') return node.callee?.type === 'Identifier' && node.callee.name === 'Date';
  if (node.type === 'Identifier') return dateVars.has(node.name);
  if (node.type === 'ConditionalExpression') return isDateLikeExpr(node.consequent, dateVars) || isDateLikeExpr(node.alternate, dateVars);
  if (node.type === 'LogicalExpression') return isDateLikeExpr(node.left, dateVars) || isDateLikeExpr(node.right, dateVars);
  return false;
}

function isDatePrototypeMember(node, stringVars) {
  return node?.type === 'MemberExpression' && node.object?.type === 'Identifier' && node.object.name === 'Date' && getXssMemberName(node, stringVars) === 'prototype';
}

function inspectLocaleOptionsUtc(optsNode, stringVars) {
  if (!optsNode || optsNode.type !== 'ObjectExpression') return { hasDateOpt: false, hasUtcTimeZone: false };
  let hasDateOpt = false;
  let hasUtcTimeZone = false;
  for (const prop of (optsNode.properties || [])) {
    if (prop.type !== 'Property') continue;
    const k = (!prop.computed && prop.key?.type === 'Identifier') ? prop.key.name : (resolveSimpleStaticString(prop.key, stringVars) || '');
    if (DATE_LOCALE_OPT_KEYS.has(k)) hasDateOpt = true;
    if (k === 'timeZone') hasUtcTimeZone = resolveSimpleStaticString(prop.value, stringVars) === 'UTC';
  }
  return { hasDateOpt, hasUtcTimeZone };
}

function decodeHtmlAttrEntities(raw) {
  return String(raw || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function parseEmbeddedSnippetAst(snippet) {
  for (const candidate of [snippet, `({\n${snippet}\n})`]) {
    try { return acorn.parse(candidate, { ecmaVersion: 'latest', sourceType: 'script', locations: true }); } catch (_) {}
  }
  return null;
}

const SCOPE_NODE_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'BlockStatement']);

function scanStrictUtcAst(rootAst, rel, { code = '', baseLine = 1, checkTemplateCode = false, violations }) {
  const scopeWalk = (node, stringVars, dateVars) => {
    if (!node || typeof node !== 'object') return;
    const isScope = SCOPE_NODE_TYPES.has(node.type);
    const nextStr = isScope ? new Map(stringVars) : stringVars;
    const nextDates = isScope ? new Set(dateVars) : dateVars;
    const line = node.loc?.start?.line ? (baseLine + node.loc.start.line - 1) : (code ? (baseLine + lineAtOffset(code, node.start) - 1) : baseLine);

    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
      const s = resolveSimpleStaticString(node.init, nextStr);
      if (s !== null) nextStr.set(node.id.name, s);
      if (isDateLikeExpr(node.init, nextDates)) nextDates.add(node.id.name);
      else nextDates.delete(node.id.name);
    } else if (node.type === 'AssignmentExpression' && node.left?.type === 'Identifier') {
      if (isDateLikeExpr(node.right, nextDates)) nextDates.add(node.left.name);
      else nextDates.delete(node.left.name);
    } else if (node.type === 'CallExpression') {
      const callee = node.callee?.type === 'ChainExpression' ? node.callee.expression : node.callee;
      if (callee?.type === 'MemberExpression') {
        const fnName = getXssMemberName(callee, nextStr);
        if (DATE_LOCALE_METHODS.has(fnName)) {
          if (!inspectLocaleOptionsUtc(node.arguments?.[1], nextStr).hasUtcTimeZone) violations.push(`${rel}:${line} (non-UTC .${fnName}() missing timeZone: 'UTC')`);
        } else if (fnName === 'toLocaleString') {
          const opts = inspectLocaleOptionsUtc(node.arguments?.[1], nextStr);
          if ((isDateLikeExpr(callee.object, nextDates) || opts.hasDateOpt) && !opts.hasUtcTimeZone) {
            violations.push(`${rel}:${line} (non-UTC Date .toLocaleString() missing timeZone: 'UTC')`);
          }
        } else if ((fnName === 'call' || fnName === 'apply') && callee.object?.type === 'MemberExpression') {
          const protoFn = getXssMemberName(callee.object, nextStr);
          if (DATE_LOCALE_METHODS.has(protoFn) || (protoFn === 'toLocaleString' && isDatePrototypeMember(callee.object.object, nextStr))) {
            const optsArg = fnName === 'call' ? node.arguments?.[2] : (node.arguments?.[1]?.type === 'ArrayExpression' ? node.arguments[1].elements?.[1] : null);
            if (!inspectLocaleOptionsUtc(optsArg, nextStr).hasUtcTimeZone) {
              violations.push(`${rel}:${line} (non-UTC Date.prototype.${protoFn}.${fnName}() missing timeZone: 'UTC')`);
            }
          }
        }
      }
    } else if (checkTemplateCode && (node.type === 'TemplateLiteral' || (node.type === 'Literal' && typeof node.value === 'string'))) {
      const joined = node.type === 'TemplateLiteral'
        ? node.quasis.map((q) => String(q.value?.cooked ?? q.value?.raw ?? '')).join('__PAE_EXPR__')
        : node.value;
      if (LOCALE_CALL_RE.test(joined)) {
        let matchedAttr = false;
        ALPINE_ATTR_RE.lastIndex = 0;
        let m;
        while ((m = ALPINE_ATTR_RE.exec(joined)) !== null) {
          if (!LOCALE_CALL_RE.test(m[1])) continue;
          matchedAttr = true;
          const exprLine = line + lineAtOffset(joined, m.index) - 1;
          try {
            const subAst = acorn.parse(`(${decodeHtmlAttrEntities(m[1])})`, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
            scanStrictUtcAst(subAst, rel, { baseLine: exprLine, checkTemplateCode: false, violations });
          } catch (_) {
            violations.push(`${rel}:${exprLine} (unparseable Alpine locale date expression)`);
          }
        }
        if (!matchedAttr) {
          const subAst = parseEmbeddedSnippetAst(joined);
          if (subAst) scanStrictUtcAst(subAst, rel, { baseLine: line, checkTemplateCode: false, violations });
        }
      }
    }
    forEachAstChild(node, (child) => scopeWalk(child, nextStr, nextDates));
  };
  scopeWalk(rootAst, new Map(), new Set());
}

function inspectRuntimeStrictUtcHygiene(ast, rel, { code = '', checkTemplateCode = false } = {}) {
  const violations = [];
  scanStrictUtcAst(ast, rel, { code, baseLine: 1, checkTemplateCode, violations });
  return [...new Set(violations)];
}

export function inspectRuntimeStrictUtcHygieneForTest(ast, rel, opts = {}) {
  return inspectRuntimeStrictUtcHygiene(ast, rel, opts);
}

export function inspectRuntimeRawJsonbHygiene(ast, code, rel) {
  const violations = inspectRawJsonbCore(ast, code, rel);
  const normRel = String(rel || '').replace(/\\/g, '/');
  if (normRel.startsWith('src/') && !normRel.startsWith('src/ui/')) {
    violations.push(...inspectRuntimeStrictUtcHygiene(ast, normRel, { code, checkTemplateCode: false }));
  }
  return violations;
}

/**
 * Enforces R2-GT-P1-04 hard static ban on `x-html`, `innerHTML`, `outerHTML`,
 * `insertAdjacentHTML`, `document.write`/`document.writeln`, and V6 Strict UTC
 * locale date/time formatting across `src/ui/**`, `public/pae-shell.js`, and `public/shell/*.js`.
 */
export function inspectRuntimeDomXssHygiene(ast, rel, { checkHtmlAttr = true, code = '' } = {}) {
  const violations = [];
  const stringVars = new Map();
  const docAliases = new Set();
  const walk = (node, parent, fn) => {
    if (!node || typeof node !== 'object') return;
    fn(node, parent);
    forEachAstChild(node, (child) => walk(child, node, fn));
  };

  walk(ast, null, (node) => {
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
      const s = resolveSimpleStaticString(node.init, stringVars);
      if (s !== null) stringVars.set(node.id.name, s);
      if (isDocumentRef(node.init, docAliases, stringVars)) docAliases.add(node.id.name);
    }
  });

  walk(ast, null, (node, parent) => {
    const line = node.loc?.start?.line ?? (code ? lineAtOffset(code, node.start) : 0);
    if (node.type === 'MemberExpression') {
      const prop = getXssMemberName(node, stringVars);
      if (FORBIDDEN_DOM_XSS_PROPS.has(prop)) {
        violations.push(`${rel}:${line} (forbidden DOM XSS sink .${prop})`);
      } else if (FORBIDDEN_DOC_WRITE_PROPS.has(prop) && isDocumentRef(node.object, docAliases, stringVars)) {
        violations.push(`${rel}:${line} (forbidden DOM XSS sink document.${prop})`);
      }
    } else if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
      const fnName = getXssMemberName(node.callee, stringVars);
      const objName = node.callee.object?.type === 'Identifier' ? node.callee.object.name : '';
      if ((objName === 'Reflect' && (fnName === 'set' || fnName === 'get')) || (objName === 'Object' && fnName === 'defineProperty')) {
        const keyStr = resolveSimpleStaticString(node.arguments?.[1], stringVars);
        if (keyStr && FORBIDDEN_DOM_XSS_PROPS.has(keyStr)) {
          violations.push(`${rel}:${line} (forbidden DOM XSS sink ${objName}.${fnName}(..., '${keyStr}'))`);
        } else if (keyStr && FORBIDDEN_DOC_WRITE_PROPS.has(keyStr) && isDocumentRef(node.arguments?.[0], docAliases, stringVars)) {
          violations.push(`${rel}:${line} (forbidden DOM XSS sink ${objName}.${fnName}(document, '${keyStr}'))`);
        }
      }
    } else if (node.type === 'ObjectPattern') {
      const rhsObj = parent?.type === 'VariableDeclarator' && parent.id === node
        ? parent.init
        : (parent?.type === 'AssignmentExpression' && parent.left === node ? parent.right : null);
      const isFromDoc = isDocumentRef(rhsObj, docAliases, stringVars);
      for (const prop of (node.properties || [])) {
        if (prop.type !== 'Property') continue;
        const k = (!prop.computed && prop.key?.type === 'Identifier')
          ? prop.key.name
          : (resolveSimpleStaticString(prop.key, stringVars) || '');
        if (FORBIDDEN_DOM_XSS_PROPS.has(k)) {
          violations.push(`${rel}:${line} (forbidden DOM XSS destructuring { ${k} })`);
        } else if (isFromDoc && FORBIDDEN_DOC_WRITE_PROPS.has(k)) {
          violations.push(`${rel}:${line} (forbidden DOM XSS destructuring document.{ ${k} })`);
        }
      }
    } else if (checkHtmlAttr) {
      const txt = node.type === 'TemplateElement'
        ? String(node.value?.raw || '')
        : (node.type === 'Literal' && typeof node.value === 'string' ? node.value : '');
      if (txt && X_HTML_ATTR_RE.test(txt)) {
        violations.push(`${rel}:${line} (forbidden Alpine x-html raw HTML injection directive)`);
      }
    }
  });

  const normRel = String(rel || '').replace(/\\/g, '/');
  if (normRel.startsWith('src/ui/') || normRel.startsWith('public/shell/') || normRel === 'public/pae-shell.js') {
    violations.push(...inspectRuntimeStrictUtcHygiene(ast, normRel, { code, checkTemplateCode: normRel.startsWith('src/ui/') }));
  }

  return [...new Set(violations)];
}
