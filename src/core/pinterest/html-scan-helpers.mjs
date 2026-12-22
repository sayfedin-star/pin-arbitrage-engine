/**
 * src/core/pinterest/html-scan-helpers.mjs
 *
 * Strictly O(N) linear HTML/XML/CDATA tag & attribute scanners (`<= 160 NL`, zero regex backtracking).
 * Shared across `pin-html-extractor.mjs`, `pin-ssr-tree.mjs`, `creators-ssr.mjs`, and `creators-rss.mjs`.
 */

function isHtmlTagBoundaryCode(code) {
  return (
    code === 62 || // '>'
    code === 47 || // '/'
    code === 32 || // ' '
    code === 9 ||  // '\t'
    code === 10 || // '\n'
    code === 13 || // '\r'
    code === 12    // '\f'
  );
}

function isAsciiSpaceCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

/**
 * Extracts a named attribute's raw value from a single HTML opening tag (`<meta ...>`, `<script ...>`)
 * in strict O(tag.length) time with zero regexes. Attribute name matching is ASCII case-insensitive.
 */
export function getTagAttributeValue(openTag, attrName) {
  if (!openTag || !attrName) return undefined;
  const target = String(attrName).toLowerCase();
  const len = openTag.length;
  let i = 0;

  while (i < len && openTag.charCodeAt(i) !== 60) i++; // '<'
  if (i >= len) return undefined;
  i++;
  while (i < len && !isHtmlTagBoundaryCode(openTag.charCodeAt(i))) i++; // skip tag name

  while (i < len) {
    while (i < len && (isAsciiSpaceCode(openTag.charCodeAt(i)) || openTag.charCodeAt(i) === 47)) i++;
    if (i >= len || openTag.charCodeAt(i) === 62) break;

    const nameStart = i;
    while (i < len) {
      const c = openTag.charCodeAt(i);
      if (c === 61 || c === 62 || c === 47 || isAsciiSpaceCode(c)) break;
      i++;
    }
    const name = openTag.slice(nameStart, i).toLowerCase();
    while (i < len && isAsciiSpaceCode(openTag.charCodeAt(i))) i++;

    let val = '';
    if (i < len && openTag.charCodeAt(i) === 61) { // '='
      i++;
      while (i < len && isAsciiSpaceCode(openTag.charCodeAt(i))) i++;
      if (i < len && (openTag.charCodeAt(i) === 34 || openTag.charCodeAt(i) === 39)) {
        const quote = openTag.charCodeAt(i++);
        const valStart = i;
        while (i < len && openTag.charCodeAt(i) !== quote) i++;
        val = openTag.slice(valStart, i);
        if (i < len && openTag.charCodeAt(i) === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !isAsciiSpaceCode(openTag.charCodeAt(i)) && openTag.charCodeAt(i) !== 62) i++;
        val = openTag.slice(valStart, i);
      }
    }

    if (name === target) return val;
  }

  return undefined;
}

/**
 * Strictly length-preserving lowercaser guaranteeing 1:1 UTF-16 index parity with `str`.
 * `U+0130` (Turkish `İ`) is the sole Unicode code point whose `.toLowerCase()` expands length (1 -> 2).
 */
export function toAsciiLower(str) {
  return (str.indexOf('\u0130') === -1 ? str : str.replace(/\u0130/g, 'i')).toLowerCase();
}

/**
 * Extracts all `<script ...>...</script>` blocks in a single linear O(N) `indexOf` pass.
 */
export function extractScriptBlocks(html, preLowered = null) {
  if (!html || typeof html !== 'string') return [];
  const lower = typeof preLowered === 'string' && preLowered.length === html.length ? preLowered : toAsciiLower(html);
  const len = html.length;
  const blocks = [];
  let pos = 0;

  while (pos < len) {
    const openIdx = lower.indexOf('<script', pos);
    if (openIdx === -1) break;
    const afterName = openIdx + 7;
    if (afterName < len && !isHtmlTagBoundaryCode(lower.charCodeAt(afterName))) {
      pos = afterName;
      continue;
    }
    const tagEnd = lower.indexOf('>', afterName);
    if (tagEnd === -1) break;
    const closeIdx = lower.indexOf('</script', tagEnd + 1);
    if (closeIdx === -1) break;
    const closeEnd = lower.indexOf('>', closeIdx + 8);
    if (closeEnd === -1) break;
    blocks.push({
      openTag: html.slice(openIdx, tagEnd + 1),
      body: html.slice(tagEnd + 1, closeIdx)
    });
    pos = closeEnd + 1;
  }

  return blocks;
}

