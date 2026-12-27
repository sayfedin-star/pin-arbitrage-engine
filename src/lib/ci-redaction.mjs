/**
 * src/lib/ci-redaction.mjs
 *
 * Pure L0 public-repo commercial secret & niche privacy redaction helpers
 * shared across `src/modules/**` and `scripts/**`.
 *
 * When `process.env.GITHUB_ACTIONS === 'true'` (or `PAE_CI_REDACT === 'true'`, or `force: true`),
 * plaintext keywords, seed queries, campaign folder names, creator `@handles`, and publisher
 * domains are replaced with opaque numeric IDs, counts, and deterministic redaction tokens.
 */

import { PINTEREST_HOSTS } from './pinterest-hosts.mjs';

const INFRA_HOST_ALLOWLIST = new Set([
  PINTEREST_HOSTS.ROOT,
  PINTEREST_HOSTS.WWW,
  PINTEREST_HOSTS.WIDGETS,
  PINTEREST_HOSTS.API,
  PINTEREST_HOSTS.TRENDS,
  'pinimg.com',
  'i.pinimg.com',
  'github.com',
  'api.github.com',
  'api.instabox.sh',
  'api.ipify.org',
  'app.hymum.com'
]);

const MULTI_PART_TLD_SET = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp',
  'com.br', 'co.za', 'co.in', 'com.mx', 'com.sg', 'com.tr', 'com.ar', 'com.es',
  'com.my', 'com.ph', 'com.hk', 'com.tw', 'com.vn', 'com.ua', 'com.pl', 'co.kr',
  'co.il', 'co.id'
]);
const SINGLE_TLD_SET = new Set([
  'com', 'net', 'org', 'io', 'co', 'us', 'uk', 'ca', 'de', 'fr', 'au', 'nl', 'es', 'it', 'jp',
  'be', 'ch', 'at', 'se', 'no', 'dk', 'fi', 'pl', 'pt', 'ie', 'nz', 'in', 'br', 'mx', 'za',
  'kr', 'tw', 'hk', 'sg', 'eu', 'to', 'ly', 'cc', 'ws', 'fm', 'am', 'so', 'sh', 'vc', 'ac',
  'im', 'nu', 'cx', 'la', 'info', 'biz', 'blog', 'shop', 'store', 'site', 'online', 'me', 'tv',
  'gg', 'ai', 'app', 'dev', 'xyz', 'club', 'life', 'style', 'recipes', 'kitchen', 'home',
  'design', 'news', 'media', 'world', 'pro', 'food', 'health', 'fitness', 'cooking', 'diy',
  'craft', 'crafts', 'fashion', 'beauty', 'travel', 'tech', 'cloud', 'digital', 'agency',
  'studio', 'guide', 'tips', 'today', 'live'
]);
// Linear dotted-hostname token matcher (no trailing TLD backtrack); TLD membership is checked in JS.
const GENERIC_DOMAIN_RE = /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\b/gi;
const HANDLE_TOKEN_RE = /(^|[\s([{"':,])@[a-zA-Z0-9_][a-zA-Z0-9._-]{1,63}\b/g;

function hasKnownGenericTld(hostname) {
  const labels = String(hostname || '').toLowerCase().split('.');
  if (labels.length < 2) return false;
  const last = labels[labels.length - 1];
  if (labels.length >= 3 && MULTI_PART_TLD_SET.has(`${labels[labels.length - 2]}.${last}`)) {
    return true;
  }
  return SINGLE_TLD_SET.has(last);
}

const SECRET_FIELD_LIST = [
  'password', 'passwd', 'pwd', 'secret', 'token',
  'shield_pin', 'shield-pin',
  'session_hmac_secret', 'session-hmac-secret',
  'api_secret_key_prev', 'api-secret-key-prev',
  'api_secret_key', 'api-secret-key',
  'api_key', 'api-key', 'apikey', 'x-api-key', 'x_api_key',
  'admin_key', 'admin-key',
  'internal_ingest_key', 'internal-ingest-key',
  'pae_internal_secret', 'pae-internal-secret',
  'pin_arbitrage_secret', 'pin-arbitrage-secret',
  'arbitrage_secret', 'arbitrage-secret',
  'instabox_api_key', 'instabox-api-key', 'ib_api_key', 'ib-api-key',
  'instabox_machine_id', 'instabox-machine-id',
  'github_token', 'github-token', 'github_pat', 'github-pat', 'gh_token', 'gh-token',
  'cookie_encryption_key_prev', 'cookie-encryption-key-prev',
  'cookie_encryption_key', 'cookie-encryption-key',
  'cf_access_client_id', 'cf-access-client-id',
  'cf_access_client_secret', 'cf-access-client-secret',
  'cf_authorization', 'cf-authorization',
  'cf_access_jwt_assertion', 'cf-access-jwt-assertion',
  'cloudflare_api_token', 'cloudflare-api-token',
  'cloudflare_account_id', 'cloudflare-account-id',
  'tunnel_service_token_id', 'tunnel-service-token-id',
  'tunnel_service_token_secret', 'tunnel-service-token-secret',
  'x-pae-edge-auth', 'x_pae_edge_auth',
  'x-pae-csrf', 'x-csrf-token',
  'pae_shield_auth', 'pae_session',
  'pinterest_cookie_enc', 'pinterest_cookie',
  'cookie_enc', 'cookie-enc',
  'vps_ssh_private_key', 'vps-ssh-private-key',
  'vps_deploy_hook_url', 'vps-deploy-hook-url',
  'ssh_private_key', 'ssh-private-key',
  'overnight_alert_webhook_url', 'overnight-alert-webhook-url',
  'dispatch_lease_token', 'dispatch-lease-token',
  'database_url', 'database-url'
];
const SECRET_FIELD_NAMES = SECRET_FIELD_LIST.join('|');
export const getSecretFieldNamesForTest = () => Object.freeze([...SECRET_FIELD_LIST]);

const BEARER_TOKEN_RE = /(Bearer\s+)(?!\[REDACTED(?:_[A-Z0-9_]+)?\]|token(?:\s+(?:or|required|missing|invalid|header|must|is)\b))[^\s,;'"<>]+/gi;
const AUTH_SCHEME_TOKEN_RE = /(\b(?:proxy-)?authorization["']?\s*[=:]\s*(?:["'])?(?:Basic|Digest|Token)\s+)(?!\[REDACTED(?:_[A-Z0-9_]+)?\])[^\s,;'"<>}]+/gi;
const ENC_V1_ENVELOPE_RE = /\benc:v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+\b/g;
const URL_USERINFO_RE = /((?:https?|wss?):\/\/)[^\s"'<>/?#,;)]+@/gi;
const PEM_BEGIN_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY(?: BLOCK)?-----/gi;
const PEM_END_PRIVATE_KEY_RE = /-----END [A-Z0-9 -]{0,40}PRIVATE KEY(?: BLOCK)?-----/gi;
const SECRET_QUERY_PARAM_RE = new RegExp(
  `([?&](?:${SECRET_FIELD_NAMES})=)(?!\\[REDACTED(?:_[A-Z0-9_]+)?\\])[^&\\s"'<>]+`,
  'gi'
);
const SECRET_KV_RE = new RegExp(
  `\\b((?:${SECRET_FIELD_NAMES})["']?\\s*[=:]\\s*)(?!["']?\\[REDACTED(?:_[A-Z0-9_]+)?\\])(?:(["'])(?:(?!\\2)[^\\r\\n])+\\2|[^\\s,;'"&}]+)`,
  'gi'
);

/**
 * Linear O(N) two-pointer PEM private key scrubber (no unanchored dotall regex).
 * Redacts full BEGIN..END private key blocks as well as standalone single-line PEM headers/footers.
 */
function redactPemPrivateKeys(str) {
  if (!str || !str.includes('-----')) return str;
  PEM_BEGIN_PRIVATE_KEY_RE.lastIndex = 0;
  PEM_END_PRIVATE_KEY_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let nextEnd = null;
  let noMoreEnds = false;
  let match;
  while ((match = PEM_BEGIN_PRIVATE_KEY_RE.exec(str)) !== null) {
    const beginStart = match.index;
    const beginEnd = beginStart + match[0].length;
    out += str.slice(cursor, beginStart);
    while (!noMoreEnds && (!nextEnd || nextEnd.index < beginEnd)) {
      if (PEM_END_PRIVATE_KEY_RE.lastIndex < beginEnd) PEM_END_PRIVATE_KEY_RE.lastIndex = beginEnd;
      nextEnd = PEM_END_PRIVATE_KEY_RE.exec(str);
      if (!nextEnd) noMoreEnds = true;
    }
    if (nextEnd && nextEnd.index >= beginEnd) {
      const endEnd = nextEnd.index + nextEnd[0].length;
      out += '[REDACTED_PRIVATE_KEY]';
      cursor = endEnd;
      PEM_BEGIN_PRIVATE_KEY_RE.lastIndex = endEnd;
      nextEnd = null;
    } else {
      out += '[REDACTED_PRIVATE_KEY]';
      cursor = beginEnd;
    }
  }
  PEM_BEGIN_PRIVATE_KEY_RE.lastIndex = 0;
  PEM_END_PRIVATE_KEY_RE.lastIndex = 0;
  const stitched = cursor === 0 ? str : (out + str.slice(cursor));
  return stitched.replace(PEM_END_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]');
}

/**
 * Pure zero-dependency credential & secret redactor shared across HTTP handlers,
 * CI diagnostics, and the bare-Node database WebSocket tunnel/action closure.
 */
export function redactCredentialSecrets(str) {
  if (!str || typeof str !== 'string') return '';
  return redactPemPrivateKeys(str)
    .replace(ENC_V1_ENVELOPE_RE, '[REDACTED_ENC_V1]')
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[REDACTED_DATABASE_URL]')
    .replace(URL_USERINFO_RE, '$1[REDACTED]@')
    .replace(BEARER_TOKEN_RE, '$1[REDACTED_TOKEN]')
    .replace(AUTH_SCHEME_TOKEN_RE, '$1[REDACTED_TOKEN]')
    .replace(/\bibk_[A-Za-z0-9_-]{4,}\b/g, '[REDACTED_INSTABOX_KEY]')
    .replace(/(gh[pousr]_[A-Za-z0-9_]{10,})/gi, '[REDACTED_GH_TOKEN]')
    .replace(/(github_pat_[A-Za-z0-9_]{10,})/gi, '[REDACTED_GH_PAT]')
    .replace(/(_pinterest_sess=)(?:"[^"]*"|'[^']*'|[^;\s"']+)/gi, '$1[REDACTED_COOKIE]')
    .replace(SECRET_QUERY_PARAM_RE, '$1[REDACTED]')
    .replace(SECRET_KV_RE, (_m, prefix, quote) => (
      quote ? `${prefix}${quote}[REDACTED]${quote}` : `${prefix}[REDACTED]`
    ));
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePositiveId(id) {
  if (id === null || id === undefined || id === '') return null;
  const clean = String(id).trim();
  if (!clean) return null;
  if (/^\d+$/.test(clean)) return clean;
  return null;
}

function isAllowedInfraHost(host) {
  const lower = String(host || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!lower) return false;
  if (INFRA_HOST_ALLOWLIST.has(lower)) return true;
  for (const allowed of INFRA_HOST_ALLOWLIST) {
    if (lower.endsWith(`.${allowed}`)) return true;
  }
  return false;
}

/**
 * Returns `true` when CI redaction should be enforced (`GITHUB_ACTIONS=true` or `PAE_CI_REDACT=true`).
 */
export function isCiRedactionEnabled(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const gha = String(source.GITHUB_ACTIONS || '').trim().toLowerCase();
  const explicit = String(source.PAE_CI_REDACT || '').trim().toLowerCase();
  return gha === 'true' || gha === '1' || explicit === 'true' || explicit === '1';
}

/**
 * Formats an opaque summary of numeric IDs & counts for `$GITHUB_STEP_SUMMARY` and CI logs.
 */
export function formatOpaqueIdList(ids, { label = 'Items', prefix = '#', maxVisible = 3 } = {}) {
  const list = Array.isArray(ids) ? ids : [];
  const cleanIds = list
    .map((val) => normalizePositiveId(val))
    .filter(Boolean);
  const total = list.length;
  if (total === 0) return `${label}: 0`;
  if (cleanIds.length === 0) return `${label}: ${total}`;

  const cap = Math.max(1, Math.floor(Number(maxVisible) || 3));
  const shown = cleanIds.slice(0, cap).map((id) => `${prefix}${id}`);
  const remaining = Math.max(0, total - shown.length);
  const suffix = remaining > 0 ? `, +${remaining}` : '';
  return `${label}: ${total} (${shown.join(', ')}${suffix})`;
}

/**
 * Builds an opaque GitHub Actions matrix shard label with zero plaintext keywords, handles, or domains.
 */
export function formatOpaqueShardLabel({
  slot = 1,
  total = 1,
  count = null,
  unit = 'items',
  entityLabel = null,
  entityId = null,
  extra = ''
} = {}) {
  const safeTotal = Math.max(1, Math.floor(Number(total) || 1));
  const safeSlot = Math.max(1, Math.min(safeTotal, Math.floor(Number(slot) || 1)));
  const padWidth = Math.max(2, String(safeTotal).length);
  const slotStr = String(safeSlot).padStart(padWidth, '0');
  const totalStr = String(safeTotal).padStart(padWidth, '0');

  const details = [];
  const safeId = normalizePositiveId(entityId);
  if (entityLabel && safeId) {
    details.push(`${String(entityLabel).trim()} #${safeId}`);
  } else if (entityLabel) {
    details.push(String(entityLabel).trim());
  }
  if (count !== null && count !== undefined && Number.isFinite(Number(count))) {
    details.push(`${Math.max(0, Math.floor(Number(count)))} ${String(unit || 'items').trim()}`);
  }
  const cleanExtra = String(extra || '').trim();
  if (cleanExtra) {
    details.push(cleanExtra);
  }

  return details.length > 0
    ? `Shard ${slotStr}/${totalStr} (${details.join(' · ')})`
    : `Shard ${slotStr}/${totalStr}`;
}

/**
 * Redacts a keyword phrase when CI redaction is active (or `force: true`).
 */
export function redactKeyword(keyword, { id = null, env = process.env, force = false } = {}) {
  const safeId = normalizePositiveId(id);
  if (force || isCiRedactionEnabled(env)) {
    return safeId ? `Keyword #${safeId}` : '[redacted-keyword]';
  }
  const clean = String(keyword || '').trim();
  if (!clean) return safeId ? `Keyword #${safeId}` : '';
  return safeId ? `"${clean}" (#${safeId})` : clean;
}

/**
 * Redacts a creator handle (`@username`) when CI redaction is active (or `force: true`).
 */
export function redactCreator(handle, { id = null, env = process.env, force = false } = {}) {
  const safeId = normalizePositiveId(id);
  if (force || isCiRedactionEnabled(env)) {
    return safeId ? `Creator #${safeId}` : '[redacted-creator]';
  }
  const clean = String(handle || '').trim().replace(/^@+/, '');
  if (!clean) return safeId ? `Creator #${safeId}` : '';
  return safeId ? `@${clean} (#${safeId})` : `@${clean}`;
}

/**
 * Redacts a campaign folder name when CI redaction is active (or `force: true`).
 */
export function redactFolder(name, { id = null, env = process.env, force = false } = {}) {
  const safeId = normalizePositiveId(id);
  if (force || isCiRedactionEnabled(env)) {
    return safeId ? `Folder #${safeId}` : '[redacted-folder]';
  }
  const clean = String(name || '').trim();
  if (!clean) return safeId ? `Folder #${safeId}` : '';
  return safeId ? `"${clean}" (#${safeId})` : clean;
}

/**
 * Redacts a publisher domain when CI redaction is active (or `force: true`).
 */
export function redactDomain(domain, { id = null, env = process.env, force = false } = {}) {
  const safeId = normalizePositiveId(id);
  if (force || isCiRedactionEnabled(env)) {
    return safeId ? `Domain #${safeId}` : '[redacted-domain]';
  }
  const clean = String(domain || '').trim();
  if (!clean) return safeId ? `Domain #${safeId}` : '';
  return safeId ? `${clean} (#${safeId})` : clean;
}

/**
 * Scrubs plaintext keywords, folder names, `@handles`, and non-infrastructure publisher domains
 * from freeform log lines or error messages when CI redaction is active (or `force: true`).
 */
export function redactText(text, {
  keywords = [],
  folders = [],
  handles = [],
  domains = [],
  env = process.env,
  force = false
} = {}) {
  const raw = String(text ?? '');
  if (!raw || (!force && !isCiRedactionEnabled(env))) return raw;

  let out = redactCredentialSecrets(raw);

  const sortedKeywords = [...new Set(
    (Array.isArray(keywords) ? keywords : [])
      .map((k) => String(k || '').trim())
      .filter((k) => k.length >= 2)
  )].sort((a, b) => b.length - a.length);
  for (const kw of sortedKeywords) {
    out = out.replace(new RegExp(escapeRegex(kw), 'gi'), '[redacted-keyword]');
  }

  const sortedFolders = [...new Set(
    (Array.isArray(folders) ? folders : [])
      .map((f) => String(f || '').trim())
      .filter((f) => f.length >= 2)
  )].sort((a, b) => b.length - a.length);
  for (const folder of sortedFolders) {
    out = out.replace(new RegExp(escapeRegex(folder), 'gi'), '[redacted-folder]');
  }

  const sortedHandles = [...new Set(
    (Array.isArray(handles) ? handles : [])
      .map((h) => String(h || '').trim().replace(/^@+/, ''))
      .filter((h) => h.length >= 2)
  )].sort((a, b) => b.length - a.length);
  for (const h of sortedHandles) {
    out = out.replace(new RegExp(`@?${escapeRegex(h)}\\b`, 'gi'), '[redacted-creator]');
  }

  const sortedDomains = [...new Set(
    (Array.isArray(domains) ? domains : [])
      .map((d) => String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
      .filter((d) => d.length >= 3 && !isAllowedInfraHost(d))
  )].sort((a, b) => b.length - a.length);
  for (const d of sortedDomains) {
    out = out.replace(new RegExp(escapeRegex(d), 'gi'), '[redacted-domain]');
  }

  out = out.replace(HANDLE_TOKEN_RE, '$1[redacted-creator]');
  out = out.replace(GENERIC_DOMAIN_RE, (match) => {
    if (!hasKnownGenericTld(match)) return match;
    return isAllowedInfraHost(match) ? match : '[redacted-domain]';
  });

  return out;
}
