/**
 * Domains Client App — Zero-404 Creator Lifecycle, Campaign Picker & Honest Signal Helpers
 * (`src/ui/domains/domains-client-creators.mjs`)
 *
 * Enforces deterministic 3-state creator routing across all 6 Domain Intelligence surfaces,
 * handles direct scoped or picker-assisted unscoped `+ Track Creator` enrollment, and
 * reactively promotes enrolled creators in client memory without page reload.
 */

export function getDomainsClientCreatorsMembers() {
  return `        normalizeVelocityVal(val) {
          if (val === null || val === undefined || val === '') return null;
          const n = Number(val);
          if (!Number.isFinite(n) || n < 0) return null;
          return n;
        },

        getRowDailyVelocity(row) {
          if (!row || typeof row !== 'object') return null;
          const raw = row.daily_saves_velocity !== undefined ? row.daily_saves_velocity : row.avg_velocity;
          return this.normalizeVelocityVal(raw);
        },

        getDossierTotalDailyVelocity() {
          const s = this.dossierData && this.dossierData.summary;
          if (!s) return null;
          const raw = s.total_daily_velocity !== undefined
            ? s.total_daily_velocity
            : (s.daily_saves_velocity !== undefined ? s.daily_saves_velocity : s.avg_velocity);
          return this.normalizeVelocityVal(raw);
        },

        hasValidAdNetworkSwitch(rowOrAdInfo) {
          if (!rowOrAdInfo || typeof rowOrAdInfo !== 'object') return false;
          const prev = String(rowOrAdInfo.previous_ad_network || '').trim().toLowerCase();
          const curr = String(rowOrAdInfo.current_ad_network || rowOrAdInfo.ad_network || '').trim().toLowerCase();
          if (!prev || !curr || prev === curr) return false;
          const nonResolved = { unchecked: 1, pending: 1, failed: 1, protected: 1, unmonetized: 1, affiliate_only: 1, organic_unlinked: 1, none: 1, unknown: 1 };
          return !nonResolved[prev] && !nonResolved[curr];
        },

        getDomainDossierHref(domain) {
          const clean = this.normalizeInputDomain(domain);
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.domainHref === 'function') {
            return window.PAE.nav.domainHref(clean || '', {
              campaignScoped: Boolean(this.scopedFolderId),
              folder_id: this.scopedFolderId || ''
            });
          }
          if (!clean) return this.getBaseStudioPath();
          return this.getBaseStudioPath() + '/' + encodeURIComponent(clean);
        },

        onOpenDossierLinkClick(ev, domain) {
          if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || (ev.button !== undefined && ev.button !== 0))) return;
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          this.openDossier(domain);
        },

        getRemainingSampleAccountsCount(d) {
          const total = Number((d && d.accounts_count) || 0);
          const shownSamples = this.getLeaderboardSampleAccounts(d).length;
          const shownOwner = this.hasVerifiedOfficialOwner(d) ? 1 : 0;
          return Math.max(0, total - (shownSamples + shownOwner));
        },

        _findDossierAccount(cleanLowerHandle) {
          const list = this.dossierData && Array.isArray(this.dossierData.accounts) ? this.dossierData.accounts : [];
          for (let i = 0; i < list.length; i++) {
            const a = list[i];
            if (a && this.cleanHandle(a.username).toLowerCase() === cleanLowerHandle) return a;
          }
          return null;
        },

        _findSampleAccountMeta(row, cleanLowerHandle) {
          const metaList = row && Array.isArray(row.sample_accounts_meta) ? row.sample_accounts_meta : [];
          for (let i = 0; i < metaList.length; i++) {
            const m = metaList[i];
            if (m && this.cleanHandle(m.username).toLowerCase() === cleanLowerHandle) return m;
          }
          return null;
        },

        _findCreatorFlagsInState(cleanLowerHandle) {
          let rawPersonal = null;
          let rawTracked = null;
          const merge = (pers, trk) => {
            if (rawPersonal == null && pers != null) rawPersonal = pers;
            if (rawTracked == null && trk != null) rawTracked = trk;
          };
          const dd = this.dossierData;
          if (dd && typeof dd === 'object') {
            const ownerUser = dd.official_owner_username || (dd.summary && dd.summary.official_owner_username) || '';
            if (ownerUser && this.cleanHandle(ownerUser).toLowerCase() === cleanLowerHandle) {
              merge(
                dd.official_owner_is_personal ?? dd.summary?.official_owner_is_personal ?? null,
                dd.official_owner_is_tracked ?? dd.summary?.official_owner_is_tracked ?? null
              );
            }
            const dossierAcc = this._findDossierAccount(cleanLowerHandle);
            if (dossierAcc) merge(dossierAcc.is_personal_account ?? null, dossierAcc.is_tracked_in_workspace ?? null);
            if (rawPersonal == null && Array.isArray(dd.ranked_pins)) {
              for (let i = 0; i < dd.ranked_pins.length; i++) {
                const p = dd.ranked_pins[i];
                if (p && this.cleanHandle(p.creator_username).toLowerCase() === cleanLowerHandle) {
                  merge(p.creator_is_personal_account ?? p.is_personal_account ?? null, p.creator_is_tracked_in_workspace ?? p.is_tracked_in_workspace ?? null);
                  if (rawPersonal != null && rawTracked != null) break;
                }
              }
            }
            if (rawPersonal == null && Array.isArray(dd.money_urls)) {
              for (let i = 0; i < dd.money_urls.length && rawPersonal == null; i++) {
                const pins = dd.money_urls[i] && Array.isArray(dd.money_urls[i].pins) ? dd.money_urls[i].pins : [];
                for (let j = 0; j < pins.length; j++) {
                  const p = pins[j];
                  if (p && this.cleanHandle(p.creator_username).toLowerCase() === cleanLowerHandle) {
                    merge(p.creator_is_personal_account ?? p.is_personal_account ?? null, p.creator_is_tracked_in_workspace ?? p.is_tracked_in_workspace ?? null);
                    if (rawPersonal != null) break;
                  }
                }
              }
            }
            if (rawPersonal == null && Array.isArray(dd.keyword_monopoly)) {
              for (let i = 0; i < dd.keyword_monopoly.length && rawPersonal == null; i++) {
                const slots = dd.keyword_monopoly[i] && Array.isArray(dd.keyword_monopoly[i].slots) ? dd.keyword_monopoly[i].slots : [];
                for (let j = 0; j < slots.length; j++) {
                  const s = slots[j];
                  if (s && this.cleanHandle(s.creator_username).toLowerCase() === cleanLowerHandle) {
                    merge(s.creator_is_personal_account ?? s.is_personal_account ?? null, s.creator_is_tracked_in_workspace ?? s.is_tracked_in_workspace ?? null);
                    if (rawPersonal != null) break;
                  }
                }
              }
            }
          }
          if ((rawPersonal == null || rawTracked == null) && Array.isArray(this.domains)) {
            for (let i = 0; i < this.domains.length; i++) {
              const row = this.domains[i];
              if (!row) continue;
              if (row.official_owner_username && this.cleanHandle(row.official_owner_username).toLowerCase() === cleanLowerHandle) {
                merge(row.official_owner_is_personal ?? null, row.official_owner_is_tracked ?? null);
              }
              const meta = this._findSampleAccountMeta(row, cleanLowerHandle);
              if (meta) merge(meta.is_personal_account ?? null, meta.is_tracked_in_workspace ?? null);
              if (rawPersonal != null && rawTracked != null) break;
            }
          }
          return { rawPersonal, rawTracked };
        },

        resolveCreatorLifecycle(username, contextObj = null, mode = 'pin') {
          const key = this.cleanHandle(username).toLowerCase();
          if (!key) return { username: '', is_enrolled: false, is_personal_account: false, can_track: false };
          let rawPersonal = null;
          let rawTracked = null;
          if (contextObj && typeof contextObj === 'object') {
            if (mode === 'owner') {
              rawPersonal = contextObj.official_owner_is_personal ?? contextObj.summary?.official_owner_is_personal ?? null;
              rawTracked = contextObj.official_owner_is_tracked ?? contextObj.summary?.official_owner_is_tracked ?? null;
              if (rawPersonal == null || rawTracked == null) {
                const meta = this._findSampleAccountMeta(contextObj, key);
                if (meta) {
                  if (rawPersonal == null && meta.is_personal_account != null) rawPersonal = meta.is_personal_account;
                  if (rawTracked == null && meta.is_tracked_in_workspace != null) rawTracked = meta.is_tracked_in_workspace;
                }
              }
            } else if (mode === 'sample') {
              const meta = this._findSampleAccountMeta(contextObj, key);
              if (meta) {
                rawPersonal = meta.is_personal_account ?? null;
                rawTracked = meta.is_tracked_in_workspace ?? null;
              }
            } else if (mode === 'account') {
              rawPersonal = contextObj.is_personal_account ?? null;
              rawTracked = contextObj.is_tracked_in_workspace ?? null;
            } else {
              rawPersonal = contextObj.creator_is_personal_account ?? contextObj.is_personal_account ?? null;
              rawTracked = contextObj.creator_is_tracked_in_workspace ?? contextObj.is_tracked_in_workspace ?? null;
            }
          }
          if ((rawPersonal == null || rawTracked == null) && this.dossierData) {
            const dossierAcc = this._findDossierAccount(key);
            if (dossierAcc) {
              if (rawPersonal == null && dossierAcc.is_personal_account != null) rawPersonal = dossierAcc.is_personal_account;
              if (rawTracked == null && dossierAcc.is_tracked_in_workspace != null) rawTracked = dossierAcc.is_tracked_in_workspace;
            }
          }
          if (!contextObj && (rawPersonal == null || rawTracked == null)) {
            const stateFlags = this._findCreatorFlagsInState(key);
            if (rawPersonal == null && stateFlags.rawPersonal != null) rawPersonal = stateFlags.rawPersonal;
            if (rawTracked == null && stateFlags.rawTracked != null) rawTracked = stateFlags.rawTracked;
          }
          const isPersonal = Boolean((this.personalCreatorsMap && this.personalCreatorsMap[key]) || rawPersonal === true);
          const isEnrolled = !isPersonal && Boolean((this.enrolledCreatorsMap && this.enrolledCreatorsMap[key]) || rawTracked === true);
          const rawProfileStatus = (contextObj && typeof contextObj === 'object')
            ? (contextObj.creator_profile_status ?? contextObj.profile_status ?? contextObj.official_owner_profile_status ?? null)
            : null;
          const profileStatus = isPersonal ? 'personal' : (rawProfileStatus || (isEnrolled ? 'active' : null));
          return {
            username: key,
            is_enrolled: isEnrolled,
            is_personal_account: isPersonal,
            profile_status: profileStatus,
            can_track: Boolean(!isPersonal && !isEnrolled)
          };
        },

        getCreatorNavMeta(username, contextObj = null, mode = 'pin') {
          const state = this.resolveCreatorLifecycle(username, contextObj, mode);
          if (!state.username) return { href: 'https://www.pinterest.com/', isExternal: true, target: '_blank', rel: 'noopener noreferrer' };
          const nav = typeof window !== 'undefined' && window.PAE && window.PAE.nav;
          if (nav && typeof nav.creatorLinkMeta === 'function') {
            return nav.creatorLinkMeta(state.username, {
              tracked: state.is_enrolled,
              has_creator_studio: state.is_enrolled,
              is_personal_account: state.is_personal_account,
              profile_status: state.profile_status,
              folder_id: this.scopedFolderId || ''
            });
          }
          const href = state.is_enrolled ? this.getCreatorHref(state.username) : this.externalPinterestProfileUrl(state.username);
          const isExternal = !state.is_enrolled;
          return { href, isExternal, target: isExternal ? '_blank' : null, rel: isExternal ? 'noopener noreferrer' : null };
        },
        getCreatorNavHref(username, contextObj = null, mode = 'pin') { return this.getCreatorNavMeta(username, contextObj, mode).href; },
        isCreatorExternalNav(username, contextObj = null, mode = 'pin') { return this.getCreatorNavMeta(username, contextObj, mode).isExternal; },

        isCreatorPersonal(username, contextObj = null, mode = 'pin') {
          return this.resolveCreatorLifecycle(username, contextObj, mode).is_personal_account;
        },

        canTrackCreatorInline(username, contextObj = null, mode = 'pin') {
          return this.resolveCreatorLifecycle(username, contextObj, mode).can_track;
        },

        getTrackCreatorFolders() {
          if (Array.isArray(this.folders) && this.folders.length > 0) return this.folders;
          if (typeof this.getVisualFeedFolders === 'function') {
            const vf = this.getVisualFeedFolders();
            if (Array.isArray(vf) && vf.length > 0) return vf;
          }
          return [];
        },

        closeTrackCreatorPicker() {
          this.trackCreatorPickerOpen = false;
          this.trackCreatorPickerHandle = '';
          this.trackCreatorPickerDomain = '';
          this.trackCreatorPickerFolderId = '';
        },

        isPersonalAccountApiRejection(status, data) {
          if (!data || typeof data !== 'object') return false;
          if (data.is_personal_account === true) return true;
          if (String(data.account_classification || '').trim().toLowerCase() === 'personal') return true;
          const text = [data.code, data.error, data.message].filter(Boolean).join(' ');
          return /personal/i.test(text) && (Number(status) === 422 || /personal/i.test(String(data.error || data.code || '')));
        },

        async openCreatorVisualFeed(username, contextOrOpts) {
          const handle = this.cleanHandle(username).toLowerCase();
          if (!handle) return false;
          if (this.isCreatorPersonal(handle)) {
            this.showToast('Quick Peek 50 is unavailable for Pinterest Personal Accounts.', 'warning');
            return false;
          }
          const result = await _vfMixin.openCreatorVisualFeed.call(this, username, contextOrOpts);
          if ((this.visualFeedMeta && this.visualFeedMeta.is_personal_account === true) || /personal\s+account|personal_account/i.test(String(this.visualFeedError || ''))) {
            this.markCreatorPersonal(handle);
          } else if (this.visualFeedMeta && this.visualFeedMeta.is_enrolled_competitor === true) {
            this.markCreatorEnrolled(handle);
          }
          return result;
        },

        async handleTrackCreatorClick(username, opts = {}) {
          const handle = this.cleanHandle(username).toLowerCase();
          if (!handle) return false;
          if (this.isCreatorPersonal(handle)) return false;
          if (this.enrolledCreatorsMap && this.enrolledCreatorsMap[handle]) return true;

          const activeFid = Number(this.scopedFolderId || this.selectedFolderId || 0);
          if (Number.isInteger(activeFid) && activeFid > 0) {
            return this.enrollCreatorInCampaign(handle, activeFid);
          }

          let avail = this.getTrackCreatorFolders();
          if (!avail.length && !this._foldersLoadedOnce && typeof this.fetchFolders === 'function') {
            await this.fetchFolders();
            avail = this.getTrackCreatorFolders();
          }
          if (!avail.length) {
            this.showToast('Create a campaign first to track creators.', 'warning');
            return false;
          }

          this.trackCreatorPickerHandle = handle;
          this.trackCreatorPickerDomain = String((opts && opts.domain) || this.dossierDomain || '').trim();
          this.trackCreatorPickerFolderId = String(avail[0].id);
          this.trackCreatorPickerOpen = true;
          this._refreshIcons();
          return true;
        },

        async confirmTrackCreatorPicker() {
          const handle = this.cleanHandle(this.trackCreatorPickerHandle).toLowerCase();
          const fid = Number(this.trackCreatorPickerFolderId || 0);
          if (!handle || !Number.isInteger(fid) || fid <= 0) {
            this.showToast('Create a campaign first to track creators.', 'warning');
            return false;
          }
          const ok = await this.enrollCreatorInCampaign(handle, fid);
          if (ok || (this.personalCreatorsMap && this.personalCreatorsMap[handle])) {
            this.closeTrackCreatorPicker();
          }
          return ok;
        },

        async enrollCreatorInCampaign(username, folderId) {
          const handle = this.cleanHandle(username).toLowerCase();
          const fid = Number(folderId || 0);
          if (!handle || !Number.isInteger(fid) || fid <= 0) {
            this.showToast('Create a campaign first to track creators.', 'warning');
            return false;
          }
          if (this.trackCreatorBusy && this.trackCreatorBusy[handle]) return false;
          this.trackCreatorBusy = { ...(this.trackCreatorBusy || {}), [handle]: true };
          this.trackCreatorSubmitting = true;
          try {
            const fetchFn = window.safeApiFetch || fetch;
            const res = await fetchFn('/api/creators', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
              body: JSON.stringify({
                username: handle,
                folder_id: fid,
                is_active: true,
                add_to_watchlist: false
              })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data && data.success !== false) {
              this.markCreatorEnrolled(handle);
              this.showToast('Enrolled @' + handle + ' in campaign.', 'success');
              return true;
            }
            if (this.isPersonalAccountApiRejection(res.status, data)) {
              this.markCreatorPersonal(handle);
            }
            this.showToast((data && (data.message || data.error)) || ('Could not track creator (HTTP ' + res.status + ')'), 'error');
            return false;
          } catch (err) {
            this.showToast('Failed to track creator: ' + (err && err.message ? err.message : 'Network error'), 'error');
            return false;
          } finally {
            const copy = { ...(this.trackCreatorBusy || {}) };
            delete copy[handle];
            this.trackCreatorBusy = copy;
            this.trackCreatorSubmitting = false;
            this._refreshIcons();
          }
        },

        _patchCreatorLifecycleAcrossState(key, isTracked, isPersonal) {
          if (Array.isArray(this.domains) && this.domains.length > 0) {
            let domChanged = false;
            const nextDomains = this.domains.map((row) => {
              if (!row) return row;
              let rowChanged = false;
              let nextRow = row;
              if (row.official_owner_username && this.cleanHandle(row.official_owner_username).toLowerCase() === key && (row.official_owner_is_tracked !== isTracked || row.official_owner_is_personal !== isPersonal)) {
                nextRow = { ...nextRow, official_owner_is_tracked: isTracked, official_owner_is_personal: isPersonal };
                rowChanged = true;
              }
              if (Array.isArray(row.sample_accounts_meta) && row.sample_accounts_meta.some((m) => m && this.cleanHandle(m.username).toLowerCase() === key && (m.is_tracked_in_workspace !== isTracked || m.is_personal_account !== isPersonal))) {
                nextRow = {
                  ...nextRow,
                  sample_accounts_meta: row.sample_accounts_meta.map((m) => (
                    m && this.cleanHandle(m.username).toLowerCase() === key
                      ? { ...m, is_tracked_in_workspace: isTracked, is_personal_account: isPersonal }
                      : m
                  ))
                };
                rowChanged = true;
              }
              if (rowChanged) domChanged = true;
              return nextRow;
            });
            if (domChanged) this.domains = this.freezeRows(nextDomains);
          }

          if (this.dossierData && typeof this.dossierData === 'object') {
            const dd = { ...this.dossierData };
            if (dd.official_owner_username && this.cleanHandle(dd.official_owner_username).toLowerCase() === key) {
              dd.official_owner_is_tracked = isTracked;
              dd.official_owner_is_personal = isPersonal;
            }
            if (dd.summary && dd.summary.official_owner_username && this.cleanHandle(dd.summary.official_owner_username).toLowerCase() === key) {
              dd.summary = { ...dd.summary, official_owner_is_tracked: isTracked, official_owner_is_personal: isPersonal };
            }
            if (Array.isArray(dd.accounts)) {
              dd.accounts = this.freezeRows(dd.accounts.map((a) => (
                a && this.cleanHandle(a.username).toLowerCase() === key
                  ? { ...a, is_tracked_in_workspace: isTracked, is_personal_account: isPersonal }
                  : a
              )));
            }
            if (Array.isArray(dd.ranked_pins)) {
              dd.ranked_pins = this.freezeRows(dd.ranked_pins.map((p) => (
                p && this.cleanHandle(p.creator_username).toLowerCase() === key
                  ? { ...p, creator_is_tracked_in_workspace: isTracked, creator_is_personal_account: isPersonal }
                  : p
              )));
            }
            if (Array.isArray(dd.money_urls)) {
              dd.money_urls = this.freezeRows(dd.money_urls.map((u) => {
                if (!u || !Array.isArray(u.pins)) return u;
                if (!u.pins.some((p) => p && this.cleanHandle(p.creator_username).toLowerCase() === key)) return u;
                return {
                  ...u,
                  pins: u.pins.map((p) => (
                    p && this.cleanHandle(p.creator_username).toLowerCase() === key
                      ? { ...p, creator_is_tracked_in_workspace: isTracked, creator_is_personal_account: isPersonal }
                      : p
                  ))
                };
              }));
            }
            if (Array.isArray(dd.keyword_monopoly)) {
              dd.keyword_monopoly = this.freezeRows(dd.keyword_monopoly.map((kw) => {
                if (!kw || !Array.isArray(kw.slots)) return kw;
                if (!kw.slots.some((s) => s && this.cleanHandle(s.creator_username).toLowerCase() === key)) return kw;
                return {
                  ...kw,
                  slots: kw.slots.map((s) => (
                    s && this.cleanHandle(s.creator_username).toLowerCase() === key
                      ? { ...s, creator_is_tracked_in_workspace: isTracked, creator_is_personal_account: isPersonal }
                      : s
                  ))
                };
              }));
            }
            this.dossierData = dd;
          }
        },

        markCreatorPersonal(username) {
          const key = this.cleanHandle(username).toLowerCase();
          if (!key) return;
          this.personalCreatorsMap = { ...(this.personalCreatorsMap || {}), [key]: true };
          if (this.enrolledCreatorsMap && this.enrolledCreatorsMap[key]) {
            const nextEnrolled = { ...this.enrolledCreatorsMap };
            delete nextEnrolled[key];
            this.enrolledCreatorsMap = nextEnrolled;
          }
          this._patchCreatorLifecycleAcrossState(key, false, true);
        },

        markCreatorEnrolled(username) {
          const key = this.cleanHandle(username).toLowerCase();
          if (!key || (this.personalCreatorsMap && this.personalCreatorsMap[key])) return;
          this.enrolledCreatorsMap = { ...(this.enrolledCreatorsMap || {}), [key]: true };
          this._patchCreatorLifecycleAcrossState(key, true, false);
        }`;
}
