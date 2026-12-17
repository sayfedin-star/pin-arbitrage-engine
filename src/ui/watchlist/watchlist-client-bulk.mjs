/**
 * src/ui/watchlist/watchlist-client-bulk.mjs
 *
 * Row selection, contextual Bulk Action Bar mutations (Sync Selected, Set Mode M/F,
 * Pause/Resume, Add #Tag, Remove Selected), and formula-safe CSV export across
 * Creators, Domains, and Pins (`< 460 LOC`, composed into `watchlist-client-app.mjs`).
 */

export function getWatchlistClientBulkJs() {
  return `
    getSelectedIdsForTab(tab) {
      if (tab === 'domain') return this.selectedDomainIds;
      if (tab === 'pin') return this.selectedPinIds;
      return this.selectedCreatorIds;
    },

    _setSelectedIdsForTab(tab, nextIds) {
      const clean = Array.isArray(nextIds) ? nextIds : [];
      if (tab === 'domain') this.selectedDomainIds = clean;
      else if (tab === 'pin') this.selectedPinIds = clean;
      else this.selectedCreatorIds = clean;
    },

    get totalCreatorPages() {
      const sz = Math.max(1, Number(this.creatorPageSize) || 10);
      return Math.max(1, Math.ceil(this.filteredCreators.length / sz));
    },

    get paginatedCreators() {
      const sz = Math.max(1, Number(this.creatorPageSize) || 10);
      const page = Math.min(Math.max(1, Number(this.creatorPage) || 1), this.totalCreatorPages);
      return this.filteredCreators.slice((page - 1) * sz, page * sz);
    },

    get totalDomainPages() {
      const sz = Math.max(1, Number(this.domainPageSize) || 10);
      return Math.max(1, Math.ceil(this.filteredDomains.length / sz));
    },

    get paginatedDomains() {
      const sz = Math.max(1, Number(this.domainPageSize) || 10);
      const page = Math.min(Math.max(1, Number(this.domainPage) || 1), this.totalDomainPages);
      return this.filteredDomains.slice((page - 1) * sz, page * sz);
    },

    get totalPinPages() {
      const sz = Math.max(1, Number(this.pinPageSize) || 10);
      return Math.max(1, Math.ceil(this.filteredPins.length / sz));
    },

    get paginatedPins() {
      const sz = Math.max(1, Number(this.pinPageSize) || 10);
      const page = Math.min(Math.max(1, Number(this.pinPage) || 1), this.totalPinPages);
      return this.filteredPins.slice((page - 1) * sz, page * sz);
    },

    watchlistCreatorMeta(item) {
      const handle = String(item?.entity_key || '').replace(/^@+/, '').trim();
      const hasStudio = Boolean(item && item.competitor_id && item.creator_profile_status !== 'personal');
      const opts = {
        tracked: hasStudio,
        has_creator_studio: hasStudio,
        profile_status: item?.creator_profile_status || null
      };
      if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.creatorLinkMeta === 'function') {
        return window.PAE.nav.creatorLinkMeta(handle, opts);
      }
      const href = hasStudio ? ('/creators/@' + encodeURIComponent(handle)) : ('https://www.pinterest.com/' + encodeURIComponent(handle) + '/');
      return { href, isExternal: !hasStudio, target: hasStudio ? null : '_blank', rel: hasStudio ? null : 'noopener noreferrer' };
    },

    watchlistCreatorExternalHref(username) {
      if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.creatorHref === 'function') {
        return window.PAE.nav.creatorHref(username, { external: true });
      }
      return this.externalPinterestProfileUrl(username);
    },

    watchlistDomainHref(domain) {
      const dom = String(domain || '').trim();
      if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.domainHref === 'function') {
        return window.PAE.nav.domainHref(dom);
      }
      return dom ? ('/domains/' + encodeURIComponent(dom)) : '#';
    },

    watchlistPinHref(item, queryObj = null) {
      const hasDossier = Boolean(item && (item.pin_has_dossier ?? item.has_dossier));
      const pinId = String(item?.entity_key || item?.pin_id || '').trim();
      if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.pinHref === 'function') {
        return window.PAE.nav.pinHref(pinId, {
          hasDossier,
          ...(queryObj ? { query: queryObj } : {})
        });
      }
      if (!pinId) return '#';
      if (!hasDossier) return 'https://www.pinterest.com/pin/' + encodeURIComponent(pinId) + '/';
      return '/pin/' + encodeURIComponent(pinId) + (queryObj && queryObj.tab ? ('?tab=' + encodeURIComponent(queryObj.tab)) : '');
    },

    watchlistPinIsExternal(item) {
      return !Boolean(item && (item.pin_has_dossier ?? item.has_dossier));
    },

    _getFilteredRowsForTab(tab) {
      if (tab === 'domain') return this.filteredDomains;
      if (tab === 'pin') return this.filteredPins;
      return this.filteredCreators;
    },

    _getVisibleRowsForTab(tab) {
      if (tab === 'domain') return this.paginatedDomains;
      if (tab === 'pin') return this.paginatedPins;
      return this.paginatedCreators;
    },

    isRowSelected(tab, id) {
      const target = String(id);
      return this.getSelectedIdsForTab(tab).some((x) => String(x) === target);
    },

    toggleRowSelection(tab, id) {
      const cur = this.getSelectedIdsForTab(tab);
      const next = this.paeToggleSelectId(cur, Number(id));
      this._setSelectedIdsForTab(tab, next);
    },

    isAllVisibleSelected(tab) {
      const visibleIds = this._getVisibleRowsForTab(tab).map((r) => Number(r.id));
      return this.paeIsAllVisibleSelected(this.getSelectedIdsForTab(tab), visibleIds);
    },

    toggleSelectAllVisible(tab) {
      const visibleIds = this._getVisibleRowsForTab(tab).map((r) => Number(r.id));
      const next = this.paeToggleSelectAllVisible(this.getSelectedIdsForTab(tab), visibleIds);
      this._setSelectedIdsForTab(tab, next);
    },

    clearTabSelection(tab) {
      this._setSelectedIdsForTab(tab, []);
    },

    pruneStaleSelections() {
      const liveIds = new Set((this.items || []).map((it) => String(it.id)));
      this.selectedCreatorIds = this.selectedCreatorIds.filter((id) => liveIds.has(String(id)));
      this.selectedDomainIds = this.selectedDomainIds.filter((id) => liveIds.has(String(id)));
      this.selectedPinIds = this.selectedPinIds.filter((id) => liveIds.has(String(id)));
    },

    async bulkSyncSelectedCreators() {
      const ids = this.selectedCreatorIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
      if (ids.length === 0 || this.isBulkBusy) return;
      this.isBulkBusy = true;
      try {
        const res = await this._reqFetch('/api/watchlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ bulk_action: 'sync', ids })
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 429) {
          this.showToast(data.message || 'Pinterest rate limit active. Please retry shortly.', 'warning');
          return;
        }
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Bulk sync failed');
        }
        const synced = Number(data.synced_count || 0);
        const dispatched = Number(data.dispatched_count || 0);
        const parts = [];
        if (synced > 0) parts.push(synced + ' pulsed');
        if (dispatched > 0) parts.push(dispatched + ' full sweeps dispatched');
        this.showToast(parts.length ? ('Bulk sync: ' + parts.join(', ')) : 'Bulk sync completed', 'success');
        await this.loadWatchlist();
      } catch (err) {
        this.showToast(err.message || 'Bulk sync failed', 'error');
      } finally {
        this.isBulkBusy = false;
      }
    },

    async bulkSetCreatorMode(mode) {
      const ids = this.selectedCreatorIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
      if (ids.length === 0 || this.isBulkBusy) return;
      const cleanMode = mode === 'full_sweep' ? 'full_sweep' : 'metrics_only';
      this.isBulkBusy = true;
      try {
        const res = await this._reqFetch('/api/watchlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ bulk_action: 'set_mode', ids, sweep_mode: cleanMode })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Bulk mode update failed');
        }
        const count = Number(data.updated_count || ids.length);
        this.showToast('Updated ' + count + ' creator(s) to ' + (cleanMode === 'full_sweep' ? 'Full Sweep (F)' : 'Metrics Only (M)'), 'success');
        await this.loadWatchlist();
      } catch (err) {
        this.showToast(err.message || 'Bulk mode update failed', 'error');
      } finally {
        this.isBulkBusy = false;
      }
    },

    async bulkTogglePauseCreators() {
      const ids = this.selectedCreatorIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
      if (ids.length === 0 || this.isBulkBusy) return;
      const nextPaused = !this.allSelectedCreatorsPaused;
      this.isBulkBusy = true;
      try {
        const res = await this._reqFetch('/api/watchlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ bulk_action: nextPaused ? 'pause' : 'resume', ids, is_paused: nextPaused })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Bulk pause update failed');
        }
        const count = Number(data.updated_count || ids.length);
        this.showToast((nextPaused ? 'Paused ' : 'Resumed ') + count + ' creator(s)', 'success');
        await this.loadWatchlist();
      } catch (err) {
        this.showToast(err.message || 'Bulk pause update failed', 'error');
      } finally {
        this.isBulkBusy = false;
      }
    },

    openBulkTagModal() {
      if (this.selectedCreatorIds.length === 0) return;
      this.bulkTagInput = '';
      this.showBulkTagModal = true;
    },

    async submitBulkAddTag() {
      const ids = this.selectedCreatorIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
      const rawTag = String(this.bulkTagInput || '').trim();
      if (ids.length === 0 || !rawTag || this.isBulkBusy) return;
      this.isBulkBusy = true;
      try {
        const res = await this._reqFetch('/api/watchlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ bulk_action: 'add_tag', ids, tag: rawTag })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Could not apply #tag');
        }
        const count = Number(data.updated_count || ids.length);
        const label = rawTag.replace(/^#+/, '').trim().toLowerCase();
        this.showBulkTagModal = false;
        this.bulkTagInput = '';
        this.showToast('Added #' + label + ' to ' + count + ' creator(s)', 'success');
        await this.loadWatchlist();
      } catch (err) {
        this.showToast(err.message || 'Could not apply #tag', 'error');
      } finally {
        this.isBulkBusy = false;
      }
    },

    async bulkRemoveSelected(tab) {
      const ids = this.getSelectedIdsForTab(tab).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      if (ids.length === 0 || this.isBulkBusy) return;
      const noun = tab === 'domain' ? 'domain(s)' : (tab === 'pin' ? 'pin(s)' : 'creator(s)');
      const confirmed = await this.confirmAction({
        title: 'Remove Selected from Watchlist',
        message: 'Remove ' + ids.length + ' selected ' + noun + ' from this workspace watchlist?',
        confirmLabel: 'Remove Selected',
        cancelLabel: 'Cancel',
        destructive: true
      });
      if (!confirmed) return;
      this.isBulkBusy = true;
      try {
        const res = await this._reqFetch('/api/watchlist', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ ids })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) {
          throw new Error(data.message || data.error || 'Bulk remove failed');
        }
        const removedCount = Number(data.removed_count || ids.length);
        this.clearTabSelection(tab);
        await this.loadWatchlist();
        this.showToast('Removed ' + removedCount + ' ' + noun + ' from Watchlist', 'success');
      } catch (err) {
        this.showToast(err.message || 'Bulk remove failed', 'error');
      } finally {
        this.isBulkBusy = false;
      }
    },

    exportSelectedWatchlistCsv(tab) {
      const selSet = new Set(this.getSelectedIdsForTab(tab).map((x) => String(x)));
      const filtered = this._getFilteredRowsForTab(tab);
      const rows = selSet.size > 0 ? filtered.filter((r) => selSet.has(String(r.id))) : filtered;
      if (!rows.length) {
        this.showToast('No rows available to export', 'info');
        return;
      }
      if (tab === 'domain') {
        const mapped = rows.map((r) => ({
          domain: r.entity_key || '',
          pins: r.domain_total_pins ?? '',
          total_saves: r.domain_total_saves ?? '',
          daily_velocity: r.domain_daily_saves_velocity ?? '',
          ad_network: r.domain_ad_network || '',
          age_years: r.domain_age_years ?? '',
          notes: this.decodeTitle(r.notes || '')
        }));
        this.paeExportCsv('watchlist-domains.csv', mapped);
      } else if (tab === 'pin') {
        const mapped = rows.map((r) => ({
          pin_id: r.entity_key || '',
          title: this.decodeTitle(r.pin_title || ''),
          domain: r.pin_domain || 'Uploaded by user',
          saves: r.pin_save_count ?? '',
          repins: r.pin_repin_count ?? '',
          velocity_24h: this.savedPinVelocity(r) ?? '',
          related_count: r.related_count ?? 0
        }));
        this.paeExportCsv('watchlist-pins.csv', mapped);
      } else {
        const mapped = rows.map((r) => ({
          handle: '@' + (r.entity_key || ''),
          display_name: this.decodeTitle(r.creator_display_name || ''),
          mode: this.isFullSweep(r) ? 'F' : 'M',
          paused: r.is_paused ? 'yes' : 'no',
          monthly_reach: r.creator_monthly_reach ?? '',
          reach_delta_24h: this.creatorGrowth24h(r) ?? '',
          profile_views: r.creator_profile_views ?? '',
          views_delta_24h: r.creator_delta_views_24h ?? '',
          total_pins: r.creator_total_pins ?? '',
          boards: r.creator_total_boards ?? '',
          activity: this.activityBadgeLabel(r),
          linked_watched_domains: Array.isArray(r.linked_watched_domains) ? r.linked_watched_domains.join('; ') : '',
          tags: this.getItemTags(r).map((t) => '#' + t).join(' '),
          notes: this.decodeTitle(r.notes || '')
        }));
        this.paeExportCsv('watchlist-creators.csv', mapped);
      }
      this.showToast('Exported ' + rows.length + ' row(s) to CSV', 'success');
    },

    async openPinCampaignModal(item) {
      if (!item) return;
      this.pinCampaignTarget = item;
      this.showPinCampaignModal = true;
      this.pinCampaignFoldersLoading = true;
      try {
        const res = await this._reqFetch('/api/folders?lite=true', { headers: { Accept: 'application/json' } });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        this.workspaceFolders = Array.isArray(data.folders) ? data.folders : [];
      } catch (err) {
        this.showToast(err.message || 'Failed to load workspace campaigns', 'error');
      } finally {
        this.pinCampaignFoldersLoading = false;
      }
    },

    closePinCampaignModal() {
      this.showPinCampaignModal = false;
      this.pinCampaignTarget = null;
    },

    async assignSavedPinToFolder(item, folder) {
      if (!item || !folder || this.pinCampaignBusy) return;
      this.pinCampaignBusy = true;
      try {
        const res = await this._reqFetch('/api/folders/' + encodeURIComponent(folder.id) + '/tracked-pins', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ pin_ids: [String(item.entity_key)], source_type: 'related', source_ref: 'watchlist' })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to assign pin to campaign');
        if (!Array.isArray(item.campaigns)) item.campaigns = [];
        if (!item.campaigns.some((c) => Number(c.folder_id) === Number(folder.id))) {
          item.campaigns = [...item.campaigns, {
            folder_id: Number(folder.id),
            folder_name: folder.name || ('Campaign #' + folder.id),
            folder_color: folder.color || null,
            source_type: 'related'
          }];
        }
        this.showToast('Added Pin #' + item.entity_key + ' to ' + (folder.name || ('Campaign #' + folder.id)), 'success');
      } catch (err) {
        this.showToast(err.message || 'Could not assign pin to campaign', 'error');
      } finally {
        this.pinCampaignBusy = false;
      }
    },

    async removeSavedPinFromFolder(item, folder) {
      if (!item || !folder || this.pinCampaignBusy) return;
      this.pinCampaignBusy = true;
      try {
        const res = await this._reqFetch('/api/folders/' + encodeURIComponent(folder.id) + '/tracked-pins/' + encodeURIComponent(String(item.entity_key)), {
          method: 'DELETE',
          headers: { Accept: 'application/json' }
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.success === false) throw new Error(data.error || 'Failed to remove pin from campaign');
        if (Array.isArray(item.campaigns)) item.campaigns = item.campaigns.filter((c) => Number(c.folder_id) !== Number(folder.id));
        this.showToast('Removed Pin #' + item.entity_key + ' from ' + (folder.name || ('Campaign #' + folder.id)), 'success');
      } catch (err) {
        this.showToast(err.message || 'Could not remove pin from campaign', 'error');
      } finally {
        this.pinCampaignBusy = false;
      }
    }`;
}
