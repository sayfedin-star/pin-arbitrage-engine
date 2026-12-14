/**
 * Keywords Client App — SERP Pin Formatting, Scope Deduplication, Filtering,
 * Visual Lens, Downloads & SVG Trajectory Helpers (<= 430 LOC)
 */

export function getKeywordsClientSerpFilterMembers() {
  return `        formatPinCreationMethod(pin) {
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
          const out = []; const seen = new Set();
          for (const item of (Array.isArray(raw) ? raw : [])) {
            const clean = String(typeof item === 'string' ? item : (item?.name || item?.label || item?.tag || '')).trim();
            if (!clean) continue;
            const k = clean.toLowerCase();
            if (!seen.has(k)) { seen.add(k); out.push(clean); }
            if (out.length >= 100) break;
          }
          return out;
        },

        _normalizePinRecord(pin, overrides = null) {
          if (!pin || typeof pin !== 'object') return pin;
          const base = overrides ? { ...pin, ...overrides } : { ...pin };
          if (base.visual_annotations || base.metadata?.visual_annotations || base.annotations || base.metadata?.annotations) delete base._cachedVisualTags;
          const tags = this.getPinVisualTags(base).slice(0, 100);
          base._cachedVisualTags = Object.freeze(tags);
          base._hasVisualTags = tags.length > 0;
          base._cachedVisualTagsSlice = Object.freeze(tags.slice(0, 1));
          base._extraTagsCount = Math.max(0, tags.length - 1);
          return base;
        },

        _patchPinArrayImmutable(list, targetId, patch) {
          if (!Array.isArray(list) || list.length === 0) return list;
          let changed = false;
          const next = list.map((row) => {
            if (!row || String(row.pin_id) !== targetId) return row;
            changed = true;
            return { ...row, ...patch };
          });
          const fr = (a) => (typeof this._freezeRows === 'function' ? this._freezeRows(a) : a);
          return changed ? fr(next) : list;
        },

        _patchCachedPinById(pinId, patch) {
          const targetId = String(pinId || '').trim();
          if (!targetId || !patch || typeof patch !== 'object') return;
          if (this.selectedKeywordDetails && Array.isArray(this.selectedKeywordDetails.current_pins)) {
            const nextCur = this._patchPinArrayImmutable(this.selectedKeywordDetails.current_pins, targetId, patch);
            if (nextCur !== this.selectedKeywordDetails.current_pins) this.selectedKeywordDetails.current_pins = nextCur;
          }
          this.displacedPins = this._patchPinArrayImmutable(this.displacedPins, targetId, patch);
          this.newbornPins = this._patchPinArrayImmutable(this.newbornPins, targetId, patch);
          this._cachedOrganicCombinedPins = this._patchPinArrayImmutable(this._cachedOrganicCombinedPins, targetId, patch);
          this._cachedCombinedPins = this._patchPinArrayImmutable(this._cachedCombinedPins, targetId, patch);
          this._cachedNewbornScopedPins = this._patchPinArrayImmutable(this._cachedNewbornScopedPins, targetId, patch);
        },

        rebuildPinCaches() { return this._recomputePinScopes(); },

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
            const nb = nbById.get(String(p.pin_id));
            const overrides = { is_displaced: isDisplaced, is_newborn: Boolean(nb), is_newborn_only: false };
            if (nb) {
              overrides.newborn_stage = nb.stage || 'discovered'; overrides.stage = nb.stage || 'discovered';
              overrides.newborn_surface = nb.first_surface || (Array.isArray(nb.discovered_surfaces) ? nb.discovered_surfaces[0] : '') || 'search';
              overrides.first_surface = nb.first_surface || p.first_surface || '';
              overrides.discovered_surfaces = nb.discovered_surfaces || p.discovered_surfaces || [];
              overrides.is_watchlisted = Boolean(nb.is_watchlisted);
              if (nb.age_days != null && p.age_days == null) overrides.age_days = nb.age_days;
              if (nb.pin_age_days != null && p.pin_age_days == null) overrides.pin_age_days = nb.pin_age_days;
            }
            return this._normalizePinRecord(p, overrides);
          };

          const organicActive = activeRaw.map(p => tagNewbornMeta(p, false));
          const organicVault = vaultRaw.map(p => tagNewbornMeta(p, true));
          const organicCombined = [...organicActive, ...organicVault];
          const newbornOnly = [];
          for (const [pid, nb] of nbById.entries()) {
            if (activeIds.has(pid) || vaultIds.has(pid)) continue;
            newbornOnly.push(this._normalizePinRecord(nb, {
              pin_id: pid, is_displaced: false, is_newborn: true, is_newborn_only: true,
              rank_position: null, guest_rank_position: null, serp_presence: 'newborn',
              newborn_stage: nb.stage || 'discovered', stage: nb.stage || 'discovered',
              newborn_surface: nb.first_surface || (Array.isArray(nb.discovered_surfaces) ? nb.discovered_surfaces[0] : '') || 'search',
              save_count: nb.save_count ?? nb.saves ?? null, repin_count: nb.repin_count ?? nb.repins ?? null,
              daily_save_velocity: nb.daily_save_velocity ?? nb.save_per_day ?? null,
              domain: nb.clean_domain || nb.domain || '', clean_domain: nb.clean_domain || nb.domain || '',
              created_at_pinterest: nb.created_at_pinterest || nb.pin_created_at || null
            }));
          }

          const combined = [...organicCombined, ...newbornOnly];
          const newbornScoped = [...organicActive.filter(p => p.is_newborn), ...organicVault.filter(p => p.is_newborn), ...newbornOnly];
          const freq = {};
          for (const pin of combined) {
            for (const t of this.getPinVisualTags(pin)) { const k = t.toLowerCase(); freq[k] = (freq[k] || 0) + 1; }
          }
          const fr = (a) => (typeof this._freezeRows === 'function' ? this._freezeRows(a) : a);
          this._cachedOrganicCombinedPins = fr(organicCombined);
          this._cachedCombinedPins = fr(combined);
          this._cachedNewbornScopedPins = fr(newbornScoped);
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
            const maxDays = ({ '7d': 7, '14d': 14, '30d': 30, '60d': 60, '90d': 90 })[this.newbornAgeWindow] || null;
            if (maxDays !== null) {
              const nowMs = Date.now();
              list = list.filter(p => { const age = this._pinLiveAgeDays(p, nowMs); return age !== null && age <= maxDays; });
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
            const reqTags = [this.activeVisualTagPair.tagA, this.activeVisualTagPair.tagB, ...(this.activeVisualTagPair.extraTags || [])].map(t => String(t || '').toLowerCase()).filter(Boolean);
            list = list.filter(p => { const lowers = this.getPinVisualTags(p).map(t => t.toLowerCase()); return reqTags.every(rt => lowers.includes(rt)); });
          }
          if (this.activeDomainFilter) {
            const targetDom = this.activeDomainFilter.trim().toLowerCase().replace(/^www\\./, '');
            list = list.filter(p => String(p.clean_domain || p.domain || '').trim().toLowerCase().replace(/^www\\./, '') === targetDom);
          }
          const resolveHandle = (p) => (typeof this.resolveCanonicalCreatorHandle === 'function'
            ? this.resolveCanonicalCreatorHandle(p)
            : (typeof window !== 'undefined' && window.PAE && typeof window.PAE.resolveCanonicalCreatorHandle === 'function'
              ? window.PAE.resolveCanonicalCreatorHandle(p)
              : String(p?.creator_username || p?.metadata?.pinner?.username || '').replace(/^@+/, '').trim()));
          if (this.activeCreatorFilter) {
            const targetCreator = this.decodeText(this.activeCreatorFilter).replace(/^@+/, '').trim().toLowerCase();
            list = list.filter(p => {
              const u = resolveHandle(p).toLowerCase();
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
                if (p?.is_linkless === false || hasRealDom || hasUrl) return (p?.is_video || p?.metadata?.is_video || p?.videos || p?.metadata?.videos) ? 'VIDEO PIN' : 'STANDARD IMAGE';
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
              || resolveHandle(p).toLowerCase().includes(q)
              || String(p.metadata?.pinner?.full_name || '').toLowerCase().includes(q)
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

export function getKeywordsClientInspectorMembers() {
  return `        async openVisualLens(pin, refresh = false) {
          if (!pin?.pin_id) return;
          const req = this._getReqGate('visualLens').next();
          this.visualLensPin = pin;
          if (!refresh) this.visualLensResults = this._freezeRows([]);
          this.visualLensError = '';
          this.relatedGraphLaunchStatus = '';
          const basePinUrl = '/api/pins/' + encodeURIComponent(pin.pin_id) + '/related-pins';
          this.visualLensMeta = { source_mode: '', related_graph_count: 0, cached: false, seed_deep_launch_url: basePinUrl + '/crawl', related_pins_url: basePinUrl };
          this.isVisualLensModalOpen = true;
          this.isVisualLensLoading = true;
          try {
            const qs = 'pin_id=' + encodeURIComponent(pin.pin_id) + (refresh ? '&refresh=true' : '');
            const res = await (window.apiFetch || fetch)(this.getApiUrl('/api/keywords/visual-search?' + qs), req.signal ? { signal: req.signal } : undefined);
            if (!req.isCurrent()) return;
            const data = await res.json().catch(() => ({}));
            if (!req.isCurrent()) return;
            if (!res.ok) throw new Error(data.error || data.message || ('HTTP ' + res.status));
            this.visualLensResults = this._freezeRows(data.matches || data.results || data.pins || []);
            if (data.seed_pin && typeof data.seed_pin === 'object') this.visualLensPin = { ...pin, ...data.seed_pin };
            this.visualLensMeta = {
              source_mode: data.source_mode || '', related_graph_count: Number(data.related_graph_count || 0), cached: Boolean(data.cached),
              seed_deep_launch_url: data.seed_deep_launch_url || (basePinUrl + '/crawl'), related_pins_url: data.related_pins_url || basePinUrl
            };
          } catch (err) {
            if ((err && err.name === 'AbortError') || !req.isCurrent()) return;
            this.visualLensError = err.message || 'Visual similarity scan failed.';
          } finally {
            if (req.isCurrent()) this.isVisualLensLoading = false;
          }
        },

        closeVisualLens() {
          this._abortReqGate('visualLens');
          this.isVisualLensLoading = false;
          this.isVisualLensModalOpen = false;
        },

        _normalizeInspectorCopy(raw) {
          return raw == null ? '' : this.decodeText(String(raw)).replace(/\\s+/g, ' ').trim().toLowerCase();
        },

        shouldShowInspectorSeoAlt(pinOverride = null, dossierOverride = null) {
          const pin = pinOverride || this.activeInspectorPin;
          const cr = (dossierOverride || this.dossierData)?.creative;
          const altNorm = this._normalizeInspectorCopy(cr?.alt_text || pin?.seo_alt_text || '');
          if (!altNorm) return true;
          const descNorm = this._normalizeInspectorCopy(cr?.description || pin?.description || pin?.metadata?.description || '');
          return !descNorm || altNorm !== descNorm;
        },

        getPinDossierUrl(pin) {
          if (!pin?.pin_id) return '#';
          const base = '/pin/' + encodeURIComponent(pin.pin_id);
          return this.selectedKeyword?.id ? (base + '?keyword_id=' + encodeURIComponent(this.selectedKeyword.id)) : base;
        },

        copyToClipboard(text, msg = 'Copied to clipboard') {
          const clean = String(text || '').trim();
          if (clean) window.PAE.copyText(clean, { toast: true, successMessage: msg, errorMessage: 'Copy failed' });
        },

        copySEOFormula() {
          const kw = this.selectedKeyword?.keyword || this.activeKeywordQuery || '';
          const guides = (this.selectedKeywordDetails?.guides || []).slice(0, 6).map(g => g.display_label || g.term).filter(Boolean);
          this.copyToClipboard(guides.length ? (kw + ' | ' + guides.join(', ')) : kw, 'Copied SEO title formula.');
        },

        getCanonicalPinFormat(pin, style = 'upper') {
          if (typeof window !== 'undefined' && window.PAE && typeof window.PAE.resolvePinFormat === 'function') {
            return window.PAE.resolvePinFormat(pin, { style });
          }
          const isTitle = style === 'title';
          if (pin?.is_video === true) return isTitle ? 'Video Pin' : 'VIDEO PIN';
          if (pin?.is_product === true) return isTitle ? 'Product Pin' : 'PRODUCT PIN';
          if (pin?.is_carousel === true) return isTitle ? 'Carousel' : 'CAROUSEL';
          return isTitle ? 'Standard Image' : 'STANDARD IMAGE';
        },

        getNonStandardFormatBadge(pin) {
          const label = this.getCanonicalPinFormat(pin, 'title');
          return label && label !== 'Standard Image' ? label : '';
        },

        getPinMethod(pin) {
          const raw = String(pin?.creation_method || pin?.method || pin?.metadata?.creation_method || pin?.metadata?.method || 'uploaded').toLowerCase();
          if ((raw === 'idea_pin' || raw === 'story_pin') && typeof window !== 'undefined' && window.PAE && typeof window.PAE.isTrueIdeaPin === 'function' && !window.PAE.isTrueIdeaPin(pin)) {
            return pin?.is_video ? 'video' : 'pinterest_platform';
          }
          return raw;
        },

        formatPinMethodLabel(pin) {
          const m = this.getPinMethod(pin);
          if (m.includes('carousel')) return 'Carousel';
          if (m.includes('video')) return 'Video Pin';
          if (m === 'idea_pin' || m === 'story_pin') return 'Idea Pin';
          if (m.includes('scraped') || m.includes('bookmark')) return 'Web Saved';
          if (m.includes('api')) return 'Scheduled API';
          return 'Direct Upload';
        },

        getPinCreatedDate(pin) {
          return pin?.created_at_pinterest || pin?.pin_created_at || pin?.created_at || pin?.metadata?.created_at_pinterest || pin?.metadata?.created_at || null;
        },
        formatPinCreated(pin) { return this.formatLocaleDate(this.getPinCreatedDate(pin)); },
        formatPinAge(pin) {
          const d = this.getPinCreatedDate(pin);
          if (!d) return '';
          const ms = Date.now() - new Date(d).getTime();
          return (Number.isFinite(ms) && ms >= 0) ? this.formatAge(Math.floor(ms / 86400000), { months: true }) : '';
        },

        generateSparklinePath(points, width = 80, height = 20) {
          if (!Array.isArray(points) || points.length < 2) return '';
          const nums = points.map(Number).filter(Number.isFinite);
          if (nums.length < 2) return '';
          const min = Math.min(...nums);
          const span = Math.max(1, Math.max(...nums) - min);
          return nums.map((v, i) => (i === 0 ? 'M' : 'L') + ((i / (nums.length - 1)) * width).toFixed(1) + ',' + (height - ((v - min) / span) * (height - 4) - 2).toFixed(1)).join(' ');
        },

        getTrendsAreaPath(points, width = 800, height = 180) {
          if (!Array.isArray(points) || points.length < 2) return { line: '', area: '' };
          const nums = points.map(p => { const n = Number((p !== null && typeof p === 'object') ? (p.value ?? p.count ?? 0) : p); return Number.isFinite(n) ? Math.max(0, n) : 0; });
          const max = Math.max(100, ...nums);
          const line = nums.map((v, i) => (i === 0 ? 'M' : 'L') + Number(((i / (nums.length - 1)) * width).toFixed(1)) + ',' + Number((height - (v / max) * (height - 16) - 8).toFixed(1))).join(' ');
          return { line, area: line + ' L' + width + ',' + height + ' L0,' + height + ' Z' };
        },

        getTrajectoryDualSvg(snapshots, width = 600, height = 180) {
          if (!Array.isArray(snapshots) || snapshots.length < 2) return { savesLine: '', savesArea: '', repinsLine: '', savesMax: 0, repinsMax: 0 };
          const toNum = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, n) : 0; };
          const saves = snapshots.map(s => toNum(s?.save_count ?? s?.saves ?? 0));
          const repins = snapshots.map(s => toNum(s?.repin_count ?? s?.repins ?? 0));
          const savesMax = Math.max(1, ...saves);
          const repinsMax = Math.max(1, ...repins);
          const mk = (vals, maxVal) => vals.map((v, i) => (i === 0 ? 'M' : 'L') + ((i / (vals.length - 1)) * width).toFixed(1) + ',' + (height - ((v / maxVal) * (height - 16)) - 8).toFixed(1)).join(' ');
          const savesLine = mk(saves, savesMax);
          return { savesLine, savesArea: savesLine + ' L' + width + ',' + height + ' L0,' + height + ' Z', repinsLine: mk(repins, repinsMax), savesMax, repinsMax };
        },

        get cachedTrajectorySvg() {
          const rows = this.visibleTrajectoryRows();
          const len = rows.length;
          const first = len ? rows[0] : null;
          const last = len ? rows[len - 1] : null;
          const key = this.trajectoryRange + '|' + len + '|' + (first?.snapshot_date || '') + ':' + (first?.save_count ?? '') + ':' + (first?.repin_count ?? '') + '|' + (last?.snapshot_date || '') + ':' + (last?.save_count ?? '') + ':' + (last?.repin_count ?? '');
          if (this._cachedTrajectoryKey === key && this._cachedTrajectoryVal) return this._cachedTrajectoryVal;
          this._cachedTrajectoryKey = key;
          this._cachedTrajectoryVal = this.getTrajectoryDualSvg(rows, 600, 180);
          return this._cachedTrajectoryVal;
        }`;
}