/**
 * Extracts all `<meta ...>` opening tags in a single linear O(N) `indexOf` pass.
 */
export function extractMetaTags(html, preLowered = null) {
  if (!html || typeof html !== 'string') return [];
  const lower = typeof preLowered === 'string' && preLowered.length === html.length ? preLowered : toAsciiLower(html);
  const len = html.length;
  const tags = [];
  let pos = 0;

  while (pos < len) {
    const openIdx = lower.indexOf('<meta', pos);
    if (openIdx === -1) break;
    const afterName = openIdx + 5;
    if (afterName < len && !isHtmlTagBoundaryCode(lower.charCodeAt(afterName))) {
      pos = afterName;
      continue;
    }
    const tagEnd = lower.indexOf('>', afterName);
    if (tagEnd === -1) break;
    tags.push(html.slice(openIdx, tagEnd + 1));
    pos = tagEnd + 1;
  }

  return tags;
}

/**
 * Extracts inner text for all non-nested `<tagName ...>...</tagName>` XML blocks in O(N).
 */
export function extractXmlBlocks(xml, tagName) {
  if (!xml || typeof xml !== 'string' || !tagName) return [];
  const tagLower = toAsciiLower(String(tagName));
  const openNeedle = `<${tagLower}`;
  const closeNeedle = `</${tagLower}`;
  const lower = toAsciiLower(xml);
  const len = xml.length;
  const blocks = [];
  let pos = 0;

  while (pos < len) {
    const openIdx = lower.indexOf(openNeedle, pos);
    if (openIdx === -1) break;
    const afterName = openIdx + openNeedle.length;
    if (afterName < len && !isHtmlTagBoundaryCode(lower.charCodeAt(afterName))) {
      pos = afterName;
      continue;
    }
    const tagEnd = lower.indexOf('>', afterName);
    if (tagEnd === -1) break;
    if (xml.charCodeAt(tagEnd - 1) === 47) { // self-closing '/>'
      pos = tagEnd + 1;
      continue;
    }
    const closeIdx = lower.indexOf(closeNeedle, tagEnd + 1);
    if (closeIdx === -1) break;
    const closeEnd = lower.indexOf('>', closeIdx + closeNeedle.length);
    if (closeEnd === -1) break;
    blocks.push(xml.slice(tagEnd + 1, closeIdx));
    pos = closeEnd + 1;
  }

  return blocks;
}

/**
 * Extracts the first matching `<tagName ...>...</tagName>` inner content in O(N) time.
 */
export function extractXmlTagInner(xml, tagName) {
  if (!xml || typeof xml !== 'string' || !tagName) return null;
  const tagLower = toAsciiLower(String(tagName));
  const openNeedle = `<${tagLower}`;
  const closeNeedle = `</${tagLower}`;
  const lower = toAsciiLower(xml);
  const len = xml.length;
  let pos = 0;

  while (pos < len) {
    const openIdx = lower.indexOf(openNeedle, pos);
    if (openIdx === -1) return null;
    const afterName = openIdx + openNeedle.length;
    if (afterName < len && !isHtmlTagBoundaryCode(lower.charCodeAt(afterName))) {
      pos = afterName;
      continue;
    }
    const tagEnd = lower.indexOf('>', afterName);
    if (tagEnd === -1) return null;
    if (xml.charCodeAt(tagEnd - 1) === 47) {
      pos = tagEnd + 1;
      continue;
    }
    const closeIdx = lower.indexOf(closeNeedle, tagEnd + 1);
    if (closeIdx === -1) return null;
    const closeEnd = lower.indexOf('>', closeIdx + closeNeedle.length);
    if (closeEnd === -1) return null;
    return xml.slice(tagEnd + 1, closeIdx);
  }

  return null;
}

/**
 * Unwraps the first `<![CDATA[...]]>` wrapper (case-insensitive) in O(N) time without regexes.
 */
export function unwrapXmlCdata(raw) {
  const str = String(raw || '');
  const lower = toAsciiLower(str);
  const start = lower.indexOf('<![cdata[');
  if (start === -1) return str.trim();
  const end = str.indexOf(']]>', start + 9);
  if (end === -1) return str.trim();
  return (str.slice(0, start) + str.slice(start + 9, end) + str.slice(end + 3)).trim();
}

const MAX_RELAY_FIRST_ARG_SCAN = 16_384;

