/**
 * Campaign Folders Client Mixin — Pin Row Formatters, Tag Popover,
 * Atomic Single/Bulk Dismissal & Promoted Ads Archive Controller
 */
export function getFoldersClientDismissMembers() {
  return `
        isLinklessVacuumDomain(domainStr) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.isOrganicDomain === 'function') {
            return window.PAE.isOrganicDomain(domainStr);
          }
          const d = String(domainStr || '').trim().toLowerCase();
          return !d || d === 'uploaded by user' || d === 'uploaded-by-user' || d === 'organic';
        },

        isFixedScope(scopeVal) {
          return ['all', 'active_only', 'vault_only', 'tracked_only', 'super_only', 'newborn_only', 'related_only'].includes(String(scopeVal || 'all'));
        },

        getCampaignKeywordOptions() {
          const map = new Map();
          const summaryKws = Array.isArray(this.crossoverData?.summary?.keyword_counts) ? this.crossoverData.summary.keyword_counts : [];
          for (const item of summaryKws) {
            const kw = String(item?.keyword || '').trim();
            if (kw) map.set(kw.toLowerCase(), { keyword: kw, pin_count: item.pin_count != null ? Number(item.pin_count) : null });
          }
          for (const item of (Array.isArray(this.activeFolder?.items) ? this.activeFolder.items : [])) {
            const kw = String(item?.keyword || '').trim();
            if (kw && !map.has(kw.toLowerCase())) map.set(kw.toLowerCase(), { keyword: kw, pin_count: null });
          }
          return Array.from(map.values()).sort((a, b) => a.keyword.localeCompare(b.keyword));
        },

        formatPinCreationMethod(pin) {
          if (!pin || typeof pin !== 'object') return 'Pinterest Platform';
          const raw = String(pin.creation_method || pin.raw_creation_method || pin.method || pin.metadata?.creation_method || pin.metadata?.method || pin.upload_provenance || pin.metadata?.upload_provenance || '').trim();
          const low = raw.toLowerCase();
          if (!low || /^(unknown|unhydrated_stub|pinterest_platform|pinner_web|uploaded|uploaded_by_user|direct_upload|organic_pin|idea_pin|story_pin|video|video_pin|carousel|product|product_pin|standard|standard_image)$/.test(low)) return 'Pinterest Platform';
          const known = [['tailwind', 'Tailwind'], ['canva', 'Canva'], ['metricool', 'Metricool'], ['later', 'Later'], ['buffer', 'Buffer'], ['publer', 'Publer'], ['hootsuite', 'Hootsuite'], ['shopify', 'Shopify'], ['schedule', 'Scheduled'], ['api', 'API'], ['ios', 'iOS Share'], ['android', 'Android Share']];
          for (let i = 0; i < known.length; i++) if (low.includes(known[i][0])) return known[i][1];
          if (/bookmark|scraped|browser|extension/.test(low)) return 'Web Saved';
          if (/rss|catalog|feed/.test(low)) return 'Feed Import';
          return raw.replace(/[_-]+/g, ' ').replace(/\\b\\w/g, (c) => c.toUpperCase());
        },

        getPinCleanTags(pin) {
          const raw = Array.isArray(pin?.visual_annotations) ? pin.visual_annotations : (Array.isArray(pin?.annotations) ? pin.annotations : []);
          const out = []; const seen = new Set();
          for (let i = 0; i < raw.length; i++) {
            const clean = String(typeof raw[i] === 'object' && raw[i] !== null ? (raw[i].name || raw[i].tag || raw[i].label || raw[i].term || '') : (raw[i] || '')).trim();
            if (clean && !seen.has(clean.toLowerCase())) { seen.add(clean.toLowerCase()); out.push(clean); }
          }
          return out;
        },

        openPinTagsPopover(pin, evt = null, mode = 'crossover') {
          if (!pin) return;
          const pid = String(pin.pin_id || '');
          if (this.pinTagsPopover.open && this.pinTagsPopover.pinId === pid && this.pinTagsPopover.mode === mode) { this.closePinTagsPopover(); return; }
          const extra = this.getPinCleanTags(pin).slice(1); if (!extra.length) { this.closePinTagsPopover(); return; }
          const vw = (typeof window !== 'undefined' && window.innerWidth) ? window.innerWidth : 1280;
          const vh = (typeof window !== 'undefined' && window.innerHeight) ? window.innerHeight : 800;
          const rect = evt?.currentTarget?.getBoundingClientRect ? evt.currentTarget.getBoundingClientRect() : null;
          let x = rect ? Math.min(Math.max(12, rect.left), Math.max(12, vw - 280)) : 24;
          let y = rect ? (rect.bottom + 6) : 24;
          if (rect && y + 180 > vh - 12) y = Math.max(12, rect.top - 180);
          this.pinTagsPopover = { open: true, pinId: pid, tags: extra, x: Math.round(x), y: Math.round(y), mode };
        },
        closePinTagsPopover() { this.pinTagsPopover = { open: false, pinId: null, tags: [], x: 0, y: 0, mode: 'crossover' }; },

        getSortedPinRankings(sp) {
          const list = Array.isArray(sp?.rankings) ? sp.rankings.slice() : [];
          return list.sort((a, b) => ((a.is_displaced ? 1 : 0) - (b.is_displaced ? 1 : 0)) || ((Number(a.rank_position) || 999) - (Number(b.rank_position) || 999)));
        },

        toggleSelectStudioPin(pinId) {
          const pid = String(pinId || '').trim();
          if (!pid) return;
          this.selectedStudioPinIds = this.selectedStudioPinIds.includes(pid)
            ? this.selectedStudioPinIds.filter((id) => id !== pid)
            : [...this.selectedStudioPinIds, pid];
        },
        clearStudioPinSelection() { this.selectedStudioPinIds = []; },

        async dismissSelectedCampaignPins() {
          if (!this.activeFolderId || this.dismissingSelectedPins) return;
          const pinIds = Array.from(new Set((this.selectedStudioPinIds || []).map((id) => String(id || '').trim()).filter(Boolean)));
          if (!pinIds.length) { this.showToast('Select at least one pin to dismiss', 'warning'); return; }
          this.dismissingSelectedPins = true;
          try {
            const res = await this._apiJson('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/tracked-pins/dismiss', {
              method: 'POST', json: { pin_ids: pinIds.slice(0, 500) }
            });
            if (!res.ok) { this.showToast(res.error || 'Failed to dismiss selected pins', 'error'); return; }
            const data = res.data || {};
            const dismissedIds = new Set((Array.isArray(data.dismissed_pin_ids) ? data.dismissed_pin_ids : []).map(String));
            const dismissedCount = Number(data.dismissed_count ?? dismissedIds.size);
            const skippedCount = Number(data.active_search_skipped_count ?? data.skipped_active_search_count ?? 0);
            this.selectedStudioPinIds = this.selectedStudioPinIds.filter((id) => !dismissedIds.has(String(id)));
            if (dismissedCount > 0 && skippedCount > 0) this.showToast('Dismissed ' + dismissedCount + ' pin(s); skipped ' + skippedCount + ' active search-ranked pin(s) until displaced.', 'warning');
            else if (dismissedCount > 0) this.showToast('Dismissed ' + dismissedCount + ' pin(s) from campaign', 'success');
            else if (skippedCount > 0) this.showToast('Skipped ' + skippedCount + ' active search-ranked pin(s) — live search pins cannot be dismissed until displaced.', 'warning');
            else this.showToast('No eligible tracked pins were dismissed', 'info');
            if (dismissedCount > 0 && this.activeFolderId) {
              if ((this.crossoverData?.all_pins || []).length <= dismissedCount && this.currentPage > 1) this.currentPage = Math.max(1, this.currentPage - 1);
              await this.fetchCrossoverPage({ refresh: false, autoStepBack: true });
            }
          } catch (err) {
            this.showToast('Failed to dismiss pins: ' + err.message, 'error');
          } finally {
            this.dismissingSelectedPins = false;
            this._refreshIcons();
          }
        },

        async removeTrackedPin(pinId, sourceType = null) {
          if (!this.activeFolderId || !pinId) return;
          const targetId = String(pinId);
          try {
            const qs = sourceType ? ('?source_type=' + encodeURIComponent(sourceType)) : '';
            const res = await this._apiJson('/api/folders/' + this.activeFolderId + '/tracked-pins/' + encodeURIComponent(targetId) + qs, { method: 'DELETE' });
            const data = res.data || {};
            if (!res.ok && res.status >= 400) { this.showToast(res.error || 'Failed to dismiss pin', 'error'); return; }
            const skippedActive = Number(data?.active_search_skipped_count ?? data?.skipped_active_search_count ?? 0) > 0 && Number(data?.dismissed_count ?? data?.removed ?? 0) === 0;
            if (skippedActive) { this.showToast('Pin #' + targetId + ' is ranking in active search and cannot be dismissed until displaced.', 'warning'); return; }
            this.selectedStudioPinIds = this.selectedStudioPinIds.filter((id) => String(id) !== targetId);
            this.showToast('Dismissed Pin #' + targetId + ' from campaign', 'info');
            if (this._crossoverServerPaginated) {
              if ((this.crossoverData?.all_pins || []).length <= 1 && this.currentPage > 1) this.currentPage = Math.max(1, this.currentPage - 1);
              await this.fetchCrossoverPage({ refresh: false, autoStepBack: true });
              return;
            }
            if (this.crossoverData && Array.isArray(this.crossoverData.all_pins)) {
              const nextPins = [];
              for (const p of this.crossoverData.all_pins) {
                if (String(p.pin_id) !== targetId) { nextPins.push(p); continue; }
                if (p.has_active_rank || p.has_vault_rank) {
                  const keepProv = Array.isArray(p.provenance_sources) ? p.provenance_sources.filter((s) => s === 'active_serp' || s === 'vault') : [];
                  nextPins.push({ ...p, is_tracked_pin: false, is_newborn_tracked: false, tracked_sources: [], can_remove_tracked: false, provenance_sources: keepProv });
                }
              }
              const _fr = (arr) => (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') ? window.PAE.freezeRows(arr) : arr;
              this.crossoverData.all_pins = _fr(nextPins);
              if (this.crossoverData.summary && typeof this.crossoverData.summary === 'object') {
                this.crossoverData.summary = {
                  ...this.crossoverData.summary,
                  total_unique_pins: nextPins.length,
                  active_pins_count: nextPins.filter((p) => p.has_active_rank).length,
                  vault_pins_count: nextPins.filter((p) => !p.has_active_rank && p.has_vault_rank).length,
                  tracked_only_pins_count: nextPins.filter((p) => !p.has_active_rank && !p.has_vault_rank && p.is_tracked_pin).length,
                  newborn_pins_count: nextPins.filter((p) => p.is_newborn_tracked).length,
                  related_pins_count: nextPins.filter((p) => (p.tracked_sources || []).includes('related')).length,
                  super_pins_count: nextPins.filter((p) => p.is_super_pin || (p.overlap_count || 0) >= 2).length
                };
              }
              this._pinsCacheKey = '';
            }
          } catch (err) {
            this.showToast('Failed to dismiss pin: ' + err.message, 'error');
          }
        }`;
}

