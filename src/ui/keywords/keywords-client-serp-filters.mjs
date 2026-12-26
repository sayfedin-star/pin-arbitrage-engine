/**
 * Keywords Client App — SERP Pin Formatting, Scope Deduplication, Filtering,
 * Visual Tags, Clipboard & SVG Trajectory Helpers (<= 430 LOC)
 */

export function getKeywordsClientSerpFilterMembers() {
  return `        getPinVisualTags(pin) {
          if (!pin) return [];
          if (Array.isArray(pin._cachedVisualTags)) return pin._cachedVisualTags;
          const raw = pin.visual_annotations || pin.metadata?.visual_annotations || pin.annotations || pin.metadata?.annotations || [];
          const out = []; const seen = new Set();
          for (const item of (Array.isArray(raw) ? raw : [])) {
            const clean = String(typeof item === 'string' ? item : (item?.name || item?.label || item?.tag || '')).trim();
            if (!clean) continue;
            const k = clean.toLowerCase();
            if (!seen.has(k)) { seen.add(k); out.push(clean); }
            if (out.length >= 9) break;
          }
          return out;
        },

        _normalizePinRecord(pin, overrides = null) {
          if (!pin || typeof pin !== 'object') return pin;
          const base = overrides ? { ...pin, ...overrides } : { ...pin };
          if (base.visual_annotations || base.metadata?.visual_annotations || base.annotations || base.metadata?.annotations) delete base._cachedVisualTags;
          const tags = this.getPinVisualTags(base).slice(0, 9);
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

        _recomputePinScopes() {
          const activeRaw = Array.isArray(this.selectedKeywordDetails?.current_pins) ? this.selectedKeywordDetails.current_pins : [];
          const activeIds = new Set(activeRaw.map(p => String(p.pin_id)));
          const activeSigs = new Set(activeRaw.map(p => String(p?.image_signature || '').trim().toLowerCase()).filter(Boolean));
          const unresolvedRaw = Array.isArray(this.selectedKeywordDetails?.unresolved_guest_pins) ? this.selectedKeywordDetails.unresolved_guest_pins : [];
          const seenUnresolvedSigs = new Set();
          const unresolvedGuest = [];
          for (const u of unresolvedRaw) {
            const sig = String(u?.image_signature || '').trim();
            const sigLow = sig.toLowerCase();
            if (!sigLow || activeSigs.has(sigLow) || seenUnresolvedSigs.has(sigLow)) continue;
            seenUnresolvedSigs.add(sigLow);
            unresolvedGuest.push(this._normalizePinRecord(u, {
              pin_id: '', image_signature: sig, is_displaced: false, is_newborn: false, is_newborn_only: false,
              is_unresolved_guest: true, serp_presence: 'guest_unresolved', rank_position: null,
              domain: u.clean_domain || u.domain || '', clean_domain: u.clean_domain || u.domain || ''
            }));
          }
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
          const organicCombined = [...organicActive, ...unresolvedGuest, ...organicVault];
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
        },

        get allCombinedPins() { return this._cachedCombinedPins || []; },
        get organicCombinedPins() { return this._cachedOrganicCombinedPins || []; },
        get displacedVaultPins() { return this.organicCombinedPins.filter(p => p.is_displaced); },
        get newbornScopedPins() { return this._cachedNewbornScopedPins || []; },
        get totalDisplacedCount() { return Math.max(Number(this.totalDisplacedCountServer || 0), this.displacedVaultPins.length); },
        get displacedScopeCount() {
          const srv = this.selectedKeywordDetails?.scope_counts;
          if (srv && srv.displaced != null && Number.isFinite(Number(srv.displaced))) return Number(srv.displaced);
          return this.totalDisplacedCount;
        },
        get activeSerpCount() {
          const srv = this.selectedKeywordDetails?.scope_counts;
          if (srv && srv.active != null && Number.isFinite(Number(srv.active))) return Number(srv.active);
          return this.organicCombinedPins.filter(p => !p.is_displaced).length;
        },
        get totalCatalogCount() {
          const srv = this.selectedKeywordDetails?.scope_counts;
          if (srv && srv.all != null && Number.isFinite(Number(srv.all))) return Number(srv.all);
          const newbornOnlyCount = (this._cachedNewbornScopedPins || []).filter(p => p.is_newborn_only).length;
          const unresolvedCount = this.organicCombinedPins.filter(p => p.is_unresolved_guest).length;
          return (this.selectedKeywordDetails?.current_pins || []).length + unresolvedCount + this.displacedScopeCount + newbornOnlyCount;
        },

        get filteredPins() {
          let list = [];
          const scope = this.serpScope === 'guest_gems' ? 'guest_only' : this.serpScope;
          if (scope === 'active') list = this.organicCombinedPins.filter(p => !p.is_displaced);
          else if (scope === 'guest_only') list = this.organicCombinedPins.filter(p => { const pres = this.getPinPresence(p); return !p.is_displaced && (pres === 'guest_only' || pres === 'guest_unresolved'); });
          else if (scope === 'newborn') {
            list = [...this.newbornScopedPins];
            const maxDays = ({ '7d': 7, '14d': 14, '30d': 30, '60d': 60, '90d': 90 })[this.newbornAgeWindow] || null;
            if (maxDays !== null) {
              const nowMs = Date.now();
              list = list.filter(p => { const age = this._pinLiveAgeDays(p, nowMs); return age !== null && age <= maxDays; });
            }
            if (this.newbornStageFilter === 'discovered') list = list.filter(p => !this.isNewbornPinTracked(p));
            else if (this.newbornStageFilter === 'tracked') list = list.filter(p => this.isNewbornPinTracked(p));
          } else if (scope === 'displaced') {
            if (this.isServerDisplacedPaging) return [...this.displacedVaultPins];
            list = [...this.displacedVaultPins];
          } else list = [...this.allCombinedPins];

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
                const isOrg = typeof this.isOrganicDomain === 'function' ? this.isOrganicDomain(dom) : Boolean(window.PAE?.isOrganicDomain?.(dom));
                const hasRealDom = Boolean(dom && !isOrg);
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

          const toOptNum = (v) => (v === null || v === undefined || typeof v === 'boolean' || (typeof v === 'string' && v.trim() === '')) ? null : (Number.isFinite(Number(v)) ? Number(v) : null);
          const cmpDescNullsLast = (va, vb) => (va === null && vb === null) ? 0 : (va === null ? 1 : (vb === null ? -1 : (vb - va)));
          const sort = this.pinSort || 'rank';
          list.sort((a, b) => {
            if (sort === 'velocity') return cmpDescNullsLast(toOptNum(a.daily_save_velocity), toOptNum(b.daily_save_velocity));
            if (sort === 'saves') return cmpDescNullsLast(toOptNum(a.save_count ?? a.metadata?.raw_saves), toOptNum(b.save_count ?? b.metadata?.raw_saves));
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
  return `        _normalizeInspectorCopy(raw) {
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

        getPinMethod(pin) {
          const raw = String(pin?.creation_method || pin?.method || pin?.metadata?.creation_method || pin?.metadata?.method || 'uploaded').toLowerCase();
          if ((raw === 'idea_pin' || raw === 'story_pin') && typeof window !== 'undefined' && window.PAE && typeof window.PAE.isTrueIdeaPin === 'function' && !window.PAE.isTrueIdeaPin(pin)) {
            return pin?.is_video ? 'video' : 'pinterest_platform';
          }
          return raw;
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
          const parsed = points.map((p) => {
            if (p === null || p === undefined || typeof p === 'boolean' || (typeof p === 'string' && p.trim() === '')) return null;
            const n = Number(p);
            return Number.isFinite(n) ? n : null;
          });
          const valid = parsed.filter((v) => v !== null);
          if (valid.length < 2) return '';
          const min = Math.min(...valid);
          const span = Math.max(1, Math.max(...valid) - min);
          const denom = parsed.length - 1;
          const segs = [];
          let cur = [];
          for (let i = 0; i < parsed.length; i++) {
            const v = parsed[i];
            if (v !== null) {
              cur.push(((i / denom) * width).toFixed(1) + ',' + (height - ((v - min) / span) * (height - 4) - 2).toFixed(1));
            } else if (cur.length > 0) {
              if (cur.length >= 2) segs.push(cur.map((pt, idx) => (idx === 0 ? 'M' : 'L') + pt).join(' '));
              cur = [];
            }
          }
          if (cur.length >= 2) segs.push(cur.map((pt, idx) => (idx === 0 ? 'M' : 'L') + pt).join(' '));
          return segs.join(' ');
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
          const toOptNonNeg = (v) => {
            if (v === null || v === undefined || typeof v === 'boolean' || (typeof v === 'string' && v.trim() === '')) return null;
            const n = Number(v);
            return Number.isFinite(n) ? Math.max(0, n) : null;
          };
          const saves = snapshots.map(s => toOptNonNeg(s?.save_count ?? s?.saves));
          const repins = snapshots.map(s => toOptNonNeg(s?.repin_count ?? s?.repins));
          const validSaves = saves.filter(v => v !== null);
          const validRepins = repins.filter(v => v !== null);
          const savesMax = validSaves.length > 0 ? Math.max(1, ...validSaves) : 0;
          const repinsMax = validRepins.length > 0 ? Math.max(1, ...validRepins) : 0;
          const denom = snapshots.length - 1;
          const buildRuns = (vals, maxVal) => {
            if (!maxVal) return [];
            const runs = [];
            let cur = [];
            for (let i = 0; i < vals.length; i++) {
              const v = vals[i];
              if (v !== null) {
                cur.push({ x: ((i / denom) * width).toFixed(1), y: (height - ((v / maxVal) * (height - 16)) - 8).toFixed(1) });
              } else if (cur.length > 0) {
                runs.push(cur);
                cur = [];
              }
            }
            if (cur.length > 0) runs.push(cur);
            return runs;
          };
          const toLine = (runs) => runs.filter(r => r.length >= 2).map(r => r.map((p, i) => (i === 0 ? 'M' : 'L') + p.x + ',' + p.y).join(' ')).join(' ');
          const toArea = (runs) => runs.filter(r => r.length >= 2).map(r => r.map((p, i) => (i === 0 ? 'M' : 'L') + p.x + ',' + p.y).join(' ') + ' L' + r[r.length - 1].x + ',' + height + ' L' + r[0].x + ',' + height + ' Z').join(' ');
          const savesRuns = buildRuns(saves, savesMax);
          const repinsRuns = buildRuns(repins, repinsMax);
          return { savesLine: toLine(savesRuns), savesArea: toArea(savesRuns), repinsLine: toLine(repinsRuns), savesMax, repinsMax };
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
