/**
 * Campaign Folders Client Mixin — Window Telemetry, Pin Table Filtering & Tracked Seeds (< 380 LOC)
 */
export function getFoldersClientPinsMembers() {
  return `
        selectedTimeWindow: '24h',
        trackedPinsSummary: {
          items: [],
          total: 0,
          serp_top_n: 25,
          source_counts: { all: 0, search: 0, newborn: 0, related: 0 }
        },
        trackedPinsSourceFilter: 'all',
        trackedPinsLoading: false,
        selectedStudioPinIds: [],
        pinGraphSeeds: [],
        pinGraphExpanded: false,
        manualPinGraphSeedInput: '',
        queueingPinGraphSeeds: false,
        scopeFilter: 'all',
        sortBy: 'velocity_desc',
        currentPage: 1,
        pageSize: 10,
        searchQuery: '',
        entityFilter: { type: null, value: null },
        activeMatrixFilter: null,
        expandedPinRanks: {},
        onlyBreakoutBabyDomains: false,
        onlyVacuumPins: false,
        onlyFreshRockets: false,
        onlySurging24h: false,
        pinTagsPopover: { open: false, pinId: null, tags: [], x: 0, y: 0, mode: 'crossover' },
        _pinsCacheKey: '',
        _cachedFilteredPins: null,

        isLinklessVacuumDomain(domainStr) {
          const d = String(domainStr || '').trim().toLowerCase();
          return !d || d === 'uploaded by user' || d === 'uploaded-by-user' || d === 'organic';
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

        _toSignedInt(v) {
          if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
          const n = Number(v);
          return Number.isFinite(n) ? Math.round(n) : null;
        },

        getSelectedWindowLabel() {
          return ({ '24h': '24h Velocity', '5d': '5d Gains', '7d': '7d Gains', '10d': '10d Gains', '15d': '15d Gains', all: 'All-Time Saves' })[this.selectedTimeWindow] || 'Daily Velocity';
        },

        getPinWindowGain(sp) {
          if (!sp) return null;
          const win = this.selectedTimeWindow;
          if (win === '24h') return this._toSignedInt(sp.effective_velocity ?? sp.delta_saves_24h ?? sp.daily_save_velocity);
          if (win === 'all') { const v = this._toSignedInt(sp.save_count); return v !== null ? Math.max(0, v) : null; }
          return this._toSignedInt(sp['gains_' + win]);
        },

        getPinWindowRepins(sp) {
          if (!sp) return null;
          const win = this.selectedTimeWindow;
          if (win === 'all') { const v = this._toSignedInt(sp.repin_count); return v !== null ? Math.max(0, v) : null; }
          if (win === '24h') return this._toSignedInt(sp.delta_repins_24h ?? sp.daily_repin_velocity);
          return this._toSignedInt(sp['repins_gains_' + win]);
        },

        formatPinWindowPrimary(sp) {
          const gain = this.getPinWindowGain(sp);
          if (gain === null) return (this.selectedTimeWindow === '24h' && sp?.is_day1_blocked) ? 'Day 1' : '—';
          if (this.selectedTimeWindow === '24h') return (gain > 0 ? '+' : '') + this.formatNumber(gain) + '/d';
          if (this.selectedTimeWindow === 'all') return this.formatNumber(gain) + ' saves';
          return (gain > 0 ? '+' : '') + this.formatNumber(gain) + ' (' + this.selectedTimeWindow + ')';
        },

        canRemoveCampaignPin(sp) {
          if (!sp || typeof sp !== 'object') return false;
          if (sp.has_active_rank === true) return false;
          if (sp.can_remove_tracked === true) return true;
          return Boolean(sp.is_tracked_pin || sp.is_newborn_tracked || (Array.isArray(sp.tracked_sources) && sp.tracked_sources.length > 0));
        },

        _computeClusterWindowSum(metricKey, covKey, pinGetter) {
          const win = this.selectedTimeWindow;
          const summaryWin = this.crossoverData?.summary?.multi_window_gains?.[win];
          if (summaryWin && summaryWin[metricKey] !== undefined && summaryWin[metricKey] !== null && Number.isFinite(Number(summaryWin[metricKey]))) {
            if (win !== '24h' && win !== 'all' && summaryWin[covKey] === 0) return null;
            const rounded = Math.round(Number(summaryWin[metricKey]));
            return win === 'all' ? Math.max(0, rounded) : rounded;
          }
          const pins = this.crossoverData?.all_pins || this.crossoverData?.super_pins || [];
          if (!pins.length) return null;
          let sum = 0;
          let covered = 0;
          for (const p of pins) {
            const v = pinGetter.call(this, p);
            if (v !== null) { sum += v; covered++; }
          }
          return covered === 0 ? null : sum;
        },

        get clusterWindowSavesGains() {
          return this._computeClusterWindowSum('saves', 'saves_coverage', this.getPinWindowGain);
        },

        get clusterWindowRepinsGains() {
          return this._computeClusterWindowSum('repins', 'repins_coverage', this.getPinWindowRepins);
        },

        get clusterAvgVelocity() {
          const pins = this.crossoverData?.all_pins || this.crossoverData?.super_pins || [];
          const valid = pins.filter((p) => p.daily_save_velocity !== null && p.daily_save_velocity !== undefined && p.daily_save_velocity !== '' && Number.isFinite(Number(p.daily_save_velocity)));
          if (!valid.length) return null;
          const totalVel = valid.reduce((sum, p) => sum + Number(p.daily_save_velocity), 0);
          return (totalVel / valid.length).toFixed(1);
        },

        get clusterCompetitorAudienceGains() {
          const win = this.selectedTimeWindow;
          if (win === '5d' || win === '10d' || win === '15d') return null;
          const fullRollup = this.crossoverData?.summary?.competitor_audience_gains;
          if (fullRollup && fullRollup[win] !== undefined && fullRollup[win] !== null && Number.isFinite(Number(fullRollup[win]))) {
            return Math.max(0, Math.round(Number(fullRollup[win])));
          }
          const creators = this.crossoverData?.top_creators || [];
          if (!creators.length) return null;
          return creators.reduce((sum, c) => {
            const val = win === '24h' ? Number(c.delta_reach_24h ?? c.delta_monthly_reach ?? 0) : (win === '7d' ? Number(c.reach_delta_7d ?? 0) : Number(c.monthly_reach ?? c.delta_audience_30d ?? 0));
            return sum + Math.max(0, Number.isFinite(val) ? val : 0);
          }, 0);
        },

        toggleSelectStudioPin(pinId) {
          const pid = String(pinId || '').trim();
          if (!pid) return;
          this.selectedStudioPinIds = this.selectedStudioPinIds.includes(pid) ? this.selectedStudioPinIds.filter((id) => id !== pid) : [...this.selectedStudioPinIds, pid];
        },
        clearStudioPinSelection() { this.selectedStudioPinIds = []; },

        async loadTrackedPinsSummary(sourceType = null) {
          if (!this.activeFolderId) return;
          const activeSource = sourceType !== null ? sourceType : this.trackedPinsSourceFilter;
          this.trackedPinsSourceFilter = activeSource || 'all';
          this.trackedPinsLoading = true;
          try {
            const qs = this.trackedPinsSourceFilter && this.trackedPinsSourceFilter !== 'all'
              ? ('?source_type=' + encodeURIComponent(this.trackedPinsSourceFilter))
              : '';
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + this.activeFolderId + '/tracked-pins' + qs);
            if (res.ok) {
              const data = await res.json().catch(() => ({}));
              this.trackedPinsSummary = {
                items: Array.isArray(data.items) ? data.items : (Array.isArray(data.tracked_pins) ? data.tracked_pins : []),
                total: Number(data.total || 0),
                serp_top_n: Number(data.serp_top_n || this.activeFolder?.serp_top_n || 25),
                source_counts: data.source_counts || { all: 0, search: 0, newborn: 0, related: 0 }
              };
            }
          } catch (_) {} finally {
            this.trackedPinsLoading = false;
            this._refreshIcons();
          }
        },

        async removeTrackedPin(pinId, sourceType = null) {
          if (!this.activeFolderId || !pinId) return;
          const targetId = String(pinId);
          try {
            const qs = sourceType ? ('?source_type=' + encodeURIComponent(sourceType)) : '';
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + this.activeFolderId + '/tracked-pins/' + encodeURIComponent(targetId) + qs, { method: 'DELETE' });
            if (res.ok) {
              if (this.crossoverData && Array.isArray(this.crossoverData.all_pins)) {
                const nextPins = [];
                for (const p of this.crossoverData.all_pins) {
                  if (String(p.pin_id) !== targetId) { nextPins.push(p); continue; }
                  if (p.has_active_rank || p.has_vault_rank) {
                    const keepProv = Array.isArray(p.provenance_sources)
                      ? p.provenance_sources.filter((s) => s === 'active_serp' || s === 'vault')
                      : [];
                    nextPins.push({
                      ...p,
                      is_tracked_pin: false,
                      is_newborn_tracked: false,
                      tracked_sources: [],
                      can_remove_tracked: false,
                      provenance_sources: keepProv
                    });
                  }
                }
                const _fr = (arr) => (typeof window !== 'undefined' && window.PAE && typeof window.PAE.freezeRows === 'function') ? window.PAE.freezeRows(arr) : arr;
                this.crossoverData.all_pins = _fr(nextPins);
                if (Array.isArray(this.crossoverData.super_pins)) {
                  this.crossoverData.super_pins = _fr(this.crossoverData.super_pins.filter((p) => String(p.pin_id) !== targetId || Boolean(p.has_active_rank || p.has_vault_rank)));
                }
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
              this.showToast('Dismissed Pin #' + targetId + ' from campaign', 'info');
              await this.loadTrackedPinsSummary(this.trackedPinsSourceFilter);
            } else {
              const data = await res.json().catch(() => ({}));
              this.showToast(data?.message || data?.error || 'Failed to dismiss pin', 'error');
            }
          } catch (err) {
            this.showToast('Failed to dismiss pin: ' + err.message, 'error');
          }
        },

        async loadPinGraphSeeds() {
          if (!this.activeFolderId) return;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + this.activeFolderId + '/pin-graph-seeds');
            if (res.ok) {
              const data = await res.json().catch(() => ({}));
              this.pinGraphSeeds = Array.isArray(data.seeds) ? data.seeds : [];
            }
          } catch (_) {}
        },

        async queueSelectedForRelatedPins(pinIdsOverride = null) {
          if (!this.activeFolderId || this.queueingPinGraphSeeds) return;
          const pinIds = Array.isArray(pinIdsOverride) && pinIdsOverride.length ? pinIdsOverride : this.selectedStudioPinIds;
          if (!pinIds.length) {
            this.showToast('Select at least one pin first', 'warning');
            return;
          }
          this.queueingPinGraphSeeds = true;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + this.activeFolderId + '/pin-graph-seeds', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ pin_ids: pinIds, depth: 1, dispatch_now: true })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success) {
              const count = data.added || pinIds.length;
              const skipped = Number(data.dispatch?.skipped_fresh_count || 0);
              const dispatched = Number(data.dispatch?.dispatched_count ?? (data.dispatch?.dispatched ? count : 0));
              const msg = skipped > 0 && dispatched === 0
                ? (data.dispatch?.message || ('All ' + skipped + ' seed pin(s) were already crawled within 14 days'))
                : (data.dispatch?.dispatched
                  ? ('Dispatched Related Pins crawl for ' + dispatched + ' seed pin(s)' + (skipped > 0 ? (' (' + skipped + ' fresh skipped)') : ''))
                  : ('Queued ' + count + ' seed pin(s) for Related Pins'));
              this.showToast(msg, skipped > 0 && dispatched === 0 ? 'info' : 'success');
              this.selectedStudioPinIds = [];
              await this.loadPinGraphSeeds();
            } else {
              this.showToast(data.message || data.error || 'Failed to launch Related Pins crawl', 'error');
            }
          } catch (err) {
            this.showToast('Network error: ' + err.message, 'error');
          } finally {
            this.queueingPinGraphSeeds = false;
          }
        },

        async queueManualPinGraphSeeds() {
          const raw = String(this.manualPinGraphSeedInput || '').trim();
          if (!raw) {
            this.showToast('Paste at least one Pin ID or URL', 'warning');
            return;
          }
          const ids = Array.from(new Set(raw.split(/[\\s,]+/).map((p) => (String(p).match(/\\d{10,30}/) || [''])[0]).filter(Boolean)));
          if (!ids.length) {
            this.showToast('No valid Pin IDs found', 'warning');
            return;
          }
          await this.queueSelectedForRelatedPins(ids);
          this.manualPinGraphSeedInput = '';
        },

        async removePinGraphSeed(pinId) {
          if (!this.activeFolderId || !pinId) return;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/folders/' + this.activeFolderId + '/pin-graph-seeds/' + encodeURIComponent(pinId), { method: 'DELETE' });
            if (res.ok) {
              this.showToast('Removed seed Pin #' + pinId, 'info');
              await this.loadPinGraphSeeds();
            }
          } catch (err) {
            this.showToast('Network error: ' + err.message, 'error');
          }
        },

        async sendCreatorToWatchlist(username, displayLabel = '') {
          const clean = String(username || '').replace(/^@+/, '').trim();
          if (!clean) return;
          try {
            const res = await (window.safeApiFetch || fetch)('/api/watchlist', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ entity_type: 'creator', entity_key: clean, notes: String(displayLabel || clean).trim(), sweep_mode: 'metrics_only', ...(this.activeFolderId ? { added_from_folder_id: Number(this.activeFolderId) } : {}) })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.success) {
              this.showToast('Added @' + clean + ' to Watchlist', 'success');
            } else {
              this.showToast(data.error || 'Failed to add creator to Watchlist', 'error');
            }
          } catch (err) {
            this.showToast('Watchlist error: ' + err.message, 'error');
          }
        },

        setEntityFilter(type, value) {
          if (!value) return;
          this.entityFilter = { type, value };
          this.currentPage = 1;
          this.showToast('Filtered pins by ' + type + ': ' + value, 'info');
          this.scrollToSection('pins-table-section');
        },

        clearEntityFilter() {
          this.entityFilter = { type: null, value: null };
          this.currentPage = 1;
        },

        toggleSort(col) {
          if (col === 'saves') this.sortBy = this.sortBy === 'saves_desc' ? 'saves_asc' : 'saves_desc';
          else if (col === 'velocity') this.sortBy = this.sortBy === 'velocity_desc' ? 'saves_desc' : 'velocity_desc';
          else if (col === 'pin_age') this.sortBy = this.sortBy === 'pin_age_asc' ? 'pin_age_desc' : 'pin_age_asc';
          else if (col === 'folder_age') this.sortBy = this.sortBy === 'folder_age_desc' ? 'folder_age_asc' : 'folder_age_desc';
          this.currentPage = 1;
        },

        filteredPinsList() {
          const allCount = (this.crossoverData?.all_pins?.length || 0);
          const superCount = (this.crossoverData?.super_pins?.length || 0);
          const matrixKey = this.activeMatrixFilter ? (this.activeMatrixFilter.type + ':' + this.activeMatrixFilter.label) : '';
          const currentKey = this.scopeFilter + '|' + this.sortBy + '|' + this.selectedTimeWindow + '|' + this.searchQuery + '|' + matrixKey + '|' + (this.entityFilter.type || '') + ':' + (this.entityFilter.value || '') + '|' + (this.onlyBreakoutBabyDomains ? '1' : '0') + '|' + (this.onlyVacuumPins ? '1' : '0') + '|' + (this.onlyFreshRockets ? '1' : '0') + '|' + (this.onlySurging24h ? '1' : '0') + '|' + allCount + ':' + superCount;
          if (this._pinsCacheKey === currentKey && this._cachedFilteredPins) return this._cachedFilteredPins;

          const source = (this.crossoverData?.all_pins && this.crossoverData.all_pins.length > 0)
            ? this.crossoverData.all_pins
            : (this.crossoverData?.super_pins || []);
          let list = source;
          if (this.scopeFilter === 'super_only') list = source.filter((p) => p.is_super_pin || (p.overlap_count || 0) >= 2);
          else if (this.scopeFilter === 'active_only') list = source.filter((p) => p.has_active_rank);
          else if (this.scopeFilter === 'vault_only') list = source.filter((p) => !p.has_active_rank && p.has_vault_rank);
          else if (this.scopeFilter === 'tracked_only') list = source.filter((p) => !p.has_active_rank && !p.has_vault_rank && Boolean(p.is_tracked_pin));
          else if (this.scopeFilter === 'newborn_only') list = source.filter((p) => Boolean(p.is_newborn_tracked));
          else if (this.scopeFilter === 'related_only') list = source.filter((p) => Array.isArray(p.tracked_sources) && p.tracked_sources.includes('related'));
          else if (this.scopeFilter !== 'all') {
            const kw = this.scopeFilter.toLowerCase().trim();
            list = source.filter((p) => (p.rankings || []).some((r) => (r.keyword || '').toLowerCase().trim() === kw) || (p.newborn_seed_query || '').toLowerCase().trim() === kw);
          }

          if (this.entityFilter.type === 'domain') {
            const d = (this.entityFilter.value || '').toLowerCase().trim();
            list = list.filter((p) => (p.domain || '').toLowerCase().includes(d));
          } else if (this.entityFilter.type === 'creator') {
            const c = (this.entityFilter.value || '').toLowerCase().trim();
            list = list.filter((p) => (p.creator_username || 'anonymous').toLowerCase() === c);
          }

          if (this.activeMatrixFilter && this.activeMatrixFilter.item) {
            list = list.filter((p) => this.pinMatchesMatrixItem(p, this.activeMatrixFilter.item, this.activeMatrixFilter.type));
          }

          if (this.searchQuery.trim()) {
            const q = this.searchQuery.toLowerCase().trim();
            list = list.filter((p) =>
              String(p.pin_id || '').toLowerCase().includes(q) ||
              (p.title || '').toLowerCase().includes(q) ||
              (p.domain || '').toLowerCase().includes(q) ||
              (p.creator_username || '').toLowerCase().includes(q) ||
              (p.visual_annotations || []).some((va) => String(typeof va === 'object' && va !== null ? (va.name || va.tag || '') : (va || '')).toLowerCase().includes(q))
            );
          }

          if (this.onlyBreakoutBabyDomains) {
            list = list.filter((p) => typeof p.is_breakout_baby_domain === 'boolean' ? p.is_breakout_baby_domain : (Number(p.domain_age_days || 0) > 0 && Number(p.domain_age_days) <= 730 && p.gains_7d != null && Number(p.gains_7d) >= 15));
          }
          if (this.onlyVacuumPins) {
            list = list.filter((p) => typeof p.is_vacuum_pin === 'boolean' ? p.is_vacuum_pin : Boolean(p.image_url && this.isLinklessVacuumDomain(p.domain) && Number(p.save_count || 0) >= 100));
          }
          if (this.onlyFreshRockets) {
            list = list.filter((p) => p.pin_age_days != null && Number(p.pin_age_days) <= 14 && (Number(p.effective_velocity ?? p.daily_save_velocity ?? 0) > 0 || Number(p.delta_repins_24h || 0) > 0));
          }
          if (this.onlySurging24h) {
            list = list.filter((p) => Number(p.effective_velocity ?? p.daily_save_velocity ?? 0) > 0 || Number(p.delta_repins_24h || 0) > 0);
          }

          const cmpDescNullable = (aVal, bVal) => {
            const aNull = aVal === null || aVal === undefined;
            const bNull = bVal === null || bVal === undefined;
            if (aNull && bNull) return 0;
            if (aNull) return 1;
            if (bNull) return -1;
            return bVal - aVal;
          };
          if (this.sortBy === 'velocity_desc') list = list.slice().sort((a, b) => cmpDescNullable(this.getPinWindowGain(a), this.getPinWindowGain(b)) || (b.save_count || 0) - (a.save_count || 0));
          else if (this.sortBy === 'repins_24h_desc') list = list.slice().sort((a, b) => cmpDescNullable(this.getPinWindowRepins(a), this.getPinWindowRepins(b)));
          else if (this.sortBy === 'saves_desc') list = list.slice().sort((a, b) => (b.save_count || 0) - (a.save_count || 0));
          else if (this.sortBy === 'saves_asc') list = list.slice().sort((a, b) => (a.save_count || 0) - (b.save_count || 0));
          else if (this.sortBy === 'pin_age_asc') list = list.slice().sort((a, b) => (a.pin_age_days != null ? Number(a.pin_age_days) : Infinity) - (b.pin_age_days != null ? Number(b.pin_age_days) : Infinity));
          else if (this.sortBy === 'pin_age_desc') list = list.slice().sort((a, b) => (b.pin_age_days != null ? Number(b.pin_age_days) : -Infinity) - (a.pin_age_days != null ? Number(a.pin_age_days) : -Infinity));
          else if (this.sortBy === 'folder_age_desc') list = list.slice().sort((a, b) => (b.folder_age_days ?? -1) - (a.folder_age_days ?? -1));
          else if (this.sortBy === 'rank_asc') list = list.slice().sort((a, b) => (a.min_rank || 999) - (b.min_rank || 999));
          else if (this.sortBy === 'overlap_desc') list = list.slice().sort((a, b) => (b.overlap_count || 0) - (a.overlap_count || 0));
          else if (this.sortBy === 'title_asc') list = list.slice().sort((a, b) => (a.title || '').localeCompare(b.title || ''));

          this._pinsCacheKey = currentKey;
          this._cachedFilteredPins = list;
          return list;
        },

        totalPages() {
          const total = this.filteredPinsList().length;
          const ps = Math.max(1, parseInt(this.pageSize, 10) || 10);
          return Math.max(1, Math.ceil(total / ps));
        },

        paginatedPins() {
          const list = this.filteredPinsList();
          const ps = Math.max(1, parseInt(this.pageSize, 10) || 10);
          const maxPage = Math.max(1, Math.ceil(list.length / ps));
          let page = parseInt(this.currentPage, 10);
          if (!page || isNaN(page) || page < 1) page = 1;
          if (page > maxPage) page = maxPage;
          return list.slice((page - 1) * ps, page * ps);
        }`;
}
