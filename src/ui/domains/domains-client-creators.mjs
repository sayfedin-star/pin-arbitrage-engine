/**
 * Domains Client App — Zero-404 Creator Lifecycle, Campaign Picker & Honest Signal Helpers
 * (`src/ui/domains/domains-client-creators.mjs`)
 *
 * Enforces deterministic 3-state creator routing across all 6 Domain Intelligence surfaces,
 * handles direct scoped or picker-assisted unscoped `+ Track Creator` enrollment, and
 * reactively promotes enrolled creators in client memory without page reload.
 */

import { getDomainsClientCreatorsEnrollMembers } from './domains-client-creators-enroll.mjs';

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
          if (!clean || this.isOrganicDomain(clean)) {
            if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.domainHref === 'function') {
              return window.PAE.nav.domainHref('', { campaignScoped: Boolean(this.scopedFolderId), folder_id: this.scopedFolderId || '' });
            }
            return this.getBaseStudioPath() + '?domain_type=linkless';
          }
          if (typeof window !== 'undefined' && window.PAE && window.PAE.nav && typeof window.PAE.nav.domainHref === 'function') {
            return window.PAE.nav.domainHref(clean, {
              campaignScoped: Boolean(this.scopedFolderId),
              folder_id: this.scopedFolderId || ''
            });
          }
          return this.getBaseStudioPath() + '/' + encodeURIComponent(clean);
        },

        onOpenDossierLinkClick(ev, domain) {
          if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || (ev.button !== undefined && ev.button !== 0))) return;
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          this.openDossier(domain);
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
          let rawRemoved404 = null;
          let rawProfileStatus = null;
          const merge = (pers, trk, rem = null, profStatus = null) => {
            if (rawPersonal == null && pers != null) rawPersonal = pers;
            if (rawTracked == null && trk != null) rawTracked = trk;
            if (rawRemoved404 == null && rem != null) rawRemoved404 = rem;
            if (rawProfileStatus == null && profStatus != null) rawProfileStatus = profStatus;
          };
          const dd = this.dossierData;
          if (dd && typeof dd === 'object') {
            const ownerUser = dd.official_owner_username || (dd.summary && dd.summary.official_owner_username) || '';
            if (ownerUser && this.cleanHandle(ownerUser).toLowerCase() === cleanLowerHandle) {
              merge(
                dd.official_owner_is_personal ?? dd.summary?.official_owner_is_personal ?? null,
                dd.official_owner_is_tracked ?? dd.summary?.official_owner_is_tracked ?? null,
                dd.official_owner_is_removed_404 ?? dd.summary?.official_owner_is_removed_404 ?? null,
                dd.official_owner_profile_status ?? dd.summary?.official_owner_profile_status ?? null
              );
            }
            const dossierAcc = this._findDossierAccount(cleanLowerHandle);
            if (dossierAcc) {
              merge(dossierAcc.is_personal_account ?? null, dossierAcc.is_tracked_in_workspace ?? null, dossierAcc.is_removed_404 ?? null, dossierAcc.profile_status ?? null);
            }
            if (rawPersonal == null && Array.isArray(dd.ranked_pins)) {
              for (let i = 0; i < dd.ranked_pins.length; i++) {
                const p = dd.ranked_pins[i];
                if (p && this.cleanHandle(p.creator_username).toLowerCase() === cleanLowerHandle) {
                  merge(
                    p.creator_is_personal_account ?? p.is_personal_account ?? null,
                    p.creator_is_tracked_in_workspace ?? p.is_tracked_in_workspace ?? null,
                    p.creator_is_removed_404 ?? p.is_removed_404 ?? null,
                    p.creator_profile_status ?? p.profile_status ?? null
                  );
                  if (rawPersonal != null && rawTracked != null) break;
                }
              }
            }
          }
          if ((rawPersonal == null || rawTracked == null) && Array.isArray(this.domains)) {
            for (let i = 0; i < this.domains.length; i++) {
              const row = this.domains[i];
              if (!row) continue;
              if (row.official_owner_username && this.cleanHandle(row.official_owner_username).toLowerCase() === cleanLowerHandle) {
                merge(row.official_owner_is_personal ?? null, row.official_owner_is_tracked ?? null, row.official_owner_is_removed_404 ?? null, row.official_owner_profile_status ?? null);
              }
              const meta = this._findSampleAccountMeta(row, cleanLowerHandle);
              if (meta) merge(meta.is_personal_account ?? null, meta.is_tracked_in_workspace ?? null, meta.is_removed_404 ?? null, meta.profile_status ?? null);
              if (rawPersonal != null && rawTracked != null) break;
            }
          }
          return { rawPersonal, rawTracked, rawRemoved404, rawProfileStatus };
        },

        resolveCreatorLifecycle(username, contextObj = null, mode = 'pin') {
          const key = this.cleanHandle(username).toLowerCase();
          if (!key) return { username: '', is_enrolled: false, is_personal_account: false, is_removed_404: false, profile_status: null, can_track: false };
          let rawPersonal = null;
          let rawTracked = null;
          let rawRemoved404 = null;
          let rawProfileStatus = null;
          if (contextObj && typeof contextObj === 'object') {
            if (mode === 'owner') {
              rawPersonal = contextObj.official_owner_is_personal ?? contextObj.summary?.official_owner_is_personal ?? null;
              rawTracked = contextObj.official_owner_is_tracked ?? contextObj.summary?.official_owner_is_tracked ?? null;
              rawRemoved404 = contextObj.official_owner_is_removed_404 ?? contextObj.summary?.official_owner_is_removed_404 ?? null;
              rawProfileStatus = contextObj.official_owner_profile_status ?? contextObj.summary?.official_owner_profile_status ?? null;
              if (rawPersonal == null || rawTracked == null || rawRemoved404 == null) {
                const meta = this._findSampleAccountMeta(contextObj, key);
                if (meta) {
                  if (rawPersonal == null && meta.is_personal_account != null) rawPersonal = meta.is_personal_account;
                  if (rawTracked == null && meta.is_tracked_in_workspace != null) rawTracked = meta.is_tracked_in_workspace;
                  if (rawRemoved404 == null && meta.is_removed_404 != null) rawRemoved404 = meta.is_removed_404;
                  if (rawProfileStatus == null && meta.profile_status != null) rawProfileStatus = meta.profile_status;
                }
              }
            } else if (mode === 'sample') {
              const meta = this._findSampleAccountMeta(contextObj, key);
              if (meta) {
                rawPersonal = meta.is_personal_account ?? null;
                rawTracked = meta.is_tracked_in_workspace ?? null;
                rawRemoved404 = meta.is_removed_404 ?? null;
                rawProfileStatus = meta.profile_status ?? null;
              }
            } else if (mode === 'account') {
              rawPersonal = contextObj.is_personal_account ?? null;
              rawTracked = contextObj.is_tracked_in_workspace ?? null;
              rawRemoved404 = contextObj.is_removed_404 ?? null;
              rawProfileStatus = contextObj.profile_status ?? null;
            } else {
              rawPersonal = contextObj.creator_is_personal_account ?? contextObj.is_personal_account ?? null;
              rawTracked = contextObj.creator_is_tracked_in_workspace ?? contextObj.is_tracked_in_workspace ?? null;
              rawRemoved404 = contextObj.creator_is_removed_404 ?? contextObj.is_removed_404 ?? null;
              rawProfileStatus = contextObj.creator_profile_status ?? contextObj.profile_status ?? null;
            }
          }
          if ((rawPersonal == null || rawTracked == null || rawRemoved404 == null) && this.dossierData) {
            const dossierAcc = this._findDossierAccount(key);
            if (dossierAcc) {
              if (rawPersonal == null && dossierAcc.is_personal_account != null) rawPersonal = dossierAcc.is_personal_account;
              if (rawTracked == null && dossierAcc.is_tracked_in_workspace != null) rawTracked = dossierAcc.is_tracked_in_workspace;
              if (rawRemoved404 == null && dossierAcc.is_removed_404 != null) rawRemoved404 = dossierAcc.is_removed_404;
              if (rawProfileStatus == null && dossierAcc.profile_status != null) rawProfileStatus = dossierAcc.profile_status;
            }
          }
          if (!contextObj && (rawPersonal == null || rawTracked == null || rawRemoved404 == null)) {
            const stateFlags = this._findCreatorFlagsInState(key);
            if (rawPersonal == null && stateFlags.rawPersonal != null) rawPersonal = stateFlags.rawPersonal;
            if (rawTracked == null && stateFlags.rawTracked != null) rawTracked = stateFlags.rawTracked;
            if (rawRemoved404 == null && stateFlags.rawRemoved404 != null) rawRemoved404 = stateFlags.rawRemoved404;
            if (rawProfileStatus == null && stateFlags.rawProfileStatus != null) rawProfileStatus = stateFlags.rawProfileStatus;
          }
          const isPersonal = Boolean((this.personalCreatorsMap && this.personalCreatorsMap[key]) || rawPersonal === true || String(rawProfileStatus || '').trim().toLowerCase() === 'personal');
          const isRemoved404 = Boolean(rawRemoved404 === true || String(rawProfileStatus || '').trim().toLowerCase() === 'removed_404');
          const isEnrolled = !isPersonal && !isRemoved404 && Boolean((this.enrolledCreatorsMap && this.enrolledCreatorsMap[key]) || rawTracked === true);
          const profileStatus = isRemoved404 ? 'removed_404' : (isPersonal ? 'personal' : (rawProfileStatus || (isEnrolled ? 'active' : null)));
          return {
            username: key,
            is_enrolled: isEnrolled,
            is_personal_account: isPersonal,
            is_removed_404: isRemoved404,
            profile_status: profileStatus,
            can_track: Boolean(!isPersonal && !isEnrolled && !isRemoved404)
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
              is_removed_404: state.is_removed_404,
              profile_status: state.profile_status,
              folder_id: this.scopedFolderId || ''
            });
          }
          const href = state.is_enrolled ? this.creatorProfileHref(state.username) : this.externalPinterestProfileUrl(state.username);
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

${getDomainsClientCreatorsEnrollMembers()}`;
}
