/**
 * src/ui/watchlist/watchlist-client-actions.mjs
 *
 * Mutation, fleet sync, campaign assignment, and catalog helper methods
 * composed into `src/ui/watchlist/watchlist-client-app.mjs`.
 */

export function getWatchlistClientActionsJs() {
  return `
    async submitAddCreator() {
      const raw = String(this.newCreatorInput || '').trim();
      if (!raw || this.isSubmittingCreator) return;
      this.isSubmittingCreator = true;
      try {
        const mode = this.newCreatorMode === 'full_sweep' ? 'full_sweep' : 'metrics_only';
        const res = await this._reqFetch('/api/watchlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            entity_type: 'creator',
            entity_key: raw,
            sweep_mode: mode,
            notes: String(this.newCreatorNotes || '').trim()
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.error || 'Failed to add creator to watchlist');
        }
        const cleanKey = data.item?.entity_key || raw.replace(/^@+/, '').trim();
        await this._reqFetch('/api/creators', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            username: cleanKey,
            tracking_mode: mode === 'full_sweep' ? 'full' : 'pulse_only'
          })
        }).catch(() => {});

        this.newCreatorInput = '';
        this.newCreatorNotes = '';
        this.showAddCreatorModal = false;
        this.activeTab = 'creator';
        await this.loadWatchlist();
        this.showToast(
          data.fleet_dispatched
            ? ('Added @' + cleanKey + ' to Watchlist and dispatched full sweep')
            : ('Added @' + cleanKey + ' to Watchlist'),
          'success'
        );
      } catch (err) {
        this.showToast(err.message || 'Could not add creator', 'error');
      } finally {
        this.isSubmittingCreator = false;
      }
    },

    async submitAddDomain() {
      const raw = String(this.newDomainInput || '').trim();
      if (!raw || this.isSubmittingDomain) return;
      this.isSubmittingDomain = true;
      try {
        const res = await this._reqFetch('/api/watchlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            entity_type: 'domain',
            entity_key: raw,
            notes: String(this.newDomainNotes || '').trim()
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.error || 'Failed to add domain to watchlist');
        }
        const cleanKey = data.item?.entity_key || raw;
        this.newDomainInput = '';
        this.newDomainNotes = '';
        this.showAddDomainModal = false;
        this.activeTab = 'domain';
        await this.loadWatchlist();
        this.showToast('Added ' + cleanKey + ' to Watchlist', 'success');
      } catch (err) {
        this.showToast(err.message || 'Could not add domain', 'error');
      } finally {
        this.isSubmittingDomain = false;
      }
    },

    async importTopFromRadar(entityType) {
      if (this.isImportingFromRadar) return;
      const isCreator = entityType === 'creator';
      this.isImportingFromRadar = true;
      let imported = 0;
      let skipped = 0;
      let failed = 0;
      try {
        const endpoint = isCreator
          ? '/api/creators?limit=10&workspace_scope=1'
          : '/api/domains?limit=10&sort=velocity&workspace_scope=1';
        const res = await this._reqFetch(endpoint, { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        const rows = isCreator
          ? (Array.isArray(data.creators) ? data.creators : (Array.isArray(data.competitors) ? data.competitors : []))
          : (Array.isArray(data.domains) ? data.domains : (Array.isArray(data.data) ? data.data : []));
        const top = rows.slice(0, 10);
        if (top.length === 0) {
          this.showToast('No ' + (isCreator ? 'creators' : 'domains') + ' found in Radar to import', 'info');
          return;
        }
        const existingKeys = new Set(
          (this.items || [])
            .filter((it) => it && it.entity_type === (isCreator ? 'creator' : 'domain'))
            .map((it) => String(it.entity_key || '').trim().toLowerCase())
            .filter(Boolean)
        );
        for (let i = 0; i < top.length; i++) {
          const row = top[i];
          const key = isCreator
            ? String(row?.username || '').replace(/^@+/, '').trim()
            : String(row?.domain || row?.clean_domain || '').trim();
          if (!key) continue;
          const normKey = key.toLowerCase();
          if (existingKeys.has(normKey)) {
            skipped++;
            continue;
          }
          const payload = isCreator
            ? { entity_type: 'creator', entity_key: key, sweep_mode: 'metrics_only', notes: String(row?.display_name || '').trim() }
            : { entity_type: 'domain', entity_key: key };
          try {
            const addRes = await this._reqFetch('/api/watchlist', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: JSON.stringify(payload)
            });
            if (addRes.ok) {
              imported++;
              existingKeys.add(normKey);
            } else {
              failed++;
            }
          } catch (_) {
            failed++;
          }
        }
        const label = isCreator ? 'creator(s)' : 'domain(s)';
        if (imported > 0) {
          this.showToast('Imported ' + imported + ' ' + label + ' from Radar', 'success');
        } else if (failed > 0) {
          this.showToast('Import failed for ' + failed + ' ' + label, 'error');
        } else if (skipped > 0) {
          this.showToast('All ' + skipped + ' top ' + label + ' are already in Watchlist', 'info');
        }
      } catch (err) {
        this.showToast(err.message || 'Import from Radar failed', 'error');
      } finally {
        if (imported > 0) await this.loadWatchlist();
        this.isImportingFromRadar = false;
      }
    },

    async toggleCreatorMode(item) {
      if (!item || !item.id || this.togglingModeIds[item.id]) return;
      const nextMode = this.isFullSweep(item) ? 'metrics_only' : 'full_sweep';
      this.togglingModeIds[item.id] = true;
      try {
        const res = await this._reqFetch('/api/watchlist/' + encodeURIComponent(item.id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ sweep_mode: nextMode })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.error || 'Failed to update sweep mode');
        }
        item.sweep_mode = nextMode;
        item.creator_tracking_mode = nextMode;
        if (data.item && 'next_sweep_at' in data.item) item.next_sweep_at = data.item.next_sweep_at;
        this.showToast(
          '@' + item.entity_key + ' set to ' + (nextMode === 'full_sweep' ? 'Full Sweep' : 'Metrics Only') +
          (data.fleet_dispatched ? ' (sweep dispatched)' : ''),
          'success'
        );
      } catch (err) {
        this.showToast(err.message || 'Failed to switch mode', 'error');
      } finally {
        this.togglingModeIds[item.id] = false;
      }
    },

    async togglePauseCreator(item) {
      if (!item || !item.id || this.togglingPauseIds[item.id]) return;
      const nextPaused = !Boolean(item.is_paused);
      this.togglingPauseIds[item.id] = true;
      try {
        const res = await this._reqFetch('/api/watchlist/' + encodeURIComponent(item.id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ is_paused: nextPaused })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.error || 'Failed to update pause state');
        }
        item.is_paused = nextPaused;
        if (data.item && 'next_sweep_at' in data.item) item.next_sweep_at = data.item.next_sweep_at;
        this.showToast((nextPaused ? 'Paused @' : 'Resumed @') + item.entity_key, 'success');
      } catch (err) {
        this.showToast(err.message || 'Could not update pause state', 'error');
      } finally {
        this.togglingPauseIds[item.id] = false;
      }
    },

    async syncCreatorFullCatalog(item) {
      const username = String(item?.entity_key || '').trim();
      if (!username || this.syncingCreatorKeys[username]) return;
      this.syncingCreatorKeys[username] = true;
      const isFull = this.isFullSweep(item);
      try {
        const endpoint = isFull ? '/api/creators/deep-harvest' : '/api/creators/quick-pulse';
        const res = await this._reqFetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(isFull ? { username } : { username, pulse_only: true })
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 503 && (data.error === 'GITHUB_TOKEN_MISSING' || data.code === 'GITHUB_TOKEN_MISSING')) {
          this.showToast('Sync fleet dispatch is not configured on this server.', 'error');
          return;
        }
        if (res.status === 202 || data.queued || data.accepted || data.dispatched) {
          this.showToast(
            (isFull ? 'Full sweep dispatched for @' : 'Metrics pulse dispatched for @') + username + '. Results will appear once the background run finishes.',
            'success'
          );
          return;
        }
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Creator sync failed');
        }
        if (!isFull) {
          this.showToast('Updated profile metrics for @' + username, 'success');
        } else {
          const ingested = Number(data.total_pins_ingested || data.new_pins_discovered || 0);
          const boards = Number(data.boards_crawled || data.boards_synced || 0);
          this.showToast('Synced @' + username + ': ' + ingested + ' pins across ' + boards + ' boards', 'success');
        }
        await this.loadWatchlist();
      } catch (err) {
        this.showToast(err.message || 'Creator sync failed', 'error');
      } finally {
        this.syncingCreatorKeys[username] = false;
      }
    },

    async removeWatchlistItem(item) {
      if (!item || !item.id || this.removingIds[item.id]) return;
      const label = item.entity_type === 'creator'
        ? ('@' + item.entity_key)
        : (item.entity_type === 'pin' ? ('Pin #' + item.entity_key) : item.entity_key);
      const confirmed = await this.confirmAction({
        title: 'Remove from Watchlist',
        message: 'Remove ' + label + ' from this workspace watchlist?',
        confirmLabel: 'Remove',
        cancelLabel: 'Cancel',
        destructive: true
      });
      if (!confirmed) return;
      this.removingIds[item.id] = true;
      try {
        const res = await this._reqFetch('/api/watchlist/' + encodeURIComponent(item.id), {
          method: 'DELETE',
          headers: { Accept: 'application/json' }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.error || 'Failed to remove item');
        }
        await this.loadWatchlist();
        this.showToast('Removed ' + label + ' from Watchlist', 'success');
      } catch (err) {
        this.showToast(err.message || 'Could not remove item', 'error');
      } finally {
        this.removingIds[item.id] = false;
      }
    },

    formatCatalogAge(ageDays) {
      if (ageDays === null || ageDays === undefined || ageDays === '') return '—';
      const n = Number(ageDays);
      if (!Number.isFinite(n)) return '—';
      if (typeof window !== 'undefined' && window.PAEFormatters && typeof window.PAEFormatters.formatUniversalAge === 'function') {
        return window.PAEFormatters.formatUniversalAge(n);
      }
      const clamped = Math.max(0, n);
      return clamped >= 365 ? ((clamped / 365.25).toFixed(1) + 'y') : (Math.round(clamped) + 'd');
    },

    catalogPinVelocity(pin) {
      if (!pin) return 0;
      const d24 = Number(pin.delta_saves_24h);
      if (Number.isFinite(d24) && d24 !== 0) return Math.round(d24);
      const v = Number(pin.velocity ?? pin.daily_save_velocity);
      return Number.isFinite(v) ? Math.round(v) : 0;
    },

    get filteredCatalogPins() {
      const minSaves = Math.max(0, Number(this.pinFilterMinSaves) || 0);
      const minRepins = Math.max(0, Number(this.pinFilterMinRepins) || 0);
      const maxAge = Math.max(0, Number(this.pinFilterMaxAgeDays) || 0);
      const q = String(this.pinFilterSearch || '').trim().toLowerCase();
      const parseAge = (val) => {
        if (val === null || val === undefined || val === '') return null;
        const n = Number(val);
        return Number.isFinite(n) ? n : null;
      };
      const out = this.catalogPins.filter((p) => {
        const saves = Number(p.saves ?? p.save_count ?? 0);
        const repins = Number(p.repins ?? p.repin_count ?? 0);
        const ageDays = parseAge(p.age_days);
        if (minSaves > 0 && saves < minSaves) return false;
        if (minRepins > 0 && repins < minRepins) return false;
        if (maxAge > 0 && (ageDays === null || ageDays > maxAge)) return false;
        if (q) {
          const hay = (String(p.title || '') + ' ' + String(p.board_name || '') + ' ' + String(p.link_domain || '') + ' ' + String(p.pin_id || '')).toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      const sortBy = this.pinSortBy;
      return out.slice().sort((a, b) => {
        if (sortBy === 'repins_desc') return Number(b.repins ?? b.repin_count ?? 0) - Number(a.repins ?? a.repin_count ?? 0);
        if (sortBy === 'newest') {
          const ageA = parseAge(a.age_days);
          const ageB = parseAge(b.age_days);
          if (ageA === null && ageB === null) return 0;
          if (ageA === null) return 1;
          if (ageB === null) return -1;
          return ageA - ageB;
        }
        if (sortBy === 'velocity_desc') return this.catalogPinVelocity(b) - this.catalogPinVelocity(a);
        return Number(b.saves ?? b.save_count ?? 0) - Number(a.saves ?? a.save_count ?? 0);
      });
    }`;
}
