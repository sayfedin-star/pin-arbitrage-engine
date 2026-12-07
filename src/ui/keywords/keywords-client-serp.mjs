/**
 * Keywords Client App — SERP Studio Navigation, Caching, Filtering & Omnibar
 */
export function getKeywordsClientSerpMembers() {
  return `        switchToDashboard() {
          this.viewModeLevel = 'dashboard';
          this.selectedKeyword = null;
          this.selectedKeywordDetails = null;
          this.trendsData = null;
          this.displacedPins = [];
          this.totalDisplacedCountServer = 0;
          this.displacedOffset = 0;
          this.selectedPinIds = [];
          this.activeVisualTagFilter = '';
          this.activeDomainFilter = '';
          this.promotedPins = [];
          this.promotedTotal = 0;
          this.promotedActiveCount = 0;
          this.promotedLoadedForKeywordId = null;
          this.promotedError = '';
          this.closeHoverPreview();
          this.closeAnnotationPopover();
          try {
            const baseUrl = this.activeFolderId ? ('/campaigns/' + encodeURIComponent(this.activeFolderId) + '/keywords') : '/keywords';
            window.history.pushState({}, '', baseUrl);
          } catch (_) {}
          this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
        },

        switchToSerpStudio(kw) {
          if (!kw) return;
          this.viewModeLevel = 'serp_studio';
          this.selectKeyword(kw, true);
        },

        async loadKeywordBySlugOrText(slugOrText, updateHistory = true, allowCreate = false) {
          const clean = String(slugOrText || '').trim();
          if (!clean) return;
          const normalized = clean.toLowerCase().replace(/-/g, ' ');
          this.activeKeywordQuery = normalized;
          this.viewModeLevel = 'serp_studio';
          this.isDetailsLoading = true;

          let found = (this.keywords || []).find(k => {
            const kwText = String(k.keyword || '').toLowerCase();
            const kwSlug = kwText.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            return kwText === normalized || kwSlug === clean.toLowerCase();
          });

          if (!found) {
            try {
              const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/serp-compare?slug=' + encodeURIComponent(clean)));
              if (res.ok) {
                const data = await res.json();
                found = data?.keyword || (data?.id ? data : null);
              }
            } catch (_) {}
          }

          if (found) {
            await this.selectKeyword(found, updateHistory);
          } else if (allowCreate) {
            this.isDetailsLoading = false;
            this.openIntakeModal(normalized);
          } else {
            this.selectedKeyword = { id: null, keyword: normalized };
            this.selectedKeywordDetails = { current_pins: [], displaced_pins: [], guides: [], stats: {} };
            this.rebuildPinCaches();
            this.isDetailsLoading = false;
            this.fetchTrends(normalized, false);
          }
        },

        async selectKeyword(kw, updateHistory = true) {
          if (!kw) return;
          this.selectedKeyword = kw;
          this.activeKeywordQuery = kw.keyword || '';
          this.viewModeLevel = 'serp_studio';
          this.activeTab = 'serp';
          this.serpScope = 'all';
          this.pinPage = 1;
          this.selectedPinIds = [];
          this.activeVisualTagFilter = '';
          this.activeDomainFilter = '';
          this.promotedPins = [];
          this.promotedTotal = 0;
          this.promotedActiveCount = 0;
          this.promotedLoadedForKeywordId = null;
          this.promotedError = '';
          this.closeHoverPreview();
          this.closeAnnotationPopover();
          this.displacedPins = [];
          this.displacedOffset = 0;
          this.totalDisplacedCountServer = 0;
          this.promotedPins = [];
          this.promotedTotal = 0;
          this.promotedActiveCount = 0;
          this.promotedLoadedForKeywordId = null;
          this.promotedError = '';
          this.promotedSearch = '';
          this.closeHoverPreview();
          this.closeAnnotationPopover();
          this.isDetailsLoading = true;

          if (updateHistory) {
            try {
              const slug = String(kw.keyword || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
              const url = this.activeFolderId
                ? ('/campaigns/' + encodeURIComponent(this.activeFolderId) + '/keywords?q=' + encodeURIComponent(slug))
                : ('/keywords/' + encodeURIComponent(slug));
              window.history.pushState({ keywordId: kw.id }, '', url);
            } catch (_) {}
          }

          try {
            if (kw.id) {
              const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/serp-compare?keyword_id=' + encodeURIComponent(kw.id)));
              if (!res.ok) throw new Error('HTTP ' + res.status);
              const data = await res.json();
              this.selectedKeywordDetails = data || {};
              if (data?.keyword) this.selectedKeyword = { ...kw, ...data.keyword };
              const dropped = Array.isArray(data?.dropped_out_pins)
                ? data.dropped_out_pins
                : (Array.isArray(data?.displaced_pins) ? data.displaced_pins : []);
              if (dropped.length > 0) {
                this.displacedPins = dropped.map(p => ({ ...p, is_displaced: true }));
                this.displacedOffset = this.displacedPins.length;
              }
              this.totalDisplacedCountServer = Number(data?.total_displaced_count ?? data?.displaced_count ?? this.displacedPins.length);
              if (Array.isArray(data?.promoted_pins)) {
                this.promotedPins = data.promoted_pins;
                this.promotedTotal = Number(data?.promoted_count ?? data.promoted_pins.length);
                this.promotedActiveCount = Number(data?.dual_serp_stats?.promoted_active_count ?? data.promoted_pins.filter(r => r.is_active_latest).length);
              }
            }
            this.rebuildPinCaches();
            this.fetchTrends(this.selectedKeyword?.keyword || kw.keyword, false);
            this.fetchCurrentKeywordFolders();
          } catch (err) {
            console.error('selectKeyword error:', err);
            this.showToast('Failed to load SERP report: ' + err.message, 'error');
          } finally {
            this.isDetailsLoading = false;
            this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
          }
        },

        async fetchTrends(term, force = false) {
          const clean = String(term || '').trim();
          if (!clean) return;
          this.isTrendsLoading = true;
          try {
            const url = force
              ? this.getApiUrl('/api/keywords/trends/refresh')
              : this.getApiUrl('/api/keywords/trends?term=' + encodeURIComponent(clean) + '&country=' + encodeURIComponent(this.appSettings?.default_country || 'US'));
            const res = await (window.apiFetch || fetch)(url, force
              ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ term: clean, country: this.appSettings?.default_country || 'US' }) }
              : undefined);
            if (res.ok) {
              const data = await res.json();
              this.trendsData = data?.data || data?.trends || data || null;
            } else if (res.status === 429) {
              const errData = await res.json().catch(() => ({}));
              const waitSec = errData?.retry_after || errData?.remaining_seconds;
              this.showToast(waitSec ? ('Pinterest rate limit active. Retry in ' + waitSec + 's.') : (errData?.message || 'Rate limit active. Please retry shortly.'), 'warning');
            }
          } catch (err) {
            console.error('fetchTrends error:', err);
          } finally {
            this.isTrendsLoading = false;
            this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
          }
        },

        async fetchDisplacedPins(keywordId, append = false) {
          const id = keywordId || this.selectedKeyword?.id;
          if (!id) return;
          if (append) this.isLoadingMoreDisplaced = true;
          else this.isDisplacedLoading = true;
          try {
            const offset = append ? this.displacedOffset : 0;
            const res = await (window.apiFetch || fetch)(
              this.getApiUrl('/api/keywords/displaced?keyword_id=' + encodeURIComponent(id) + '&limit=500&offset=' + offset)
            );
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            const batch = Array.isArray(data?.pins) ? data.pins : (Array.isArray(data?.displaced_pins) ? data.displaced_pins : []);
            const marked = batch.map(p => ({ ...p, is_displaced: true }));
            if (append) {
              const seen = new Set(this.displacedPins.map(p => String(p.pin_id)));
              this.displacedPins = [...this.displacedPins, ...marked.filter(p => !seen.has(String(p.pin_id)))];
            } else {
              this.displacedPins = marked;
            }
            this.displacedOffset = this.displacedPins.length;
            this.totalDisplacedCountServer = Number(data?.total ?? data?.total_count ?? Math.max(this.totalDisplacedCountServer, this.displacedPins.length));
            this.rebuildPinCaches();
          } catch (err) {
            this.showToast('Failed to load displaced pins: ' + err.message, 'error');
          } finally {
            this.isDisplacedLoading = false;
            this.isLoadingMoreDisplaced = false;
            this.$nextTick(() => { if (window.lucide) window.lucide.createIcons(); });
          }
        },

        async loadMoreDisplacedPins() {
          if (this.isLoadingMoreDisplaced || this.isDisplacedLoading) return;
          if (this.displacedVaultPins.length >= this.totalDisplacedCount) return;
          if (this.displacedOffset === 0 && this.displacedVaultPins.length > 0) {
            this.displacedOffset = this.displacedVaultPins.length;
          }
          await this.fetchDisplacedPins(this.selectedKeyword?.id, true);
        },

        getPinVisualTags(pin) {
          if (!pin) return [];
          if (Array.isArray(pin._cachedVisualTags)) return pin._cachedVisualTags;
          const raw = pin.visual_annotations || pin.metadata?.visual_annotations || pin.annotations || pin.metadata?.annotations || [];
          const out = [];
          const seen = new Set();
          for (const item of (Array.isArray(raw) ? raw : [])) {
            const t = typeof item === 'string' ? item : (item?.name || item?.label || item?.tag || '');
            const clean = String(t || '').trim();
            if (!clean) continue;
            const k = clean.toLowerCase();
            if (!seen.has(k)) {
              seen.add(k);
              out.push(clean);
            }
          }
          return out;
        },

        rebuildPinCaches() {
          const active = Array.isArray(this.selectedKeywordDetails?.current_pins) ? this.selectedKeywordDetails.current_pins : [];
          const activeIds = new Set(active.map(p => String(p.pin_id)));
          const vault = (this.displacedPins || []).filter(p => !activeIds.has(String(p.pin_id))).map(p => ({ ...p, is_displaced: true }));
          const combined = [...active.map(p => ({ ...p, is_displaced: false })), ...vault];

          const freq = {};
          const breakouts = [];
          for (const pin of combined) {
            const tags = this.getPinVisualTags(pin);
            pin._cachedVisualTags = tags;
            pin._hasVisualTags = tags.length > 0;
            pin._cachedVisualTagsSlice = tags.slice(0, 1);
            pin._extraTagsCount = Math.max(0, tags.length - 1);
            for (const t of tags) {
              const k = t.toLowerCase();
              freq[k] = (freq[k] || 0) + 1;
            }
            const vel = (pin.daily_save_velocity !== null && pin.daily_save_velocity !== undefined && pin.daily_save_velocity !== '')
              ? Number(pin.daily_save_velocity)
              : null;
            const ageDays = Number(pin.age_days ?? pin.metadata?.age_days ?? 999);
            if (vel !== null && Number.isFinite(vel) && (vel >= 5 || (ageDays <= 30 && vel >= 1.5))) breakouts.push(pin);
          }
          this._cachedCombinedPins = combined;
          this._cachedTagFreqMap = freq;
          this._cachedBreakoutPins = breakouts;
        },

        get allCombinedPins() {
          return this._cachedCombinedPins || [];
        },

        get displacedVaultPins() {
          return this.allCombinedPins.filter(p => p.is_displaced);
        },

        get totalDisplacedCount() {
          return Math.max(Number(this.totalDisplacedCountServer || 0), this.displacedVaultPins.length);
        },

        get totalCatalogCount() {
          const activeLen = (this.selectedKeywordDetails?.current_pins || []).length;
          return activeLen + this.totalDisplacedCount;
        },

        get breakoutPins() {
          return this._cachedBreakoutPins || [];
        },

        get filteredPins() {
          let list = [];
          if (this.serpScope === 'active') list = (this.selectedKeywordDetails?.current_pins || []).map(p => ({ ...p, is_displaced: false }));
          else if (this.serpScope === 'guest_gems') list = this.guestOnlyActivePins.map(p => ({ ...p, is_displaced: false }));
          else if (this.serpScope === 'displaced') list = [...this.displacedVaultPins];
          else if (this.serpScope === 'breakout') list = [...this.breakoutPins];
          else if (this.serpScope === 'velocity') {
            list = this.allCombinedPins.filter(p => p.daily_save_velocity !== null && p.daily_save_velocity !== undefined && p.daily_save_velocity !== '' && Number(p.daily_save_velocity) > 0);
          } else list = [...this.allCombinedPins];

          if (this.activeVisualTagFilter) {
            const target = this.activeVisualTagFilter.toLowerCase();
            list = list.filter(p => this.getPinVisualTags(p).some(t => t.toLowerCase() === target));
          }
          if (this.activeDomainFilter) {
            const targetDom = this.activeDomainFilter.toLowerCase();
            list = list.filter(p => String(p.domain || '').toLowerCase() === targetDom);
          }
          if (this.formatFilter && this.formatFilter !== 'ALL') {
            const normFmt = (raw) => {
              const u = String(raw || 'STANDARD IMAGE').trim().toUpperCase();
              return (u === 'ORGANIC PIN' || u === 'ORGANIC_PIN' || u === 'ORGANIC') ? 'STANDARD IMAGE' : u;
            };
            const targetFmt = normFmt(this.formatFilter);
            list = list.filter(p => normFmt(p.metadata?.format || p.format) === targetFmt);
          }
          const q = (this.pinSearch || '').trim().toLowerCase();
          if (q) {
            list = list.filter(p => {
              return String(p.title || '').toLowerCase().includes(q)
                || String(p.domain || '').toLowerCase().includes(q)
                || String(p.board_name || p.metadata?.board_name || '').toLowerCase().includes(q)
                || String(p.creator_username || p.metadata?.pinner?.full_name || '').toLowerCase().includes(q)
                || String(p.pin_id || '').includes(q);
            });
          }

          const sort = this.pinSort || 'rank';
          list.sort((a, b) => {
            if (sort === 'velocity') {
              const va = (a.daily_save_velocity !== null && a.daily_save_velocity !== undefined && a.daily_save_velocity !== '' && Number.isFinite(Number(a.daily_save_velocity))) ? Number(a.daily_save_velocity) : -Infinity;
              const vb = (b.daily_save_velocity !== null && b.daily_save_velocity !== undefined && b.daily_save_velocity !== '' && Number.isFinite(Number(b.daily_save_velocity))) ? Number(b.daily_save_velocity) : -Infinity;
              return vb - va;
            }
            if (sort === 'saves') return Number(b.save_count ?? b.metadata?.raw_saves ?? 0) - Number(a.save_count ?? a.metadata?.raw_saves ?? 0);
            if (sort === 'age') return new Date(this.getPinCreatedDate(b) || 0) - new Date(this.getPinCreatedDate(a) || 0);
            const ra = this.getEffectiveSortRank(a);
            const rb = this.getEffectiveSortRank(b);
            if (ra !== rb) return ra - rb;
            const authTie = (a.rank_position != null ? 0 : 1) - (b.rank_position != null ? 0 : 1);
            if (authTie !== 0) return authTie;
            return Number(a.guest_rank_position ?? 9999) - Number(b.guest_rank_position ?? 9999);
          });
          return list;
        },

        get pinTotalPages() {
          if (this.pinPageSize === 'all' || !Number(this.pinPageSize)) return 1;
          return Math.max(1, Math.ceil(this.filteredPins.length / Number(this.pinPageSize)));
        },

        get paginatedPins() {
          const list = this.filteredPins;
          if (this.pinPageSize === 'all') return list;
          const size = Math.max(1, Number(this.pinPageSize) || 25);
          const page = Math.min(Math.max(1, this.pinPage), this.pinTotalPages);
          const start = (page - 1) * size;
          return list.slice(start, start + size);
        },

        get pinPageNumbers() {
          const total = this.pinTotalPages;
          const cur = this.pinPage;
          if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
          const pages = [1];
          if (cur > 3) pages.push('...');
          for (let i = Math.max(2, cur - 1); i <= Math.min(total - 1, cur + 1); i++) pages.push(i);
          if (cur < total - 2) pages.push('...');
          pages.push(total);
          return pages;
        },

        setPinPage(p) {
          const num = Number(p);
          if (!Number.isFinite(num)) return;
          this.pinPage = Math.min(Math.max(1, num), this.pinTotalPages);
        },

        getPinGlobalIndex(idx) {
          if (this.pinPageSize === 'all') return idx;
          return ((this.pinPage - 1) * Number(this.pinPageSize || 25)) + idx;
        },

        getPaceDelta(pin, metric = 'saves') {
          if (!pin || this.growthPaceFilter === 'all') return '';
          const delta = metric === 'repins'
            ? (pin.repins_24h_delta ?? pin.metadata?.repins_24h_delta ?? 0)
            : (pin.saves_24h_delta ?? pin.metadata?.saves_24h_delta ?? 0);
          const n = Number(delta || 0);
          if (!Number.isFinite(n) || n <= 0) return '';
          return '+' + this.formatNumber(n) + ' 24h';
        },

        togglePinSelection(pinId) {
          if (this.selectedPinIds.includes(pinId)) {
            this.selectedPinIds = this.selectedPinIds.filter(id => id !== pinId);
          } else {
            this.selectedPinIds = [...this.selectedPinIds, pinId];
          }
        },

        toggleSelectAllPins() {
          const ids = this.paginatedPins.map(p => p.pin_id);
          const allSelected = ids.length > 0 && ids.every(id => this.selectedPinIds.includes(id));
          if (allSelected) {
            this.selectedPinIds = this.selectedPinIds.filter(id => !ids.includes(id));
          } else {
            this.selectedPinIds = Array.from(new Set([...this.selectedPinIds, ...ids]));
          }
        },

        isPinSelected(pinId) {
          return this.selectedPinIds.includes(pinId);
        },

        togglePinTags(pinId) {
          this.expandedPinTagIds[pinId] = !this.expandedPinTagIds[pinId];
        },

        isPinTagsExpanded(pinId) {
          return Boolean(this.expandedPinTagIds[pinId]);
        },

        async onOmnibarInput() {
          const q = (this.omnibarQuery || '').trim();
          if (q.length < 2) {
            this.typeaheadSuggestions = [];
            return;
          }
          this.isTypeaheadLoading = true;
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/typeahead?q=' + encodeURIComponent(q)));
            if (res.ok) {
              const data = await res.json();
              const list = data?.suggestions || data?.items || [];
              this.typeaheadSuggestions = list.map(s => (typeof s === 'string' ? s : (s.term || s.query || ''))).filter(Boolean).slice(0, 10);
            }
          } catch (_) {
          } finally {
            this.isTypeaheadLoading = false;
          }
        },

        async submitOmnibarKeyword() {
          const q = (this.omnibarQuery || '').trim();
          if (!q) return;
          this.isOmnibarDropdownOpen = false;
          if (/^https?:\\/\\/(pin\\.it|www\\.pinterest\\.|pinterest\\.)/i.test(q)) {
            await this.resolveAndInspectShortlink(q);
            return;
          }
          const existing = (this.keywords || []).find(k => String(k.keyword || '').toLowerCase() === q.toLowerCase());
          this.omnibarQuery = '';
          if (existing) await this.selectKeyword(existing, true);
          else this.openIntakeModal(q);
        },

        async resolveAndInspectShortlink(url) {
          try {
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/pins/resolve-shortlink?url=' + encodeURIComponent(url)));
            if (!res.ok) return;
            const data = await res.json();
            if (data?.success && data.pin_id) {
              await this.openPinInspector({ pin_id: data.pin_id });
            }
          } catch (_) {}
        },

        researchKeywordTag(tag) {
          const clean = String(tag || '').trim();
          if (!clean) return;
          this.openIntakeModal(clean);
        }`;
}