function isValidUnquotedJsonChar(code) {
  return (
    code === 32 || code === 9 || code === 10 || code === 13 ||
    code === 123 || code === 125 || code === 91 || code === 93 ||
    code === 58 || code === 44 || code === 34 ||
    code === 45 || code === 43 || code === 46 ||
    (code >= 48 && code <= 57) ||
    code === 116 || code === 114 || code === 117 || code === 101 ||
    code === 102 || code === 97 || code === 108 || code === 115 ||
    code === 110 || code === 69
  );
}

/**
 * Extracts all JSON payloads from __PWS_RELAY_REGISTER_COMPLETED_REQUEST__(requestId, payload)
 * calls using strictly O(N) quote/escape-aware balanced brace parsing.
 */
export function extractRelayCompletedPayloads(rawHtml) {
  if (!rawHtml || typeof rawHtml !== 'string') return [];
  const html = rawHtml.length > 4000000 ? rawHtml.slice(0, 4000000) : rawHtml;
  const relayPrefix = '__PWS_RELAY_REGISTER_COMPLETED_REQUEST__';
  const results = [];
  let searchPos = 0;
  let remainingBudget = Math.max(65_536, html.length * 2);

  while (remainingBudget > 0 && (searchPos = html.indexOf(relayPrefix, searchPos)) !== -1) {
    let cursor = searchPos + relayPrefix.length;
    while (cursor < html.length && html.charCodeAt(cursor) <= 32) cursor++;
    if (cursor >= html.length || html.charCodeAt(cursor) !== 40) {
      searchPos = cursor > searchPos ? cursor : (searchPos + relayPrefix.length);
      continue;
    }

    let argDepth = 0;
    let argQuote = null;
    let argEscaped = false;
    let firstComma = -1;
    let nextJump = -1;
    const argScanEnd = Math.min(html.length, cursor + 1 + MAX_RELAY_FIRST_ARG_SCAN);
    for (let i = cursor + 1; i < argScanEnd; i++) {
      if (--remainingBudget <= 0) return results;
      const ch = html[i];
      if (argQuote) {
        if (argEscaped) argEscaped = false;
        else if (ch === '\\') argEscaped = true;
        else if (ch === argQuote) argQuote = null;
      } else if (ch === '"' || ch === "'" || ch === '`') {
        argQuote = ch;
      } else if (ch === '_' && html.startsWith(relayPrefix, i)) {
        nextJump = i;
        break;
      } else if (ch === '<' && (html.startsWith('</script', i) || html.startsWith('</SCRIPT', i))) {
        nextJump = i + 8;
        break;
      } else if (ch === '(' || ch === '{' || ch === '[') {
        argDepth++;
      } else if (ch === '}' || ch === ']') {
        if (argDepth > 0) argDepth--;
      } else if (ch === ')') {
        if (argDepth === 0) { nextJump = i + 1; break; }
        argDepth--;
      } else if (ch === ',' && argDepth === 0) {
        firstComma = i;
        break;
      }
    }

    if (firstComma === -1) {
      searchPos = nextJump !== -1 ? nextJump : argScanEnd;
      continue;
    }

    let braceStart = firstComma + 1;
    while (braceStart < html.length && html.charCodeAt(braceStart) <= 32) braceStart++;
    if (braceStart >= html.length || html.charCodeAt(braceStart) !== 123) {
      searchPos = firstComma + 1;
      continue;
    }

    let depth = 0;
    let inString = false;
    let isEscaped = false;
    let foundEnd = -1;
    let abortPos = -1;
    for (let i = braceStart; i < html.length; i++) {
      if (--remainingBudget <= 0) return results;
      const code = html.charCodeAt(i);
      if (inString) {
        if (isEscaped) isEscaped = false;
        else if (code === 92) isEscaped = true;
        else if (code === 34) inString = false;
      } else if (code === 34) {
        inString = true;
      } else if (code === 123) {
        depth++;
      } else if (code === 125) {
        depth--;
        if (depth === 0) { foundEnd = i + 1; break; }
      } else if (!isValidUnquotedJsonChar(code)) {
        abortPos = i;
        break;
      }
    }

    if (foundEnd === -1) {
      searchPos = abortPos !== -1 ? abortPos : html.length;
      continue;
    }
    searchPos = foundEnd;
    try {
      const parsed = JSON.parse(html.slice(braceStart, foundEnd));
      if (parsed && typeof parsed === 'object') results.push(parsed);
    } catch (_) {}
  }

  return results;
}
