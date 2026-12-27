/**
 * scripts/lib/workflow-hygiene-curl-allowlist.mjs
 *
 * Iron Gate G4 YAML `run:` scalar folder & fail-closed `curl`/`wget` allowlist (`<= 418 NL`, 0 SCCs):
 *   1. Properly extracts literal (`|`), folded (`>`, `>-`, `>+`), plain/quoted multiline, and flow-map `run:` scalars.
 *   2. Unconditionally bans all `wget` invocations across workflows & local actions.
 *   3. Enforces a strict fail-closed positive allowlist on any `curl` invocation (static unauthenticated
 *      diagnostic `https://` GET/HEAD only: zero auth/header/body/config flags, zero `$`/`${`/backtick expansions,
 *      zero stdin pipes/redirections, zero indirect/aliased/command-substitution wrappers, zero secret step env).
 */

import {
  collectBalancedFlowMapping,
  extractGhaExpressions,
  normalizeStepLines,
  parseYamlFlowMappingEntries,
  scanYamlSectionEntries
} from './workflow-hygiene-rules.mjs';

const BLOCK_SCALAR_HEADER_RE = /^([|>])(?:[+-](\d*)|(\d+)[+-]?)?$/;
const ALLOWED_CURL_SHORT_FLAGS_RE = /^-[sSf46I]+$/;
const ALLOWED_CURL_LONG_FLAGS = new Set(['--silent', '--show-error', '--fail', '--ipv4', '--ipv6', '--head']);
const ALLOWED_CURL_NUMERIC_FLAGS = new Set(['-m', '--max-time', '--connect-timeout', '--retry', '--retry-delay']);
const POSITIVE_NUM_RE = /^\d+(?:\.\d+)?$/;
const CURL_SENSITIVE_ENV_KEY_RE = /^(?:(?:ALL|HTTP|HTTPS|NO)_PROXY|CURL_|NETRC$|.*(?:SECRET|TOKEN|KEY|PASSWORD|WEBHOOK|COOKIE|DATABASE_URL))/i;
const BARE_SECRETS_RE = /\bsecrets\b/i;

function leadingSpaces(line) {
  let n = 0;
  while (n < line.length && line.charCodeAt(n) === 32) n++;
  return n;
}

function stripInlineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function unquoteYamlRunScalar(raw) {
  const s = String(raw || '').trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\([nrt"\\])/g, (_m, c) => (
      c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c
    ));
  }
  return s;
}

function foldYamlBlockLines(bodyLines, keyIndent, indentHint, style) {
  let baseIndent = indentHint > 0 ? keyIndent + indentHint : -1;
  if (baseIndent === -1) {
    for (const ln of bodyLines) {
      if (ln.trim()) { baseIndent = leadingSpaces(ln); break; }
    }
    if (baseIndent === -1) return '';
  }
  if (style === '|') {
    return bodyLines.map((ln) => (ln.trim() ? ln.slice(Math.min(leadingSpaces(ln), baseIndent)) : '')).join('\n');
  }
  let out = '';
  let blankCount = 0;
  let prevWasMore = false;
  let hasContent = false;
  for (const ln of bodyLines) {
    if (!ln.trim()) { if (hasContent) blankCount++; continue; }
    const ind = leadingSpaces(ln);
    const isMore = style === '>' && ind > baseIndent;
    const stripped = style === '>'
      ? ln.slice(Math.min(ind, baseIndent))
      : stripInlineComment(ln).trim();
    if (!hasContent) {
      out = stripped;
      hasContent = true;
    } else if (blankCount > 0) {
      out += '\n'.repeat(prevWasMore || isMore ? blankCount + 1 : blankCount) + stripped;
      blankCount = 0;
    } else if (prevWasMore || isMore) {
      out += '\n' + stripped;
    } else {
      out += ' ' + stripped;
    }
    prevWasMore = isMore;
  }
  return out;
}

