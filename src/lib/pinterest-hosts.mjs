/**
 * src/lib/pinterest-hosts.mjs
 *
 * Pure L0 leaf (zero imports) SSOT for canonical Pinterest hostnames, HTTPS origins,
 * host-alias normalization, and Pidgets/breaker host classification.
 */

export const PINTEREST_HOSTS = Object.freeze({
  ROOT: 'pinterest.com',
  WWW: 'www.pinterest.com',
  WIDGETS: 'widgets.pinterest.com',
  TRENDS: 'trends.pinterest.com',
  API: 'api.pinterest.com',
  WWW_AUTH: 'www_auth'
});

export const PINTEREST_ORIGINS = Object.freeze({
  WWW: `https://${PINTEREST_HOSTS.WWW}`,
  WIDGETS: `https://${PINTEREST_HOSTS.WIDGETS}`,
  TRENDS: `https://${PINTEREST_HOSTS.TRENDS}`,
  API: `https://${PINTEREST_HOSTS.API}`
});

const HOST_ALIAS_TO_CANONICAL = Object.freeze(Object.assign(Object.create(null), {
  pidgets: PINTEREST_HOSTS.WIDGETS,
  widgets: PINTEREST_HOSTS.WIDGETS,
  [PINTEREST_HOSTS.WIDGETS]: PINTEREST_HOSTS.WIDGETS,
  www: PINTEREST_HOSTS.WWW,
  [PINTEREST_HOSTS.WWW]: PINTEREST_HOSTS.WWW,
  [PINTEREST_HOSTS.ROOT]: PINTEREST_HOSTS.WWW,
  [PINTEREST_HOSTS.WWW_AUTH]: PINTEREST_HOSTS.WWW_AUTH,
  trends: PINTEREST_HOSTS.TRENDS,
  [PINTEREST_HOSTS.TRENDS]: PINTEREST_HOSTS.TRENDS,
  api: PINTEREST_HOSTS.API,
  [PINTEREST_HOSTS.API]: PINTEREST_HOSTS.API
}));

const WIDGETS_HOST_RE = /^widgets\.pinterest\.(?:[a-z]{2,4}|co\.[a-z]{2}|com\.[a-z]{2})$/;
const TRENDS_HOST_RE = /^trends\.pinterest\.(?:[a-z]{2,4}|co\.[a-z]{2}|com\.[a-z]{2})$/;
const API_HOST_RE = /^api\.pinterest\.(?:[a-z]{2,4}|co\.[a-z]{2}|com\.[a-z]{2})$/;

/**
 * Resolves any Pinterest URL, hostname, or short host alias (`www`, `www_auth`,
 * `pidgets`, `widgets`, `trends`, `api`) to its canonical AIMD/host identifier.
 */
export function resolveCanonicalPinterestHost(urlOrHost) {
  if (!urlOrHost || typeof urlOrHost !== 'string') return PINTEREST_HOSTS.WWW;
  const raw = urlOrHost.trim().toLowerCase();
  if (!raw) return PINTEREST_HOSTS.WWW;
  if (HOST_ALIAS_TO_CANONICAL[raw]) return HOST_ALIAS_TO_CANONICAL[raw];

  let hostname = raw;
  try {
    const parsed = new URL(raw.includes('://') ? raw : `https://${raw}`);
    hostname = parsed.hostname.toLowerCase();
  } catch (_) {
    hostname = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#:]/)[0];
  }

  if (WIDGETS_HOST_RE.test(hostname)) return PINTEREST_HOSTS.WIDGETS;
  if (TRENDS_HOST_RE.test(hostname)) return PINTEREST_HOSTS.TRENDS;
  if (API_HOST_RE.test(hostname)) return PINTEREST_HOSTS.API;
  return PINTEREST_HOSTS.WWW;
}

/**
 * Classifies any Pinterest URL, hostname, or short alias into its isolated
 * circuit-breaker key (`'www' | 'www_auth' | 'pidgets' | 'trends' | 'api'`).
 */
export function resolvePinterestBreakerHostKey(urlOrHost, { isAuth = false } = {}) {
  const canonical = resolveCanonicalPinterestHost(urlOrHost);
  if (canonical === PINTEREST_HOSTS.WIDGETS) return 'pidgets';
  if (canonical === PINTEREST_HOSTS.TRENDS) return 'trends';
  if (canonical === PINTEREST_HOSTS.API) return 'api';
  if (canonical === PINTEREST_HOSTS.WWW_AUTH || isAuth === true) return 'www_auth';
  return 'www';
}

/**
 * Returns `true` iff `hostOrUrl` refers to the public-widget Pidgets host
 * (`'pidgets'`, `'widgets'`, `'widgets.pinterest.com'`, or a `widgets.pinterest.*` URL/hostname).
 */
export function isPidgetsHostAlias(hostOrUrl) {
  if (!hostOrUrl || typeof hostOrUrl !== 'string') return false;
  return resolveCanonicalPinterestHost(hostOrUrl) === PINTEREST_HOSTS.WIDGETS;
}
