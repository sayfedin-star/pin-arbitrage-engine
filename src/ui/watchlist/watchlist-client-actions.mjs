/**
 * src/ui/watchlist/watchlist-client-actions.mjs
 *
 * Single-item CRUD, `#Tags / Notes` editor, inline `< 1s` `M` / async `F` sync,
 * Radar import, and Watchlist Pins related-extraction methods (`< 460 LOC`).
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
          throw new Error(data.message || data.error || 'Failed to add creator to watchlist');
        }
        const cleanKey = data.item?.entity_key || raw.replace(/^@+/, '').trim();
        this.newCreatorInput = '';
        this.newCreatorNotes = '';
        this.showAddCreatorModal = false;
        this.activeTab = 'creator';
        await this.loadWatchlist();
        this.showToast(
          data.fleet_dispatched
            ? ('Added @' + cleanKey + ' to Watchlist and dispatched full sweep')
            : (data.pulse_hydrated
              ? ('Verified & added @' + cleanKey + ' with live metrics')
              : ('Added @' + cleanKey + ' to Watchlist')),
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
          throw new Error(data.message || data.error || 'Failed to add domain to watchlist');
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

    openEditNotesModal(item) {
      if (!item || !item.id) return;
      this.editNotesTarget = item;
      this.editNotesDraft = this.decodeTitle(item.notes || '');
      this.showEditNotesModal = true;
    },

    closeEditNotesModal() {
      this.showEditNotesModal = false;
      this.editNotesTarget = null;
      this.editNotesDraft = '';
    },

    async submitEditNotes() {
      const target = this.editNotesTarget;
      if (!target || !target.id || this.isSavingNotes) return;
      this.isSavingNotes = true;
      try {
        const res = await this._reqFetch('/api/watchlist/' + encodeURIComponent(target.id), {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ notes: String(this.editNotesDraft || '').trim() })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Failed to save notes');
        }
        target.notes = data.item?.notes ?? String(this.editNotesDraft || '').trim();
        if (Array.isArray(data.item?.tags)) target.tags = data.item.tags;
        this.closeEditNotesModal();
        this.showToast('Saved notes and #tags', 'success');
      } catch (err) {
        this.showToast(err.message || 'Could not save notes', 'error');
      } finally {
        this.isSavingNotes = false;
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
        if (imported > 0) this.showToast('Imported ' + imported + ' ' + label + ' from Radar', 'success');
        else if (failed > 0) this.showToast('Import failed for ' + failed + ' ' + label, 'error');
        else if (skipped > 0) this.showToast('All ' + skipped + ' top ' + label + ' are already in Watchlist', 'info');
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
        if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to update sweep mode');
        item.sweep_mode = nextMode;
        item.creator_tracking_mode = nextMode;
        if (data.item && 'next_sweep_at' in data.item) item.next_sweep_at = data.item.next_sweep_at;
        this.showToast(
          '@' + item.entity_key + ' set to ' + (nextMode === 'full_sweep' ? 'Full Sweep (F)' : 'Metrics Only (M)') +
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
        if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to update pause state');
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
        const endpoint = item?.id
          ? ('/api/watchlist/' + encodeURIComponent(item.id) + '/sync')
          : '/api/creators/dispatch-crawl';
        const res = await this._reqFetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            username,
            crawl_mode: isFull ? 'full_sweep' : 'metrics_only',
            manual_sync: true
          })
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 429) {
          this.showToast(data.message || 'Pinterest rate limit active. Please retry shortly.', 'warning');
          return;
        }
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
        if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to remove item');
        await this.loadWatchlist();
        this.showToast('Removed ' + label + ' from Watchlist', 'success');
      } catch (err) {
        this.showToast(err.message || 'Could not remove item', 'error');
      } finally {
        this.removingIds[item.id] = false;
      }
    },

    async loadWatchlistPinSettings(forceRefresh = false) {
      try {
        let data = (!forceRefresh && typeof window !== 'undefined' && window.PAE && typeof window.PAE.getBootstrapSlice === 'function')
          ? window.PAE.getBootstrapSlice('workspace_settings')
          : null;
        if (!data || data.success === false) {
          const res = await this._reqFetch('/api/workspaces/settings', { headers: { Accept: 'application/json' } });
          data = await res.json().catch(() => ({}));
          if (!res.ok || !data || data.success === false) return;
        }
        const s = (data.settings && typeof data.settings === 'object') ? data.settings : data;
        const enabled = typeof data.watchlist_pins_auto_related_enabled === 'boolean'
          ? data.watchlist_pins_auto_related_enabled
          : Boolean(s.watchlist_pins_auto_related_enabled);
        const rawLimit = Number(data.watchlist_pins_related_limit ?? s.watchlist_pins_related_limit ?? 30);
        this.watchlistPinsAutoRelatedEnabled = enabled;
        this.watchlistPinsRelatedLimit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(10, Math.round(rawLimit))) : 30;
      } catch (_) {}
    },

    async toggleWatchlistPinsAutoRelated() {
      if (this.isSavingPinsAutoRelated) return;
      const nextVal = !Boolean(this.watchlistPinsAutoRelatedEnabled);
      this.isSavingPinsAutoRelated = true;
      try {
        const res = await this._reqFetch('/api/workspaces/settings', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ watchlist_pins_auto_related_enabled: nextVal })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) throw new Error(data.message || data.error || 'Failed to update auto-extract setting');
        const saved = typeof data.watchlist_pins_auto_related_enabled === 'boolean' ? data.watchlist_pins_auto_related_enabled : nextVal;
        this.watchlistPinsAutoRelatedEnabled = saved;
        this.showToast(
          saved ? ('Daily Auto-Extract enabled (up to ' + this.watchlistPinsRelatedLimit + ' watched pins/day)') : 'Daily Auto-Extract disabled for Watchlist Pins',
          'success'
        );
      } catch (err) {
        this.showToast(err.message || 'Could not update Daily Auto-Extract setting', 'error');
      } finally {
        this.isSavingPinsAutoRelated = false;
      }
    },

    async extractWatchlistPinRelated(item) {
      const pinId = String(item?.entity_key || '').trim();
      if (!pinId || this.extractingPinKeys[pinId]) return;
      this.extractingPinKeys[pinId] = true;
      try {
        const res = await this._reqFetch('/api/watchlist/pins/extract-related', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ pin_id: pinId })
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 503 && (data.error === 'GITHUB_TOKEN_MISSING' || data.code === 'GITHUB_TOKEN_MISSING')) {
          this.showToast('Related Pins fleet dispatch is not configured on this server.', 'error');
          return;
        }
        if (res.status === 202 || data.dispatched) {
          this.showToast('Related Pins extraction dispatched for Pin #' + pinId + '.', 'success');
          return;
        }
        if (!res.ok || data.success === false) throw new Error(data.message || data.error || 'Failed to extract related pins');
        this.showToast('Extracted ' + Number(data.total_discovered || 0) + ' related pin(s) for Pin #' + pinId + '.', 'success');
        await this.loadWatchlist();
      } catch (err) {
        this.showToast(err.message || 'Could not extract related pins', 'error');
      } finally {
        this.extractingPinKeys[pinId] = false;
      }
    },

    async extractAllWatchlistPinsRelated() {
      if (this.isBulkExtractingPins) return;
      this.isBulkExtractingPins = true;
      try {
        const res = await this._reqFetch('/api/watchlist/pins/extract-related', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ limit: this.watchlistPinsRelatedLimit })
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 503 && (data.error === 'GITHUB_TOKEN_MISSING' || data.code === 'GITHUB_TOKEN_MISSING')) {
          this.showToast('Related Pins fleet dispatch is not configured on this server.', 'error');
          return;
        }
        if (!res.ok || data.success === false) throw new Error(data.message || data.error || 'Bulk related extraction failed');
        const count = Number(data.seed_count || 0);
        if (count === 0) { this.showToast('No active watchlisted pins to extract.', 'info'); return; }
        if (res.status === 202 || data.dispatched) { this.showToast('Dispatched Related Pins extraction for ' + count + ' watchlisted pin(s).', 'success'); return; }
        this.showToast('Extracted ' + Number(data.total_discovered || 0) + ' related pin(s) across ' + count + ' watchlisted pin(s).', 'success');
        await this.loadWatchlist();
      } catch (err) {
        this.showToast(err.message || 'Bulk related extraction failed', 'error');
      } finally {
        this.isBulkExtractingPins = false;
      }
    }`;
}