export function extractRunBlocks(yamlText) {
  const lines = String(yamlText || '').split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const flowStep = lines[i].match(/^\s*-\s*(\{.*)$/);
    if (flowStep) {
      const { text, nextIdx } = collectBalancedFlowMapping(lines, i, flowStep[1]);
      const runPair = parseYamlFlowMappingEntries(text).find(([k]) => k === 'run');
      if (runPair) blocks.push({ startLine: i + 1, text: unquoteYamlRunScalar(runPair[1]) });
      i = nextIdx;
      continue;
    }
    const m = lines[i].match(/^( *(?:-\s+)?)run:(.*)$/);
    if (!m) continue;
    const keyIndent = m[1].length;
    const rawInline = m[2].trim();
    const startLine = i + 1;
    const stripped = stripInlineComment(rawInline).trim();
    const blockMatch = stripped.match(BLOCK_SCALAR_HEADER_RE);
    if (blockMatch) {
      const style = blockMatch[1];
      const indentHint = Number(blockMatch[2] || blockMatch[3] || 0);
      const bodyLines = [];
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        if (!next.trim()) { bodyLines.push(''); j++; continue; }
        if (leadingSpaces(next) <= keyIndent) break;
        bodyLines.push(next);
        j++;
      }
      blocks.push({ startLine, text: foldYamlBlockLines(bodyLines, keyIndent, indentHint, style) });
      i = j - 1;
    } else if (!stripped) {
      const bodyLines = [];
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        if (!next.trim()) { bodyLines.push(''); j++; continue; }
        if (leadingSpaces(next) <= keyIndent) break;
        bodyLines.push(next);
        j++;
      }
      blocks.push({ startLine, text: unquoteYamlRunScalar(foldYamlBlockLines(bodyLines, keyIndent, 0, 'plain')) });
      i = j - 1;
    } else {
      const isQuoted = rawInline.startsWith('"') || rawInline.startsWith("'");
      const parts = [isQuoted ? rawInline : stripped];
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        if (!next.trim()) { parts.push(''); j++; continue; }
        if (!isQuoted && /^\s*#/.test(next)) { j++; continue; }
        const ind = leadingSpaces(next);
        if (ind <= keyIndent) break;
        if (!isQuoted && (/^ *[A-Za-z0-9_-]+:\s*/.test(next) || /^ *-\s/.test(next))) break;
        parts.push(isQuoted ? next.trim() : stripInlineComment(next).trim());
        j++;
      }
      const joined = parts.reduce((acc, p) => {
        if (!p) return acc ? `${acc}\n` : '';
        if (!acc) return p;
        return acc.endsWith('\n') ? `${acc}${p}` : `${acc} ${p}`;
      }, '');
      blocks.push({ startLine, text: unquoteYamlRunScalar(joined) });
      i = j - 1;
    }
  }
  return blocks;
}

function stripShellComments(scriptText) {
  const unfolded = String(scriptText || '').replace(/\\\r?\n/g, ' ');
  const outLines = [];
  for (const line of unfolded.split('\n')) {
    if (/^\s*#/.test(line)) continue;
    let quote = null;
    let cut = line.length;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        if (quote === '"' && ch === '\\') { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '\\') { i++; continue; }
      if (ch === "'" || ch === '"') quote = ch;
      else if (ch === '#' && (i === 0 || /[\s;|&(]/.test(line[i - 1]))) { cut = i; break; }
    }
    const cleaned = line.slice(0, cut).trim();
    if (cleaned) outLines.push(cleaned);
  }
  return outLines.join('\n');
}

function parseShellCommands(cleanText) {
  const cmds = [];
  let tokens = [];
  let prevOp = '';
  let hasInputRedir = false;
  let curRaw = '';
  let curVal = '';
  let inTok = false;
  let quote = null;

  const flushTok = () => {
    if (inTok) { tokens.push({ raw: curRaw, value: curVal }); curRaw = ''; curVal = ''; inTok = false; }
  };
  const flushCmd = (op) => {
    flushTok();
    if (tokens.length > 0 || hasInputRedir) {
      cmds.push({ prevOp, nextOp: op, tokens, hasInputRedir });
    }
    tokens = [];
    hasInputRedir = false;
    prevOp = op;
  };

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    const next = cleanText[i + 1] || '';
    if (quote) {
      inTok = true;
      curRaw += ch;
      if (quote === '"' && ch === '\\' && i + 1 < cleanText.length) {
        curRaw += next;
        curVal += next;
        i++;
        continue;
      }
      if (ch === quote) { quote = null; continue; }
      curVal += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; inTok = true; curRaw += ch; continue; }
    if (ch === '\\' && i + 1 < cleanText.length) {
      inTok = true;
      curRaw += ch + next;
      curVal += next;
      i++;
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')') { flushCmd(ch); continue; }
    if (ch === '&' && next === '&') { flushCmd('&&'); i++; continue; }
    if (ch === '|' && next === '|') { flushCmd('||'); i++; continue; }
    if (ch === '|' && next === '&') { flushCmd('|&'); i++; continue; }
    if (ch === '|' || ch === '&') { flushCmd(ch); continue; }
    if (ch === '<') { flushTok(); hasInputRedir = true; continue; }
    if (/\s/.test(ch)) { flushTok(); continue; }
    inTok = true;
    curRaw += ch;
    curVal += ch;
  }
  flushCmd('');
  return cmds;
}

