/**
 * Campaign Folders Client Mixin — Promoted Ads Archive Controller (< 160 LOC)
 *
 * Binds to `GET /api/folders/:id/promoted-ads` (`src/routes/folders-tracking-routes.mjs`)
 * while preserving `activeFolder.promoted_ads_count` fallback until loaded.
 */
export function getFoldersClientPromotedMembers() {
  return `
        promotedAds: [],
        promotedAdsLoaded: false,
        promotedAdsLoading: false,
        promotedAdsTotal: null,
        promotedAdsActiveCount: null,
        promotedAdsUniqueAdvertisers: 0,
        promotedAdsKeywordsWithAds: 0,
        promotedAdsFilter: {
          q: '',
          domain: 'all',
          keyword: 'all',
          activeOnly: false,
          sort: 'seen_desc'
        },

        async loadPromotedAds(forceReload = false) {
          if (!this.activeFolderId) return;
          if (this.promotedAdsLoading && !forceReload) return;
          this.promotedAdsLoading = true;
          try {
            const params = new URLSearchParams();
            params.set('limit', '200');
            if (this.promotedAdsFilter.activeOnly) {
              params.set('active_only', 'true');
            }
            const url = '/api/folders/' + encodeURIComponent(this.activeFolderId) + '/promoted-ads?' + params.toString();
            const res = await (window.safeApiFetch || fetch)(url);
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success !== false) {
              const items = Array.isArray(data.promoted_pins) ? data.promoted_pins : [];
              this.promotedAds = items;
              this.promotedAdsLoaded = true;
              const activeCount = data.active_count != null
                ? Number(data.active_count)
                : items.filter((p) => Boolean(p.is_active_latest)).length;
              this.promotedAdsActiveCount = activeCount;
              this.promotedAdsUniqueAdvertisers = Number(data.unique_advertisers ?? 0);
              this.promotedAdsKeywordsWithAds = Number(data.keywords_with_ads ?? 0);
              if (!this.promotedAdsFilter.activeOnly) {
                const totalCount = data.total != null ? Number(data.total) : items.length;
                this.promotedAdsTotal = totalCount;
                if (this.activeFolder) {
                  this.activeFolder = { ...this.activeFolder, promoted_ads_count: totalCount };
                }
              }
            } else {
              this.showToast(data.message || data.error || 'Failed to load promoted ads', 'error');
            }
          } catch (err) {
            this.showToast('Network error loading promoted ads: ' + err.message, 'error');
          } finally {
            this.promotedAdsLoading = false;
            this._refreshIcons();
          }
        },

        getPromotedDomainOptions() {
          const set = new Set();
          for (const ad of (this.promotedAds || [])) {
            const d = String(ad?.clean_domain || ad?.domain || '').trim().toLowerCase();
            if (d) set.add(d);
          }
          return Array.from(set).sort((a, b) => a.localeCompare(b));
        },

        getPromotedKeywordOptions() {
          const set = new Set();
          for (const ad of (this.promotedAds || [])) {
            const kw = String(ad?.keyword || '').trim();
            if (kw) set.add(kw);
          }
          return Array.from(set).sort((a, b) => a.localeCompare(b));
        },

        getFilteredPromotedAds() {
          const f = this.promotedAdsFilter || {};
          const q = String(f.q || '').trim().toLowerCase();
          const domain = String(f.domain || 'all').trim().toLowerCase();
          const keyword = String(f.keyword || 'all').trim().toLowerCase();
          const activeOnly = Boolean(f.activeOnly);
          const sort = String(f.sort || 'seen_desc');

          const filtered = (this.promotedAds || []).filter((ad) => {
            if (!ad) return false;
            if (activeOnly && !ad.is_active_latest) return false;
            if (domain && domain !== 'all') {
              const adDomain = String(ad.clean_domain || ad.domain || '').trim().toLowerCase();
              if (adDomain !== domain) return false;
            }
            if (keyword && keyword !== 'all') {
              const adKw = String(ad.keyword || '').trim().toLowerCase();
              if (adKw !== keyword) return false;
            }
            if (q) {
              const hay = [
                ad.title,
                ad.keyword,
                ad.advertiser_name,
                ad.promoter_username,
                ad.clean_domain,
                ad.domain,
                ad.pin_id,
                ad.ad_identity_key,
                ad.ad_match_reason
              ].map((v) => String(v || '').toLowerCase()).join(' ');
              if (!hay.includes(q)) return false;
            }
            return true;
          });

          return filtered.slice().sort((a, b) => {
            if (sort === 'slot_asc') {
              const sa = a.best_slot != null ? Number(a.best_slot) : 9999;
              const sb = b.best_slot != null ? Number(b.best_slot) : 9999;
              if (sa !== sb) return sa - sb;
              return Number(b.ad_seen_count || 0) - Number(a.ad_seen_count || 0);
            }
            if (sort === 'recent_desc') {
              const ta = a.last_seen_at ? Date.parse(a.last_seen_at) : 0;
              const tb = b.last_seen_at ? Date.parse(b.last_seen_at) : 0;
              if (tb !== ta) return tb - ta;
              return Number(b.ad_seen_count || 0) - Number(a.ad_seen_count || 0);
            }
            const actDiff = (b.is_active_latest ? 1 : 0) - (a.is_active_latest ? 1 : 0);
            if (actDiff !== 0) return actDiff;
            const seenDiff = Number(b.ad_seen_count || 0) - Number(a.ad_seen_count || 0);
            if (seenDiff !== 0) return seenDiff;
            const sa = a.best_slot != null ? Number(a.best_slot) : 9999;
            const sb = b.best_slot != null ? Number(b.best_slot) : 9999;
            return sa - sb;
          });
        },

        resetPromotedFilters() {
          const wasActiveOnly = Boolean(this.promotedAdsFilter?.activeOnly);
          this.promotedAdsFilter = { q: '', domain: 'all', keyword: 'all', activeOnly: false, sort: 'seen_desc' };
          if (wasActiveOnly) {
            this.loadPromotedAds(true);
          }
        },

        formatPromotedDate(iso) {
          if (!iso) return '—';
          const ms = Date.parse(iso);
          if (!Number.isFinite(ms)) return '—';
          try {
            return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
          } catch (_) {
            return String(iso).slice(0, 10);
          }
        }`;
}
