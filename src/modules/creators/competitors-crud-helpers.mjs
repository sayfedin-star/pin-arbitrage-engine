/**
 * src/modules/creators/competitors-crud-helpers.mjs
 *
 * Extracted domain-enrichment & wire-formatting helpers for `competitors-crud.mjs`
 * (`< 120 LOC`, 0 SCCs). Uses `profile_status` / `deleted_at` / `last_pin_at` columns exclusively
 * (Wire Diet 3a: raw `cp.metadata` is stripped from list rows; detail views keep `profile.metadata`).
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { resolveCreatorVerifiedDomains } from '../../domain/verified-domain-ownership.mjs';
import { isPinterestClampSentinel, sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import { sanitizeCreatorProfileWire } from './competitors-seeds-and-admin.mjs';

function suppressCreatorCeilingDelta(metricVal, deltaVal) {
  return sanitizeStoredCeilingDelta(metricVal, deltaVal);
}

function toIsoOrNull(raw) {
  if (raw == null || raw === '' || typeof raw === 'boolean') return null;
  const d = raw instanceof Date ? raw : new Date(raw);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

export async function enrichAndFormatCompetitorRows(sql, rows, wid) {
  let wsByCreatorDomains = {};
  if (wid !== null) {
    const [ownerCache] = await sql`
      SELECT payload FROM trends_cache
      WHERE cache_kind = 'ws_domain_owners' AND country = 'GL' AND filter_key = ${String(wid)} AND expires_at > NOW()
      LIMIT 1;
    `;
    const rawPay = ownerCache?.payload;
    const parsedPay = (rawPay && typeof rawPay === 'object' && !Array.isArray(rawPay)) ? rawPay : null;
    if (parsedPay?.by_creator && typeof parsedPay.by_creator === 'object') wsByCreatorDomains = parsedPay.by_creator;
  }

  const cleanedRows = rows.map((p) => {
    const clean = sanitizeCreatorProfileWire(p);
    const meta = (clean.metadata && typeof clean.metadata === 'object' && !Array.isArray(clean.metadata)) ? clean.metadata : {};
    const unameLower = String(p.username || '').trim().toLowerCase();
    const vd = resolveCreatorVerifiedDomains({
      username: unameLower,
      websiteUrl: clean.website_url || '',
      domainVerified: meta.domain_verified === true,
      isVerifiedMerchant: meta.is_verified_merchant === true,
      pinClaimedDomains: Array.isArray(wsByCreatorDomains[unameLower]) ? wsByCreatorDomains[unameLower] : [],
      metadataClaimedDomains: Array.isArray(meta.claimed_domains) ? meta.claimed_domains : []
    });
    const normDom = vd.primaryVerifiedDomain || vd.bioDomain || normalizeExternalDomain(clean.website_url || '') || null;
    return { p, clean, vd, normDom };
  });

  const candidateDomains = wid !== null
    ? Array.from(new Set(cleanedRows.map((x) => x.normDom).filter(Boolean)))
    : [];
  const dossierDomainSet = (wid !== null && candidateDomains.length > 0)
    ? await queryDomainsWithDossierSet(sql, wid, candidateDomains)
    : new Set();

  return cleanedRows.map(({ p, clean, vd, normDom }) => {
    const mReach = Number(p.monthly_reach || 0);
    const pViews = Number(p.profile_views || 0);
    const isWatchlisted = Boolean(p.is_watchlisted);
    const profStatus = String(p.profile_status || '').trim().toLowerCase();
    const isRemoved404 = profStatus === 'removed_404' || p.deleted_at != null;
    const rawCamps = Array.isArray(p.campaigns) ? p.campaigns : [];
    const campaigns = rawCamps
      .filter((c) => c && Number.isInteger(Number(c.folder_id)) && Number(c.folder_id) > 0)
      .map((c) => ({
        folder_id: Number(c.folder_id),
        name: decodeHtmlEntities(String(c.name || '')),
        tracking_mode: c.tracking_mode || 'metrics_only',
        source: c.source || 'manual'
      }));

    const row = {
      ...clean,
      competitor_id: Number(p.id),
      handle: `@${p.username}`,
      campaigns,
      verified_domain: vd.verifiedDomains.length > 0,
      verified_domains: vd.verifiedDomains,
      primary_verified_domain: vd.primaryVerifiedDomain,
      bio_domain: vd.bioDomain,
      is_bio_domain_verified: vd.isBioDomainVerified,
      is_bio_shared_host: vd.isBioSharedHost,
      is_verified_merchant: vd.isVerifiedMerchant,
      has_domain_dossier: Boolean(normDom && dossierDomainSet.has(normDom)),
      profile_status: isRemoved404 ? 'removed_404' : (profStatus === 'personal' ? 'personal' : 'active'),
      is_personal_account: profStatus === 'personal',
      is_removed_404: isRemoved404,
      has_creator_studio: Boolean(!isRemoved404 && profStatus !== 'personal'),
      removed_at: toIsoOrNull(p.deleted_at),
      last_pin_at: toIsoOrNull(p.last_pin_at),
      at_reach_cap: isPinterestClampSentinel(mReach),
      at_views_cap: isPinterestClampSentinel(pViews),
      has_full_sweep: Boolean(p.has_full_sweep ?? (p.tracking_mode === 'full_sweep')),
      is_watchlisted: isWatchlisted,
      watchlist_id: p.watchlist_id != null ? Number(p.watchlist_id) : null,
      watchlist_sweep_mode: p.watchlist_sweep_mode || null,
      watchlist_is_paused: Boolean(p.watchlist_is_paused),
      discovery_source: p.discovery_source || (isWatchlisted ? 'watchlist' : 'manual'),
      monthly_reach: mReach,
      delta_reach_24h: suppressCreatorCeilingDelta(mReach, p.delta_reach_24h),
      reach_delta_7d: suppressCreatorCeilingDelta(mReach, p.reach_delta_7d),
      profile_views: pViews,
      delta_views_24h: suppressCreatorCeilingDelta(pViews, p.delta_views_24h),
      views_delta_7d: suppressCreatorCeilingDelta(pViews, p.views_delta_7d),
      total_pins: Number(p.total_pins || 0),
      delta_pins_24h: Number(p.delta_pins_24h || 0),
      pins_delta_7d: Number(p.pins_delta_7d || 0),
      total_boards: Number(p.total_boards || 0),
      delta_boards_24h: Number(p.delta_boards_24h || 0),
      boards_delta_7d: Number(p.boards_delta_7d || 0),
      follower_count: Number(p.follower_count || 0)
    };
    delete row.metadata;
    return row;
  });
}