function validateAllowlistedCurlCommand(cmd) {
  if (cmd.prevOp === '|' || cmd.prevOp === '|&') return 'piping stdin into curl is forbidden';
  if (cmd.nextOp === '|' || cmd.nextOp === '|&') return 'piping curl output is forbidden';
  if (cmd.hasInputRedir) return 'stdin/process redirection is forbidden in curl invocation';

  let urlCount = 0;
  for (let i = 1; i < cmd.tokens.length; i++) {
    const arg = cmd.tokens[i].value;
    if (arg.startsWith('-')) {
      if (ALLOWED_CURL_SHORT_FLAGS_RE.test(arg) || ALLOWED_CURL_LONG_FLAGS.has(arg)) continue;
      if (ALLOWED_CURL_NUMERIC_FLAGS.has(arg)) {
        const nextVal = cmd.tokens[i + 1]?.value || '';
        if (!POSITIVE_NUM_RE.test(nextVal)) return `flag "${arg}" requires a static numeric literal`;
        i++;
        continue;
      }
      const eq = arg.indexOf('=');
      if (eq > 0 && ALLOWED_CURL_NUMERIC_FLAGS.has(arg.slice(0, eq)) && POSITIVE_NUM_RE.test(arg.slice(eq + 1))) {
        continue;
      }
      return `flag "${arg}" is not in static diagnostic curl allowlist`;
    }
    let parsed;
    try { parsed = new URL(arg); } catch (_) { return `non-URL positional argument "${arg}" is forbidden`; }
    if (parsed.protocol !== 'https:') return `non-HTTPS URL protocol "${parsed.protocol}" is forbidden`;
    if (parsed.username || parsed.password) return 'embedded URL credentials are forbidden';
    if (parsed.search) return 'URL query parameters are forbidden in static diagnostic curl';
    urlCount++;
    if (urlCount > 1) return 'multiple URLs are forbidden in static diagnostic curl';
  }
  return urlCount === 1 ? null : 'curl must target exactly one static https:// URL';
}

function containsToolWord(cleanText, toolRe) {
  if (toolRe.test(cleanText)) return true;
  const normalized = cleanText.replace(/['"]/g, '').replace(/\\([A-Za-z])/g, '$1');
  return toolRe.test(normalized);
}

export function checkRunBlockCurlAllowlist(label, block, errors) {
  const cleanText = stripShellComments(block.text);
  if (!cleanText) return;
  if (containsToolWord(cleanText, /\bwget\b/i)) {
    errors.push(`${label}:${block.startLine}: [Gate G4] forbidden wget invocation in run: block — use a bare-Node script reading process.env instead.`);
    return;
  }
  if (!containsToolWord(cleanText, /\bcurl\b/i)) return;
  const fail = (reason) => {
    errors.push(`${label}:${block.startLine}: [Gate G4] forbidden secret/auth header in curl argv / non-allowlisted curl invocation (${reason}) — only static unauthenticated diagnostic curl calls are allowed; use a bare-Node script reading process.env instead.`);
  };
  if (/[$`]/.test(cleanText)) {
    fail('shell variable or command substitution expansion is forbidden in curl run: block');
    return;
  }
  const cmds = parseShellCommands(cleanText);
  let sawDirectCurl = false;
  for (const cmd of cmds) {
    if (cmd.tokens.length === 0) continue;
    if (cmd.tokens[0].raw === 'curl') {
      sawDirectCurl = true;
      const err = validateAllowlistedCurlCommand(cmd);
      if (err) { fail(err); return; }
      continue;
    }
    const mentionsCurl = cmd.tokens.some((t) => containsToolWord(t.raw, /\bcurl\b/i) || containsToolWord(t.value, /\bcurl\b/i));
    if (mentionsCurl) {
      fail('indirect, aliased, or obfuscated curl invocation is forbidden');
      return;
    }
  }
  if (!sawDirectCurl) fail('non-direct curl reference is forbidden');
}

export function checkStepCurlEnvContext(label, stepLines, errors) {
  const norm = normalizeStepLines(stepLines);
  const blocks = extractRunBlocks(norm.join('\n'));
  const hasCurl = blocks.some((b) => containsToolWord(stripShellComments(b.text), /\bcurl\b/i));
  if (!hasCurl) return;
  const secIndent = (stepLines[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
  const envEntries = scanYamlSectionEntries(norm, secIndent, 'env');
  const flowStep = stepLines[0].match(/^\s*-\s*(\{.*)$/);
  if (flowStep) {
    const envPair = parseYamlFlowMappingEntries(flowStep[1]).find(([k]) => k === 'env');
    if (envPair) envEntries.push(...parseYamlFlowMappingEntries(envPair[1]));
  }
  for (const [k, v] of envEntries) {
    const hasSecretExpr = extractGhaExpressions(v).some((e) => BARE_SECRETS_RE.test(e)) || BARE_SECRETS_RE.test(v);
    if (hasSecretExpr || CURL_SENSITIVE_ENV_KEY_RE.test(k)) {
      errors.push(`${label}: [Gate G4] forbidden secret/auth header in curl argv / sensitive step env "${k}" on curl step — isolate static diagnostic curl from secret/proxy env context.`);
      return;
    }
  }
}