export function getFoldersClientPromotedMembers() {
  return `
        promotedAds: [],
        promotedAdsLoaded: false,
        promotedAdsLoading: false,
        promotedAdsTotal: null,
        promotedAdsActiveCount: null,
        promotedAdsUniqueAdvertisers: 0,
        promotedAdsKeywordsWithAds: 0,
        promotedAdsFilter: { q: '', domain: 'all', keyword: 'all', activeOnly: false, sort: 'seen_desc' },

        async loadPromotedAds(forceReload = false) {
          if (!this.activeFolderId || (this.promotedAdsLoading && !forceReload)) return;
          this.promotedAdsLoading = true;
          try {
            const url = this._buildUrl('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/promoted-ads', {
              limit: 200, active_only: this.promotedAdsFilter.activeOnly ? 'true' : ''
            });
            const res = await this._apiJson(url);
            if (res.ok) {
              const data = res.data || {};
              const items = Array.isArray(data.promoted_pins) ? data.promoted_pins : [];
              this.promotedAds = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') ? window.PAE.freezeRows(items) : items;
              this.promotedAdsLoaded = true;
              this.promotedAdsActiveCount = data.active_count != null ? Number(data.active_count) : items.filter((p) => Boolean(p.is_active_latest)).length;
              this.promotedAdsUniqueAdvertisers = Number(data.unique_advertisers ?? 0);
              this.promotedAdsKeywordsWithAds = Number(data.keywords_with_ads ?? 0);
              if (!this.promotedAdsFilter.activeOnly) {
                const totalCount = data.total != null ? Number(data.total) : items.length;
                this.promotedAdsTotal = totalCount;
                if (this.activeFolder) this.activeFolder = { ...this.activeFolder, promoted_ads_count: totalCount };
              }
            } else {
              this.showToast(res.error || 'Failed to load promoted ads', 'error');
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
            if (domain && domain !== 'all' && String(ad.clean_domain || ad.domain || '').trim().toLowerCase() !== domain) return false;
            if (keyword && keyword !== 'all' && String(ad.keyword || '').trim().toLowerCase() !== keyword) return false;
            if (q) {
              const hay = [ad.title, ad.keyword, ad.advertiser_name, ad.promoter_username, ad.clean_domain, ad.domain, ad.pin_id, ad.ad_identity_key, ad.ad_match_reason]
                .map((v) => String(v || '').toLowerCase()).join(' ');
              if (!hay.includes(q)) return false;
            }
            return true;
          });

          return filtered.slice().sort((a, b) => {
            if (sort === 'slot_asc') {
              const sa = a.best_slot != null ? Number(a.best_slot) : 9999;
              const sb = b.best_slot != null ? Number(b.best_slot) : 9999;
              return (sa !== sb) ? (sa - sb) : (Number(b.ad_seen_count || 0) - Number(a.ad_seen_count || 0));
            }
            if (sort === 'recent_desc') {
              const ta = a.last_seen_at ? Date.parse(a.last_seen_at) : 0;
              const tb = b.last_seen_at ? Date.parse(b.last_seen_at) : 0;
              return (tb !== ta) ? (tb - ta) : (Number(b.ad_seen_count || 0) - Number(a.ad_seen_count || 0));
            }
            const actDiff = (b.is_active_latest ? 1 : 0) - (a.is_active_latest ? 1 : 0);
            if (actDiff !== 0) return actDiff;
            const seenDiff = Number(b.ad_seen_count || 0) - Number(a.ad_seen_count || 0);
            if (seenDiff !== 0) return seenDiff;
            return (a.best_slot != null ? Number(a.best_slot) : 9999) - (b.best_slot != null ? Number(b.best_slot) : 9999);
          });
        },

        resetPromotedFilters() {
          const wasActiveOnly = Boolean(this.promotedAdsFilter?.activeOnly);
          this.promotedAdsFilter = { q: '', domain: 'all', keyword: 'all', activeOnly: false, sort: 'seen_desc' };
          if (wasActiveOnly) this.loadPromotedAds(true);
        }`;
}
