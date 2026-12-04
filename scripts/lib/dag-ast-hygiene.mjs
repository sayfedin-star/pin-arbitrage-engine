/**
 * scripts/lib/dag-ast-hygiene.mjs
 *
 * Acorn AST file collector, import/export parser, and test/runtime hygiene inspectors
 * extracted from `scripts/check-module-dag.mjs` to enforce `< 500 LOC` per script module.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import * as acorn from 'acorn';
import { inspectRuntimeRawJsonbHygiene } from './dag-jsonb-hygiene.mjs';

export { inspectRuntimeRawJsonbHygiene };

const ALLOWED_TEST_FS_PROMISES_IMPORTS = new Set(['mkdtemp', 'writeFile', 'rm']);
const FORBIDDEN_TEST_FS_IDENTIFIERS = new Set(['readFileSync', 'readFile', 'createReadStream', 'openSync']);
const FORBIDDEN_TEST_FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);
const FORBIDDEN_TEST_DYNAMIC_IMPORT_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'module', 'node:module']);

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

const NON_PUBLIC_IPV4_BLOCKLIST = (() => {
  const bl = new net.BlockList();
  for (const [ip, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
  ]) bl.addSubnet(ip, prefix, 'ipv4');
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

export function collectMjsFiles(rootDir, relativeDirs) {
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

export function walkAllTestFiles(rootDir) {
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

export function parseModuleInfo(filePath) {
  const code = fs.readFileSync(filePath, 'utf8');
  const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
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
              collectBindingNames(decl.id, declaredExports);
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

  return { filePath, ast, deps: [...deps], missingImports, nonLiteralDynamicImports, declaredExports, usedImports, reExportAllTargets, code };
}

function getMemberPropertyName(memberNode) {
  if (!memberNode || memberNode.type !== 'MemberExpression') return '';
  if (!memberNode.computed && memberNode.property?.type === 'Identifier') return memberNode.property.name;
  if (memberNode.computed && memberNode.property?.type === 'Literal' && typeof memberNode.property.value === 'string') {
    return memberNode.property.value;
  }
  if (
    memberNode.computed &&
    memberNode.property?.type === 'TemplateLiteral' &&
    memberNode.property.expressions?.length === 0 &&
    memberNode.property.quasis?.length === 1
  ) {
    return String(memberNode.property.quasis[0]?.value?.cooked ?? memberNode.property.quasis[0]?.value?.raw ?? '');
  }
  return '';
}

function getPropertyKeyName(propNode) {
  if (!propNode || propNode.type !== 'Property') return '';
  if (!propNode.computed && propNode.key?.type === 'Identifier') return propNode.key.name;
  if (propNode.key?.type === 'Literal' && typeof propNode.key.value === 'string') return propNode.key.value;
  if (propNode.key?.type === 'TemplateLiteral' && propNode.key.expressions?.length === 0 && propNode.key.quasis?.length === 1) {
    return String(propNode.key.quasis[0]?.value?.cooked ?? propNode.key.quasis[0]?.value?.raw ?? '');
  }
  return '';
}

function isProcessObject(objNode, processAliases = null) {
  if (!objNode) return false;
  if (objNode.type === 'Identifier' && (objNode.name === 'process' || processAliases?.has(objNode.name))) return true;
  if (objNode.type === 'MemberExpression' && getMemberPropertyName(objNode) === 'process') return true;
  return false;
}

function extractStaticStringLiteral(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions?.length === 0 && node.quasis?.length === 1) {
    return String(node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw ?? '');
  }
  return null;
}

function unwrapCallee(node) {
  if (node?.type === 'SequenceExpression' && Array.isArray(node.expressions) && node.expressions.length > 0) {
    return unwrapCallee(node.expressions[node.expressions.length - 1]);
  }
  return node;
}

function isModuleImportExpr(node) {
  if (!node) return false;
  const unwrapped = node.type === 'AwaitExpression' ? node.argument : node;
  if (unwrapped?.type !== 'ImportExpression') return false;
  const src = extractStaticStringLiteral(unwrapped.source);
  return src === 'module' || src === 'node:module';
}

export function inspectTestFileAstHygiene(ast, code, { isMockHarness = false } = {}) {
  let hasFsReadViolation = false;
  let hasPublicIpViolation = false;

  if (/\breadFileSync\b/.test(code)) hasFsReadViolation = true;
  if (code.includes('93.184.216.34')) hasPublicIpViolation = true;

  const createRequireBindings = new Set();
  const requireBindings = new Set();
  const processAliases = new Set();
  const builtinModuleBindings = new Set();
  const isCreateRequireCall = (callNode) => {
    if (!callNode || callNode.type !== 'CallExpression') return false;
    const c = callNode.callee;
    if (c?.type === 'Identifier' && (c.name === 'createRequire' || createRequireBindings.has(c.name))) return true;
    if (c?.type === 'MemberExpression' && getMemberPropertyName(c) === 'createRequire') return true;
    return false;
  };
  const isBuiltinModuleRef = (node) => {
    if (!node) return false;
    if (node.type === 'Identifier' && builtinModuleBindings.has(node.name)) return true;
    return node.type === 'MemberExpression' &&
      getMemberPropertyName(node) === 'getBuiltinModule' &&
      isProcessObject(node.object, processAliases);
  };
  const walkAll = (node, parent, fn) => {
    if (!node || typeof node !== 'object') return;
    fn(node, parent);
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const child of val) {
          if (child && typeof child === 'object' && child.type) walkAll(child, node, fn);
        }
      } else if (val && typeof val === 'object' && val.type) {
        walkAll(val, node, fn);
      }
    }
  };
  const recordBindingInit = (lhs, rhs) => {
    if (!lhs || !rhs) return;
    if (lhs.type === 'Identifier') {
      if (isProcessObject(rhs, processAliases)) processAliases.add(lhs.name);
      if (rhs.type === 'MemberExpression' && getMemberPropertyName(rhs) === 'getBuiltinModule' && isProcessObject(rhs.object, processAliases)) {
        builtinModuleBindings.add(lhs.name);
      }
      if (rhs.type === 'MemberExpression' && getMemberPropertyName(rhs) === 'createRequire') createRequireBindings.add(lhs.name);
      if (isCreateRequireCall(rhs)) requireBindings.add(lhs.name);
    } else if (lhs.type === 'ObjectPattern') {
      for (const prop of (lhs.properties || [])) {
        if (prop.type !== 'Property') continue;
        const k = getPropertyKeyName(prop);
        if (k === 'process') {
          if (prop.value?.type === 'ObjectPattern') recordBindingInit(prop.value, { type: 'Identifier', name: 'process' });
          else {
            const pName = prop.value?.type === 'Identifier' ? prop.value.name : (prop.value?.type === 'AssignmentPattern' && prop.value.left?.type === 'Identifier' ? prop.value.left.name : '');
            if (pName) processAliases.add(pName);
          }
          continue;
        }
        const localName = prop.value?.type === 'Identifier' ? prop.value.name : (prop.value?.type === 'AssignmentPattern' && prop.value.left?.type === 'Identifier' ? prop.value.left.name : '');
        if (!localName) continue;
        if (k === 'getBuiltinModule' && isProcessObject(rhs, processAliases)) builtinModuleBindings.add(localName);
        if (k === 'createRequire' && (isModuleImportExpr(rhs) || rhs.type === 'Identifier')) createRequireBindings.add(localName);
      }
    } else if (lhs.type === 'ArrayPattern' && rhs.type === 'ArrayExpression') {
      const len = Math.min(lhs.elements?.length || 0, rhs.elements?.length || 0);
      for (let i = 0; i < len; i++) {
        if (lhs.elements[i] && rhs.elements[i]) recordBindingInit(lhs.elements[i], rhs.elements[i]);
      }
    }
  };
  if (!isMockHarness) {
    walkAll(ast, null, (node) => {
      if (node.type === 'ImportDeclaration') {
        const src = String(node.source?.value || '');
        if (src === 'module' || src === 'node:module') {
          for (const spec of (node.specifiers || [])) {
            if (spec.type === 'ImportSpecifier' && spec.imported?.name === 'createRequire' && spec.local?.name) {
              createRequireBindings.add(spec.local.name);
            }
          }
        }
      }
    });
    for (let pass = 0; pass < 2; pass++) {
      walkAll(ast, null, (node) => {
        if (node.type === 'VariableDeclarator') recordBindingInit(node.id, node.init);
        else if (node.type === 'AssignmentExpression' && node.operator === '=') recordBindingInit(node.left, node.right);
      });
    }
  }

  walkAll(ast, null, (node, parent) => {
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
      } else if ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') && node.source?.type === 'Literal') {
        const src = String(node.source.value || '');
        if (FORBIDDEN_TEST_FS_MODULES.has(src)) hasFsReadViolation = true;
      } else if (node.type === 'ImportExpression') {
        const src = extractStaticStringLiteral(node.source);
        if (src && FORBIDDEN_TEST_DYNAMIC_IMPORT_MODULES.has(src)) {
          hasFsReadViolation = true;
        }
      } else if (node.type === 'CallExpression') {
        const callee = unwrapCallee(node.callee);
        const checkModArg = (argNode) => {
          const val = extractStaticStringLiteral(argNode);
          return val === null || FORBIDDEN_TEST_FS_MODULES.has(val);
        };
        if (
          isCreateRequireCall({ ...node, callee }) ||
          (callee?.type === 'Identifier' && requireBindings.has(callee.name)) ||
          isBuiltinModuleRef(callee)
        ) {
          if (checkModArg(node.arguments?.[0])) hasFsReadViolation = true;
        } else if (callee?.type === 'MemberExpression') {
          const prop = getMemberPropertyName(callee);
          const fnObj = unwrapCallee(callee.object);
          if ((prop === 'call' || prop === 'apply') && (isBuiltinModuleRef(fnObj) || (fnObj?.type === 'Identifier' && (requireBindings.has(fnObj.name) || createRequireBindings.has(fnObj.name))))) {
            const modArg = prop === 'call'
              ? node.arguments?.[1]
              : (node.arguments?.[1]?.type === 'ArrayExpression' ? node.arguments[1].elements?.[0] : null);
            if (checkModArg(modArg)) hasFsReadViolation = true;
          } else if (prop === 'apply' && fnObj?.type === 'Identifier' && fnObj.name === 'Reflect') {
            const targetFn = unwrapCallee(node.arguments?.[0]);
            if (isBuiltinModuleRef(targetFn) || (targetFn?.type === 'Identifier' && (requireBindings.has(targetFn.name) || createRequireBindings.has(targetFn.name)))) {
              const argsArr = node.arguments?.[2];
              const modArg = argsArr?.type === 'ArrayExpression' ? argsArr.elements?.[0] : null;
              if (checkModArg(modArg)) hasFsReadViolation = true;
            }
          }
        }
      } else if (node.type === 'Identifier' && FORBIDDEN_TEST_FS_IDENTIFIERS.has(node.name)) {
        const isObjPropKey = parent?.type === 'Property' && parent.key === node && !parent.computed;
        if (!isObjPropKey) hasFsReadViolation = true;
      }
    }

    if (node.type === 'Literal' && typeof node.value === 'string') {
      if (containsPublicIpv4Url(node.value)) hasPublicIpViolation = true;
      if (
        parent?.type === 'Property' &&
        parent.value === node &&
        (parent.key?.name === 'host' || parent.key?.name === 'hostname') &&
        isPublicIpv4(node.value.trim())
      ) {
        hasPublicIpViolation = true;
      }
    } else if (node.type === 'TemplateElement' && typeof node.value?.raw === 'string') {
      if (containsPublicIpv4Url(node.value.raw)) hasPublicIpViolation = true;
    }
  });
  return { hasFsReadViolation, hasPublicIpViolation };
}
