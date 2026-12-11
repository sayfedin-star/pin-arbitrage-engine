/**
 * Keywords Client App — SERP & Newborn Matrix Navigation, Deduplication, Filtering & Pagination (< 445 LOC)
 */
export function getKeywordsClientSerpMembers() {
  return `        _resetSerpStudioSelections() {
          this.currentKeywordFolders = []; this.displacedPins = []; this.totalDisplacedCountServer = 0; this.displacedOffset = 0;
          this.selectedPinIds = []; this.activeVisualTagFilter = ''; this.activeVisualTagPair = null;
          this.activeDomainFilter = ''; this.activeCreatorFilter = ''; this.trendsData = null; this.relatedInterestsData = null;
          this._resetPromotedState(); this._resetNewbornState();
          if (typeof this._resetKwTaxState === 'function') this._resetKwTaxState();
          this.closeHoverPreview(); this.closeAnnotationPopover();
        },
        switchToDashboard() {
          this._abortKeywordScopedGates(true); this.isDetailsLoading = false; this.viewModeLevel = 'dashboard';
          this.selectedKeyword = null; this.selectedKeywordDetails = null; this._resetSerpStudioSelections();
          try {
            window.history.pushState({}, '', this.activeFolderId ? ('/campaigns/' + encodeURIComponent(this.activeFolderId) + '/keywords') : '/keywords');
          } catch (_) {}
        },
        switchToSerpStudio(kw) { if (!kw) return; this.viewModeLevel = 'serp_studio'; this.selectKeyword(kw, true); },
        navigateToKeyword(kw) {
          if (!kw) return;
          this.isKeywordSwitcherOpen = false;
          this.keywordSwitcherQuery = '';
          this.viewModeLevel = 'serp_studio';
          this.selectKeyword(kw, true);
        },
        onKeywordLinkClick(ev, kw, closeOmnibar = false) {
          if (!kw) return;
          if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || (ev.button !== undefined && ev.button !== 0))) return;
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          if (closeOmnibar) { this.isOmnibarDropdownOpen = false; this.omnibarQuery = ''; }
          this.navigateToKeyword(kw);
        },
        setSerpScope(rawScope) {
          const norm = String(rawScope || 'all').trim().toLowerCase();
          const mapped = norm === 'guest_gems' ? 'guest_only' : norm;
          this.serpScope = ['all', 'active', 'guest_only', 'newborn', 'displaced'].includes(mapped) ? mapped : 'all';
          this.pinPage = 1;
          if (this.serpScope === 'displaced' && this.selectedKeyword?.id && this.displacedVaultPins.length === 0) this.fetchDisplacedPins();
          if (this.serpScope === 'newborn' && this.selectedKeyword?.id && this.newbornLoadedForKeywordId !== this.selectedKeyword.id) this.fetchKeywordNewborn({ resetOffset: true });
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

          let preloadedData = null;
          let existingReq = null;
          if (!found) {
            existingReq = this._getReqGate('selectKeyword').next();
            this._abortKeywordScopedGates(false);
            try {
              const fetchOpts = existingReq.signal ? { signal: existingReq.signal } : undefined;
              const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/serp-compare?slug=' + encodeURIComponent(clean)), fetchOpts);
              if (!existingReq.isCurrent()) return;
              if (res.ok) {
                const data = await res.json();
                if (!existingReq.isCurrent()) return;
                found = data?.keyword || (data?.id ? data : null);
                if (found) preloadedData = data;
              }
            } catch (err) {
              if ((err && err.name === 'AbortError') || !existingReq.isCurrent()) return;
            }
          }

          if (found) {
            await this.selectKeyword(found, updateHistory, preloadedData ? { preloadedData, existingReq } : {});
          } else if (allowCreate) {
            if (!existingReq || existingReq.isCurrent()) this.isDetailsLoading = false;
            this.openIntakeModal(normalized);
          } else {
            if (existingReq && !existingReq.isCurrent()) return;
            this.selectedKeyword = { id: null, keyword: normalized };
            if (typeof this._setKwRawTaxonomyExplorer === 'function') this._setKwRawTaxonomyExplorer(null);
            this.selectedKeywordDetails = { current_pins: [], displaced_pins: [], guides: [], stats: {} };
            this._recomputePinScopes();
            this.isDetailsLoading = false;
            this.fetchTrends(normalized, false);
          }
        },

        async selectKeyword(kw, updateHistory = true, opts = {}) {
          if (!kw) return;
          const req = opts?.existingReq || this._getReqGate('selectKeyword').next();
          if (!req.isCurrent()) return;
          if (!opts?.existingReq) this._abortKeywordScopedGates(false);
          this.selectedKeyword = kw;
          this.activeKeywordQuery = kw.keyword || '';
          this.viewModeLevel = 'serp_studio';
          this.activeTab = 'serp';
          this.serpScope = 'all';
          this.pinPage = 1;
          this._resetSerpStudioSelections();
          this.isDetailsLoading = true;

          if (updateHistory) {
            try {
              const url = typeof this.getCanonicalKeywordHref === 'function'
                ? this.getCanonicalKeywordHref(kw)
                : ('/keywords/' + encodeURIComponent(String(kw.keyword || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')));
              window.history.pushState({ keywordId: kw.id }, '', url);
            } catch (_) {}
          }

          try {
            let needsEagerNewborn = false;
            const hasPreloaded = Boolean(opts && opts.preloadedData && typeof opts.preloadedData === 'object');
            if (kw.id || hasPreloaded) {
              let data = hasPreloaded ? opts.preloadedData : null;
              if (!data) {
                const fetchOpts = req.signal ? { signal: req.signal } : undefined;
                const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/serp-compare?keyword_id=' + encodeURIComponent(kw.id)), fetchOpts);
                if (!req.isCurrent()) return;
                if (!res.ok) throw new Error('HTTP ' + res.status);
                data = await res.json();
                if (!req.isCurrent()) return;
              }
              const rawTaxExplorer = data?.taxonomy_explorer || null;
              if (typeof this._setKwRawTaxonomyExplorer === 'function') this._setKwRawTaxonomyExplorer(rawTaxExplorer);
              this.selectedKeywordDetails = data
                ? { ...data, taxonomy_explorer: { last_updated_at: rawTaxExplorer?.last_updated_at || null } }
                : {};
              if (data?.keyword) this.selectedKeyword = { ...kw, ...data.keyword };
              const resolvedKwId = this.selectedKeyword?.id || kw.id;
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
              } else if (data?.promoted_count != null || data?.dual_serp_stats?.promoted_total_count != null) {
                this.promotedTotal = Number(data?.promoted_count ?? data?.dual_serp_stats?.promoted_total_count ?? 0);
                this.promotedActiveCount = Number(data?.dual_serp_stats?.promoted_active_count ?? 0);
              }

              // Eager Newborn hydration from SERP payload (eliminates initial-load Newborn 0 lag)
              if (Array.isArray(data?.newborn_pins)) {
                this.newbornPins = data.newborn_pins;
                this.newbornTotal = Number(data?.newborn_count ?? data.newborn_pins.length);
                const sc = data?.newborn_stage_counts || {};
                this.newbornStageCounts = {
                  discovered: Number(sc.discovered ?? data.newborn_pins.filter(p => (p.stage || 'discovered') === 'discovered').length),
                  watchlist: Number(sc.watchlist ?? data.newborn_pins.filter(p => p.stage === 'watchlist').length),
                  promoted: Number(sc.promoted ?? data.newborn_pins.filter(p => p.stage === 'promoted').length),
                  discarded: Number(sc.discarded ?? 0)
                };
                this.newbornWindowCounts = { ...this.newbornWindowCounts, all: this.newbornTotal };
                this.newbornLoadedForKeywordId = resolvedKwId;
              } else {
                if (data?.newborn_count != null) this.newbornTotal = Number(data.newborn_count);
                needsEagerNewborn = true;
              }
            }
            if (!req.isCurrent()) return;
            this._recomputePinScopes();
            this.fetchTrends(this.selectedKeyword?.keyword || kw.keyword, false);
            this.fetchCurrentKeywordFolders();
            const targetKwId = this.selectedKeyword?.id || kw.id;
            if (targetKwId && typeof this.fetchKeywordTaxonomy === 'function') {
              this.fetchKeywordTaxonomy('all', { silent: true }).catch(() => {});
            }
            if (needsEagerNewborn && targetKwId) {
              this.fetchKeywordNewborn({ resetOffset: true });
            }
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            console.error('selectKeyword error:', err);
            this.showToast('Failed to load SERP report: ' + err.message, 'error');
          } finally {
            if (req.isCurrent()) this.isDetailsLoading = false;
          }
        },

        async fetchTrends(term, force = false) {
          const clean = String(term || '').trim();
          if (!clean) return;
          const req = this._getReqGate('trends').next();
          this.isTrendsLoading = true;
          try {
            const country = this.appSettings?.default_country || 'US';
            const url = force
              ? this.getApiUrl('/api/keywords/trends/refresh')
              : this.getApiUrl('/api/keywords/trends?term=' + encodeURIComponent(clean) + '&country=' + encodeURIComponent(country));
            const payload = { term: clean, country, keyword_id: this.selectedKeyword?.id || undefined, folder_id: this.activeFolderId || undefined };
            const opts = force ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {};
            if (req.signal) opts.signal = req.signal;
            const res = await (window.apiFetch || fetch)(url, Object.keys(opts).length ? opts : undefined);
            if (!req.isCurrent()) return;
            if (res.ok) {
              const data = await res.json();
              if (!req.isCurrent()) return;
              this.trendsData = data?.data || data?.trends || data || null;
              if (typeof this._kwTaxPushSharedMatrix === 'function') this._kwTaxPushSharedMatrix();
              else if (typeof this.syncSharedMatrixSelection === 'function') this.syncSharedMatrixSelection();
            } else if (res.status === 429) {
              const errData = await res.json().catch(() => ({}));
              if (!req.isCurrent()) return;
              const waitSec = errData?.retry_after || errData?.remaining_seconds;
              this.showToast(waitSec ? ('Pinterest rate limit active. Retry in ' + waitSec + 's.') : (errData?.message || 'Rate limit active. Please retry shortly.'), 'warning');
            }
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            console.error('fetchTrends error:', err);
          } finally {
            if (req.isCurrent()) this.isTrendsLoading = false;
          }
        },

        async fetchDisplacedPins(keywordId, append = false) {
          const id = keywordId || this.selectedKeyword?.id;
          if (!id) return;
          const req = this._getReqGate('displaced').next();
          if (append) this.isLoadingMoreDisplaced = true;
          else this.isDisplacedLoading = true;
          try {
            const offset = append ? this.displacedOffset : 0;
            const opts = req.signal ? { signal: req.signal } : undefined;
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/displaced?keyword_id=' + encodeURIComponent(id) + '&limit=500&offset=' + offset), opts);
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(id)) return;
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            if (!req.isCurrent() || String(this.selectedKeyword?.id) !== String(id)) return;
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
            this._recomputePinScopes();
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            this.showToast('Failed to load displaced pins: ' + err.message, 'error');
          } finally {
            if (req.isCurrent()) { this.isDisplacedLoading = false; this.isLoadingMoreDisplaced = false; }
          }
        },

        async loadMoreDisplacedPins() {
          if (this.isLoadingMoreDisplaced || this.isDisplacedLoading) return;
          if (this.displacedVaultPins.length >= this.totalDisplacedCount) return;
          if (this.displacedOffset === 0 && this.displacedVaultPins.length > 0) this.displacedOffset = this.displacedVaultPins.length;
          await this.fetchDisplacedPins(this.selectedKeyword?.id, true);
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

        getPinVisualTags(pin) {
          if (!pin) return [];
          if (Array.isArray(pin._cachedVisualTags)) return pin._cachedVisualTags;
          const raw = pin.visual_annotations || pin.metadata?.visual_annotations || pin.annotations || pin.metadata?.annotations || [];
          const out = [];
          const seen = new Set();
          for (const item of (Array.isArray(raw) ? raw : [])) {
            const clean = String(typeof item === 'string' ? item : (item?.name || item?.label || item?.tag || '')).trim();
            if (!clean) continue;
            const k = clean.toLowerCase();
            if (!seen.has(k)) { seen.add(k); out.push(clean); }
          }
          return out;
        },

        rebuildPinCaches() {
          return this._recomputePinScopes();
        },

        _recomputePinScopes() {
          const activeRaw = Array.isArray(this.selectedKeywordDetails?.current_pins) ? this.selectedKeywordDetails.current_pins : [];
          const activeIds = new Set(activeRaw.map(p => String(p.pin_id)));
          const vaultRaw = (this.displacedPins || []).filter(p => !activeIds.has(String(p.pin_id)));
          const vaultIds = new Set(vaultRaw.map(p => String(p.pin_id)));

          const nbById = new Map();
          for (const np of (Array.isArray(this.newbornPins) ? this.newbornPins : [])) {
            const pid = String(np?.pin_id || '').trim();
            if (pid && String(np.stage || '').toLowerCase() !== 'discarded') nbById.set(pid, np);
          }

          const tagNewbornMeta = (p, isDisplaced) => {
            const pid = String(p.pin_id);
            const nb = nbById.get(pid);
            const base = { ...p, is_displaced: isDisplaced, is_newborn: Boolean(nb), is_newborn_only: false };
            if (nb) {
              base.newborn_stage = nb.stage || 'discovered'; base.stage = nb.stage || 'discovered';
              base.newborn_surface = nb.first_surface || (Array.isArray(nb.discovered_surfaces) ? nb.discovered_surfaces[0] : '') || 'search';
              base.first_surface = nb.first_surface || base.first_surface || '';
              base.discovered_surfaces = nb.discovered_surfaces || base.discovered_surfaces || [];
              base.is_watchlisted = Boolean(nb.is_watchlisted);
              if (nb.age_days != null && base.age_days == null) base.age_days = nb.age_days;
              if (nb.pin_age_days != null && base.pin_age_days == null) base.pin_age_days = nb.pin_age_days;
            }
            return base;
          };

          const organicActive = activeRaw.map(p => tagNewbornMeta(p, false));
          const organicVault = vaultRaw.map(p => tagNewbornMeta(p, true));
          const organicCombined = [...organicActive, ...organicVault];

          const newbornOnly = [];
          for (const [pid, nb] of nbById.entries()) {
            if (activeIds.has(pid) || vaultIds.has(pid)) continue;
              const nbPin = {
                ...nb, pin_id: pid, is_displaced: false, is_newborn: true, is_newborn_only: true,
                rank_position: null, guest_rank_position: null, serp_presence: 'newborn',
                newborn_stage: nb.stage || 'discovered', stage: nb.stage || 'discovered',
                newborn_surface: nb.first_surface || (Array.isArray(nb.discovered_surfaces) ? nb.discovered_surfaces[0] : '') || 'search',
                save_count: nb.save_count ?? nb.saves ?? null, repin_count: nb.repin_count ?? nb.repins ?? null,
                daily_save_velocity: nb.daily_save_velocity ?? nb.save_per_day ?? null,
                domain: nb.clean_domain || nb.domain || '', clean_domain: nb.clean_domain || nb.domain || '',
                created_at_pinterest: nb.created_at_pinterest || nb.pin_created_at || null
              };
              newbornOnly.push(nbPin);
          }

          const combined = [...organicCombined, ...newbornOnly];
          const newbornScoped = [...organicActive.filter(p => p.is_newborn), ...organicVault.filter(p => p.is_newborn), ...newbornOnly];

          const freq = {};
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
          }

          this._cachedOrganicCombinedPins = organicCombined;
          this._cachedCombinedPins = combined;
          this._cachedNewbornScopedPins = newbornScoped;
          this._cachedTagFreqMap = freq;
          this._recomputeSerpIntelV6();
          if (typeof this._kwTaxPushSharedMatrix === 'function') this._kwTaxPushSharedMatrix();
          else if (typeof this.syncSharedMatrixSelection === 'function') this.syncSharedMatrixSelection();
        },

        get allCombinedPins() { return this._cachedCombinedPins || []; },
        get organicCombinedPins() { return this._cachedOrganicCombinedPins || []; },
        get displacedVaultPins() { return this.organicCombinedPins.filter(p => p.is_displaced); },
        get newbornScopedPins() { return this._cachedNewbornScopedPins || []; },
        get totalDisplacedCount() { return Math.max(Number(this.totalDisplacedCountServer || 0), this.displacedVaultPins.length); },
        get totalCatalogCount() {
          const newbornOnlyCount = (this._cachedNewbornScopedPins || []).filter(p => p.is_newborn_only).length;
          return (this.selectedKeywordDetails?.current_pins || []).length + this.totalDisplacedCount + newbornOnlyCount;
        },

        get filteredPins() {
          let list = [];
          const scope = this.serpScope === 'guest_gems' ? 'guest_only' : this.serpScope;
          if (scope === 'active') list = this.organicCombinedPins.filter(p => !p.is_displaced);
          else if (scope === 'guest_only') list = this.organicCombinedPins.filter(p => !p.is_displaced && this.getPinPresence(p) === 'guest_only');
          else if (scope === 'newborn') {
            list = [...this.newbornScopedPins];
            const maxDaysMap = { '7d': 7, '14d': 14, '30d': 30, '60d': 60, '90d': 90 };
            const maxDays = maxDaysMap[this.newbornAgeWindow] || null;
            if (maxDays !== null) {
              const nowMs = Date.now();
              list = list.filter(p => {
                const age = this._pinLiveAgeDays(p, nowMs);
                return age !== null && age <= maxDays;
              });
            }
            if (this.newbornStageFilter === 'discovered') list = list.filter(p => !this.isNewbornPinTracked(p));
            else if (this.newbornStageFilter === 'tracked') list = list.filter(p => this.isNewbornPinTracked(p));
          } else if (scope === 'displaced') list = [...this.displacedVaultPins];
          else list = [...this.allCombinedPins];

          if (this.activeVisualTagFilter) {
            const target = this.activeVisualTagFilter.toLowerCase();
            list = list.filter(p => this.getPinVisualTags(p).some(t => t.toLowerCase() === target));
          }
          if (this.activeVisualTagPair?.tagA && this.activeVisualTagPair?.tagB) {
            const reqTags = [this.activeVisualTagPair.tagA, this.activeVisualTagPair.tagB, ...(this.activeVisualTagPair.extraTags || [])]
              .map(t => String(t || '').toLowerCase()).filter(Boolean);
            list = list.filter(p => {
              const lowers = this.getPinVisualTags(p).map(t => t.toLowerCase());
              return reqTags.every(rt => lowers.includes(rt));
            });
          }
          if (this.activeDomainFilter) {
            const targetDom = this.activeDomainFilter.trim().toLowerCase().replace(/^www\\./, '');
            list = list.filter(p => String(p.clean_domain || p.domain || '').trim().toLowerCase().replace(/^www\\./, '') === targetDom);
          }
          if (this.activeCreatorFilter) {
            const targetCreator = this.decodeText(this.activeCreatorFilter).replace(/^@+/, '').trim().toLowerCase();
            list = list.filter(p => {
              const u = String(p.creator_username || p.metadata?.pinner?.username || '').replace(/^@+/, '').trim().toLowerCase();
              const fn = this.decodeText(p.metadata?.pinner?.full_name || '').trim().toLowerCase();
              return (u && u === targetCreator) || (fn && fn === targetCreator);
            });
          }
          if (this.formatFilter && this.formatFilter !== 'ALL') {
            const normFmt = (raw) => String(raw || 'STANDARD IMAGE').trim().toUpperCase();
            const targetFmt = normFmt(this.formatFilter);
            const resolveFmt = (p) => {
              const rawFmt = String(p?.metadata?.format || p?.format || '').trim().toUpperCase();
              if (rawFmt === 'ORGANIC PIN') return 'ORGANIC PIN';
              if (typeof this.getCanonicalPinFormat === 'function') return normFmt(this.getCanonicalPinFormat(p));
              const fmt = rawFmt || 'STANDARD IMAGE';
              if (fmt === 'IDEA PIN') {
                const dom = String(p?.clean_domain || p?.domain || '').trim().toLowerCase();
                const hasRealDom = Boolean(dom && dom !== 'uploaded by user' && dom !== 'uploaded-by-user' && dom !== 'organic' && dom !== 'pin.it' && !dom.endsWith('pinterest.com'));
                const hasUrl = /^https?:\\/\\//i.test(String(p?.destination_url || p?.link || '').trim());
                if (p?.is_linkless === false || hasRealDom || hasUrl) {
                  return (p?.is_video || p?.metadata?.is_video || p?.videos || p?.metadata?.videos) ? 'VIDEO PIN' : 'STANDARD IMAGE';
                }
              }
              return fmt;
            };
            list = list.filter(p => resolveFmt(p) === targetFmt);
          }
          const q = (this.pinSearch || '').trim().toLowerCase();
          if (q) {
            list = list.filter(p => String(p.title || '').toLowerCase().includes(q)
              || String(p.clean_domain || p.domain || '').toLowerCase().includes(q)
              || String(p.board_name || p.metadata?.board_name || '').toLowerCase().includes(q)
              || String(p.creator_username || p.metadata?.pinner?.full_name || '').toLowerCase().includes(q)
              || String(p.pin_id || '').includes(q));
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
            return authTie !== 0 ? authTie : (Number(a.guest_rank_position ?? 9999) - Number(b.guest_rank_position ?? 9999));
          });
          return list;
        }`;
}
