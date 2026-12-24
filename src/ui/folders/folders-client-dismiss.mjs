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
          return !String(domainStr || '').trim();
        },

        isFixedScope(scopeVal) {
          return ['all', 'active_only', 'vault_only', 'newborn_only', 'related_only'].includes(String(scopeVal || 'all'));
        },

        hasCampaignKeywordFilter() {
          const totalKws = Number(this.crossoverData?.summary?.total_keywords ?? this.activeFolder?.keyword_count ?? 0);
          return totalKws > 0 || (Array.isArray(this.pruneKeywords) && this.pruneKeywords.length > 0);
        },

        getCampaignKeywordOptions() {
          const map = new Map();
          const slimKws = Array.isArray(this.pruneKeywords) ? this.pruneKeywords : [];
          for (const item of slimKws) {
            const kw = String(item?.keyword || '').trim();
            const rawCnt = item?.pin_count ?? item?.count;
            if (kw) map.set(kw.toLowerCase(), { id: item?.id ?? null, keyword: kw, pin_count: rawCnt != null && Number.isFinite(Number(rawCnt)) ? Number(rawCnt) : null });
          }
          return Array.from(map.values()).sort((a, b) => a.keyword.localeCompare(b.keyword));
        },

        formatPinCreationMethod(pin) {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.formatPinCreationMethod === 'function') {
            return window.PAE.formatPinCreationMethod(pin);
          }
          return 'Pinterest Platform';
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
          const tier = (r) => (r.is_displaced ? 2 : ((r.rank_position ?? r.guest_rank_position) != null ? 0 : 1));
          const pos = (r) => Number(r.rank_position ?? r.guest_rank_position ?? r.last_known_rank ?? r.last_known_guest_rank) || 999;
          return list.sort((a, b) => (tier(a) - tier(b)) || (pos(a) - pos(b)));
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
            const idemKey = window.PAE?.generateIdempotencyKey ? window.PAE.generateIdempotencyKey('dismiss') : ('dismiss_' + Date.now());
            const res = await this._apiJson('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/tracked-pins/dismiss', {
              method: 'POST', headers: { 'Idempotency-Key': idemKey }, json: { pin_ids: pinIds.slice(0, 500) }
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
              this._emitCampaignPinMutationCounts('dismissSelectedCampaignPins');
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
              this._emitCampaignPinMutationCounts('removeTrackedPin');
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
                  newborn_pins_count: nextPins.filter((p) => p.is_newborn_tracked).length,
                  related_pins_count: nextPins.filter((p) => (p.tracked_sources || []).includes('related')).length
                };
              }
              this._pinsCacheKey = '';
            }
            this._emitCampaignPinMutationCounts('removeTrackedPin');
          } catch (err) {
            this.showToast('Failed to dismiss pin: ' + err.message, 'error');
          }
        },

        getPinSurfaceBadges(sp) {
          if (!sp || typeof sp !== 'object') return [];
          const rawSurfaces = Array.isArray(sp.surfaces) && sp.surfaces.length > 0
            ? sp.surfaces
            : [
                ...(sp.has_active_rank ? ['active_serp'] : []),
                ...(!sp.has_active_rank && sp.has_vault_rank ? ['displaced_vault'] : []),
                ...(sp.is_newborn_tracked ? ['newborn'] : []),
                ...((Array.isArray(sp.tracked_sources) && sp.tracked_sources.includes('related')) ? ['related'] : []),
                ...((Array.isArray(sp.tracked_sources) && (sp.tracked_sources.includes('search') || sp.tracked_sources.includes('manual'))) ? ['tracked'] : [])
              ];
          const aliasMap = { newborn_radar: 'newborn', pin_graph: 'related', vault: 'displaced_vault' };
          const metaMap = {
            active_serp: { label: 'Active SERP', cls: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800' },
            displaced_vault: { label: 'Vault', cls: 'bg-slate-100 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700' },
            newborn: { label: 'Newborn', cls: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800' },
            related: { label: 'Related', cls: 'bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-400 border-sky-200 dark:border-sky-800' },
            creator_feed: { label: 'Creator Feed', cls: 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-800' },
            tracked: { label: 'Tracked', cls: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700' }
          };
          const out = [];
          const seen = new Set();
          for (const raw of rawSurfaces) {
            const norm = String(raw || '').trim().toLowerCase();
            const key = aliasMap[norm] || norm;
            if (!key || seen.has(key) || !metaMap[key]) continue;
            seen.add(key);
            const suffix = (key === 'newborn' && sp.newborn_seed_query) ? (' · ' + this.decodeText(sp.newborn_seed_query)) : '';
            out.push({ key, label: metaMap[key].label + suffix, cls: metaMap[key].cls });
          }
          return out;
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
        promotedAdsPage: 1,
        promotedAdsPageSize: 10,
        promotedAdsPagination: { page: 1, page_size: 10, total_items: 0, total_pages: 1 },
        _promotedServerPaginated: false,
        promotedDomainOptions: [],
        promotedKeywordOptions: [],
        promotedAdsFilter: { q: '', domain: 'all', keyword: 'all', activeOnly: false, sort: 'seen_desc' },

        _mapPromotedSortParam(sort) {
          if (sort === 'slot_asc') return 'slot';
          if (sort === 'recent_desc') return 'recent';
          if (sort === 'seen_desc') return 'seen';
          return 'active';
        },

        async loadPromotedAds(forceReload = false, _steppedBack = false) {
          if (!this.activeFolderId || (this.promotedAdsLoading && !forceReload)) return;
          this.promotedAdsLoading = true;
          let retrying = false;
          try {
            const f = this.promotedAdsFilter || {};
            const ps = [10, 25, 50].includes(Number(this.promotedAdsPageSize)) ? Number(this.promotedAdsPageSize) : 10;
            const pg = Math.max(1, parseInt(this.promotedAdsPage, 10) || 1);
            const url = this._buildUrl('/api/folders/' + encodeURIComponent(this.activeFolderId) + '/promoted-ads', {
              page: pg,
              page_size: ps,
              q: String(f.q || '').trim(),
              domain: f.domain && f.domain !== 'all' ? f.domain : '',
              keyword: f.keyword && f.keyword !== 'all' ? f.keyword : '',
              sort: this._mapPromotedSortParam(f.sort),
              active_only: f.activeOnly ? 'true' : ''
            });
            const res = await this._apiJson(url);
            if (res.ok) {
              const data = res.data || {};
              const items = Array.isArray(data.promoted_pins) ? data.promoted_pins : [];
              const filteredTotal = Number(data.pagination?.total_items ?? data.total ?? items.length);
              const step = !_steppedBack && typeof this.paeStepBackIfEmptyPage === 'function'
                ? this.paeStepBackIfEmptyPage({ itemsLength: items.length, total: filteredTotal, page: pg, pageSize: ps })
                : null;
              if (step?.shouldRetry) { retrying = true; this.promotedAdsPage = step.nextPage; return await this.loadPromotedAds(true, true); }
              this.promotedAds = (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') ? window.PAE.freezeRows(items) : items;
              this.promotedAdsLoaded = true;
              this.promotedAdsActiveCount = data.active_count != null ? Number(data.active_count) : items.filter((p) => Boolean(p.is_active_latest)).length;
              this.promotedAdsUniqueAdvertisers = Number(data.unique_advertisers ?? 0);
              this.promotedAdsKeywordsWithAds = Number(data.keywords_with_ads ?? 0);
              if (Array.isArray(data.domain_options)) this.promotedDomainOptions = data.domain_options;
              if (Array.isArray(data.keyword_options)) this.promotedKeywordOptions = data.keyword_options;
              if (data.pagination && typeof data.pagination === 'object') {
                this._promotedServerPaginated = true;
                this.promotedAdsPagination = { ...data.pagination };
                this.promotedAdsPage = Math.max(1, Number(data.pagination.page || 1));
              } else {
                this._promotedServerPaginated = false;
                const total = data.total != null ? Number(data.total) : items.length;
                this.promotedAdsPagination = { page: pg, page_size: ps, total_items: total, total_pages: Math.max(1, Math.ceil(total / ps)) };
              }
              const headerTotal = data.unfiltered_total != null ? Number(data.unfiltered_total) : (data.total != null ? Number(data.total) : items.length);
              if (data.unfiltered_total != null || !this.hasActivePromotedFilters()) {
                this.promotedAdsTotal = headerTotal;
                if (this.activeFolder) this.activeFolder = { ...this.activeFolder, promoted_ads_count: headerTotal };
              }
            } else if (!res.aborted) {
              this.showToast(res.error || 'Failed to load promoted ads', 'error');
            }
          } catch (err) {
            if (!(err?.name === 'AbortError' || err?.aborted)) this.showToast('Network error loading promoted ads: ' + err.message, 'error');
          } finally {
            if (!retrying) {
              this.promotedAdsLoading = false;
              this._refreshIcons();
            }
          }
        },

        promotedAdsTotalPages() {
          if (this._promotedServerPaginated) return Math.max(1, Number(this.promotedAdsPagination?.total_pages || 1));
          const ps = Math.max(1, Number(this.promotedAdsPageSize || 10));
          return Math.max(1, Math.ceil((this.promotedAds || []).length / ps));
        },

        setPromotedPageSize(size) {
          const n = Number(size);
          this.promotedAdsPageSize = [10, 25, 50].includes(n) ? n : 10;
          this.promotedAdsPage = 1;
          this.loadPromotedAds(true);
        },

        goToPromotedPage(nextPage) {
          const maxP = this.promotedAdsTotalPages();
          const target = Math.min(maxP, Math.max(1, parseInt(nextPage, 10) || 1));
          if (target === this.promotedAdsPage && this._promotedServerPaginated) return;
          this.promotedAdsPage = target;
          this.loadPromotedAds(true);
        },

        onPromotedFilterChange() {
          this.promotedAdsPage = 1;
          this.loadPromotedAds(true);
        },

        getPromotedDomainOptions() {
          if (Array.isArray(this.promotedDomainOptions) && this.promotedDomainOptions.length > 0) {
            return this.promotedDomainOptions;
          }
          const set = new Set();
          for (const ad of (this.promotedAds || [])) {
            const d = String(ad?.clean_domain || ad?.domain || '').trim().toLowerCase();
            if (d) set.add(d);
          }
          return Array.from(set).sort((a, b) => a.localeCompare(b));
        },

        getPromotedMatchedKeywords(ad) {
          if (!ad || typeof ad !== 'object') return [];
          const raw = Array.isArray(ad.matched_keywords) && ad.matched_keywords.length > 0
            ? ad.matched_keywords
            : (ad.keyword ? [ad.keyword] : []);
          const out = []; const seen = new Set();
          for (const item of raw) {
            const clean = String(item || '').trim();
            if (!clean) continue;
            const low = clean.toLowerCase();
            if (!seen.has(low)) { seen.add(low); out.push(clean); }
          }
          return out;
        },

        getPromotedKeywordOptions() {
          if (Array.isArray(this.promotedKeywordOptions) && this.promotedKeywordOptions.length > 0) {
            return this.promotedKeywordOptions;
          }
          const set = new Set();
          for (const ad of (this.promotedAds || [])) {
            for (const kw of this.getPromotedMatchedKeywords(ad)) set.add(kw);
          }
          return Array.from(set).sort((a, b) => a.localeCompare(b));
        },

        getFilteredPromotedAds() {
          if (this._promotedServerPaginated) return Array.isArray(this.promotedAds) ? this.promotedAds : [];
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
            const kws = this.getPromotedMatchedKeywords(ad);
            if (keyword && keyword !== 'all' && !kws.some((k) => k.toLowerCase() === keyword)) return false;
            if (q) {
              const hay = [ad.title, ad.keyword, ...kws, ad.advertiser_name, ad.promoter_username, ad.clean_domain, ad.domain, ad.pin_id, ad.creative_key, ad.ad_identity_key, ad.ad_match_reason]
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

        hasActivePromotedFilters() {
          const f = this.promotedAdsFilter || {};
          return Boolean(String(f.q || '').trim() || (f.domain && f.domain !== 'all') || (f.keyword && f.keyword !== 'all') || f.activeOnly);
        },

        resetPromotedFilters() {
          this.promotedAdsFilter = { q: '', domain: 'all', keyword: 'all', activeOnly: false, sort: 'seen_desc' };
          this.promotedAdsPage = 1;
          this.loadPromotedAds(true);
        }`;
}
