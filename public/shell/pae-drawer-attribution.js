/**
 * Pin Arbitrage Engine — Pin Dossier Drawer Attribution & Shared-Host Guard
 * (`public/shell/pae-drawer-attribution.js`)
 *
 * Standalone browser script concatenated into `/pae-shell.js` by `src/ui/shell-asset.mjs`.
 * Centralizes shared multi-tenant host detection and zero-404 attribution resolution
 * for slide-over Pin Dossier drawers (`src/ui/pin-dossier-drawer.mjs`).
 */
(function initPaeDrawerAttribution(globalScope) {
  'use strict';

  var win = typeof globalScope !== 'undefined' ? globalScope : (typeof window !== 'undefined' ? window : null);
  if (!win) return;

  var SHARED_MULTI_TENANT_HOSTS = [
    'amazon.com', 'amzn.com', 'amzn.to', 'amzn.eu', 'amzn.asia', 'a.co',
    'etsy.com', 'etsy.me', 'ebay.com', 'walmart.com', 'target.com',
    'aliexpress.com', 'temu.com', 'shein.com', 'redbubble.com', 'zazzle.com',
    'society6.com', 'teacherspayteachers.com', 'payhip.com', 'shopmy.us',
    'myshop.my', 'selar.co', 'stan.store', 'gumroad.com', 'shopltk.com',
    'ltk.app', 'liketoknow.it', 'rstyle.me', 'rewardstyle.com', 'shopstyle.com',
    'shopstyle.it', 'shareasale.com', 'myshopify.com', 'shopify.com', 'ko-fi.com',
    'patreon.com', 'buymeacoffee.com', 'linktr.ee', 'tr.ee', 'beacons.ai',
    'blogspot.com', 'canva.site', 'my.canva.site', 'canva.com', 'substack.com',
    'medium.com', 'wordpress.com', 'wixsite.com', 'squarespace.com', 'carrd.co',
    'bio.site', 'lnk.bio', 'msha.ke', 'campsite.bio', 'taplink.cc', 'hoo.be',
    'snipfeed.co', 'facebook.com', 'fb.com', 'youtube.com', 'youtu.be',
    'instagram.com', 'tiktok.com', 'bit.ly', 'tinyurl.com', 't.co',
    'pinterest.com', 'pin.it'
  ];

  var SHARED_HOSTS_MAP = Object.create(null);
  for (var i = 0; i < SHARED_MULTI_TENANT_HOSTS.length; i++) {
    SHARED_HOSTS_MAP[SHARED_MULTI_TENANT_HOSTS[i]] = true;
  }

  var REGIONAL_SHARED_RE = /(?:^|\.)(?:(?:amazon|blogspot|ebay|pinterest)\.[a-z]{2,3}(?:\.[a-z]{2})?|pinterest\.[a-z.]+|pinimg\.[a-z.]+|pin\.it)$/;

  function cleanHandle(val) {
    return String(val == null ? '' : val).replace(/^@+/, '').trim();
  }

  function isSharedMultiTenantHost(domain, dossier) {
    if (dossier && typeof dossier === 'object') {
      if ((dossier.domain_summary && dossier.domain_summary.is_shared_host === true) || dossier.is_shared_host === true) {
        return true;
      }
    }
    var host = String(domain == null ? '' : domain)
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .split(/[/?#:]/)[0]
      .replace(/^www\.|\.+$/g, '');
    if (!host) return false;
    if (REGIONAL_SHARED_RE.test(host)) return true;
    while (host) {
      if (SHARED_HOSTS_MAP[host]) return true;
      var dot = host.indexOf('.');
      host = dot < 0 ? '' : host.slice(dot + 1);
    }
    return false;
  }

  function buildCreatorLink(handle, isTracked, isPersonal) {
    var clean = cleanHandle(handle);
    if (!clean) return { href: '#', isExternal: false, target: null, rel: null };
    var nav = win.PAE && win.PAE.nav;
    if (nav && typeof nav.creatorLinkMeta === 'function') {
      return nav.creatorLinkMeta(clean, { tracked: Boolean(isTracked), is_personal_account: Boolean(isPersonal) });
    }
    var allowStudio = Boolean(isTracked && !isPersonal);
    return {
      href: allowStudio ? ('/creators/@' + encodeURIComponent(clean)) : ('https://www.pinterest.com/' + encodeURIComponent(clean) + '/'),
      isExternal: !allowStudio,
      target: allowStudio ? null : '_blank',
      rel: allowStudio ? null : 'noopener noreferrer'
    };
  }

  function buildQuickPeekHref(pinId, handle) {
    var id = String(pinId == null ? '' : pinId).trim();
    var clean = cleanHandle(handle);
    if (!id) return '#';
    var nav = win.PAE && win.PAE.nav;
    if (nav && typeof nav.pinHref === 'function') {
      return nav.pinHref(id, clean ? { query: { quick_peek: clean } } : undefined);
    }
    return '/pin/' + encodeURIComponent(id) + (clean ? ('?quick_peek=' + encodeURIComponent(clean)) : '');
  }

  function pinDossierAttribution(dossier, pin) {
    var d = (dossier && typeof dossier === 'object') ? dossier : {};
    var p = (pin && typeof pin === 'object') ? pin : {};
    var cs = (d.creator_summary && typeof d.creator_summary === 'object') ? d.creator_summary : {};
    var ds = (d.domain_summary && typeof d.domain_summary === 'object') ? d.domain_summary : {};
    var cr = (d.creative && typeof d.creative === 'object') ? d.creative : {};
    var pm = (p.metadata && typeof p.metadata === 'object') ? p.metadata : {};
    var pp = (pm.pinner && typeof pm.pinner === 'object') ? pm.pinner : {};

    var isLinkless = Boolean(ds.is_linkless);
    var domain = isLinkless
      ? ''
      : String(ds.clean_domain || cr.clean_domain || p.clean_domain || p.domain || '').trim().toLowerCase().replace(/^www\./, '');
    var saver = cleanHandle(
      cs.saved_by_username || d.saved_by_username || cr.pinner_username || cs.username ||
      p.pinner_username || p.creator_username || pp.username
    );
    var summaryMatchesSaver = !cs.username || !saver || cleanHandle(cs.username).toLowerCase() === saver.toLowerCase();
    var isPersonal = Boolean(
      cs.saved_by_is_personal || d.saved_by_is_personal || p.saved_by_is_personal ||
      (summaryMatchesSaver && cs.is_personal_account) || p.is_personal_account || pp.is_personal_account
    );
    var isTracked = !isPersonal && Boolean(
      cs.saved_by_is_tracked ?? d.saved_by_is_tracked ??
      ((summaryMatchesSaver && cs.is_owned) || p.saved_by_is_tracked || p.creator_is_tracked_in_workspace)
    );

    var rawOwner = (isLinkless || isSharedMultiTenantHost(domain, d))
      ? null
      : (cs.official_domain_owner || ds.official_domain_owner || d.official_domain_owner ||
        (ds.official_owner_username && ds.official_owner_verified !== false
          ? {
            username: ds.official_owner_username,
            full_name: ds.official_owner_full_name || '',
            is_tracked_in_workspace: Boolean(ds.official_owner_is_tracked),
            is_personal_account: Boolean(ds.official_owner_is_personal)
          }
          : null) ||
        cr.domain_official_user || (cr.metadata && cr.metadata.domain_official_user) || pm.domain_official_user);

    var ownerHandle = (rawOwner && typeof rawOwner === 'object') ? cleanHandle(rawOwner.username) : '';
    var ownerIsPersonal = Boolean(rawOwner && rawOwner.is_personal_account);
    var ownerIsTracked = Boolean(ownerHandle && !ownerIsPersonal && (rawOwner.is_tracked_in_workspace || rawOwner.is_tracked || rawOwner.is_owned));
    var owner = ownerHandle
      ? {
        username: ownerHandle,
        full_name: String(rawOwner.full_name || rawOwner.display_name || ''),
        is_personal_account: ownerIsPersonal,
        is_tracked_in_workspace: ownerIsTracked
      }
      : null;

    var pinId = String(d.pin_id || cr.pin_id || p.pin_id || '').trim();
    var saverMeta = buildCreatorLink(saver, isTracked, isPersonal);
    var ownerMeta = owner ? buildCreatorLink(owner.username, ownerIsTracked, ownerIsPersonal) : { href: '#', target: null, rel: null };

    return {
      id: pinId,
      dm: domain,
      sv: saver,
      sn: cs.saved_by_display_name || (summaryMatchesSaver ? cs.display_name : '') || pp.full_name || (saver ? '@' + saver : '@creator'),
      ps: isPersonal,
      st: isTracked,
      av: (summaryMatchesSaver ? cs.avatar_url : '') || pp.image_small_url || '',
      fc: (summaryMatchesSaver ? cs.follower_count : null) ?? pp.follower_count ?? null,
      bn: cr.board_name || pm.board_name || p.board_name || '',
      ll: isLinkless,
      dl: ds.display_label || p.domain || '',
      du: cr.destination_url || p.destination_url || '',
      ow: owner,
      op: ownerIsPersonal,
      ot: ownerIsTracked,
      ho: Boolean(owner && (!saver || owner.username.toLowerCase() !== saver.toLowerCase())),
      sv_href: saverMeta.href,
      sv_target: saverMeta.target,
      sv_rel: saverMeta.rel,
      sv_qp_href: buildQuickPeekHref(pinId, saver),
      ow_href: ownerMeta.href,
      ow_target: ownerMeta.target,
      ow_rel: ownerMeta.rel,
      ow_qp_href: owner ? buildQuickPeekHref(pinId, owner.username) : '#'
    };
  }

  win.PAE = Object.assign({}, win.PAE || {}, {
    isSharedMultiTenantHost: isSharedMultiTenantHost,
    pinDossierAttribution: pinDossierAttribution
  });
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
