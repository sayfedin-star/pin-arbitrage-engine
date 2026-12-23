/**
 * src/ui/settings/settings-overnight-client.mjs
 *
 * Alpine.js client mixin for Global Overnight Pipeline Stages Card 8 (`/settings`, `<= 90 NL`),
 * injected into `window.settingsApp()` by `src/ui/settings/settings-client-app.mjs`.
 */

import { OVERNIGHT_STAGE_KEYS, DEFAULT_OVERNIGHT_STAGES } from '../../modules/system/system-settings-store.mjs';

export function getSettingsOvernightClientMembersJs() {
  const keysJson = JSON.stringify(OVERNIGHT_STAGE_KEYS);
  const defaultsJson = JSON.stringify(DEFAULT_OVERNIGHT_STAGES);
  return `
    overnightStages: ${defaultsJson},
    systemSettingsUpdatedAt: null,
    isLoadingSystemSettings: false,
    savingOvernightStage: '',
    systemSettingsError: '',
    _systemSettingsReqSeq: 0,
    _systemSettingsInFlight: 0,
    overnightEnabledCount() {
      return ${keysJson}.filter((k) => this.overnightStages && this.overnightStages[k] !== false).length;
    },
    formatSystemSettingsUpdatedAtUtc(iso) {
      if (!iso) return '\u2014';
      const lbl = typeof this.formatUtcDateTime === 'function' ? this.formatUtcDateTime(iso) : '';
      if (lbl && lbl !== '\u2014') return lbl;
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? String(iso) : (d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC');
    },
    _applyOvernightStagesPayload(raw, fallback) {
      const next = {};
      for (const k of ${keysJson}) next[k] = typeof raw[k] === 'boolean' ? raw[k] : Boolean(fallback[k]);
      this.overnightStages = next;
    },
    async loadSystemSettings() {
      const seq = ++this._systemSettingsReqSeq;
      this._systemSettingsInFlight += 1;
      this.isLoadingSystemSettings = true;
      this.systemSettingsError = '';
      try {
        const res = await reqJson('/api/system/settings');
        if (seq !== this._systemSettingsReqSeq) return;
        if (!res.ok) throw new Error(res.error || 'Failed to load overnight pipeline stages');
        const raw = res.data?.overnight_stages;
        const defaults = ${defaultsJson};
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          this._applyOvernightStagesPayload(raw, defaults);
          this.systemSettingsUpdatedAt = res.data?.updated_at ? String(res.data.updated_at) : null;
        } else {
          this.overnightStages = { ...defaults };
          this.systemSettingsUpdatedAt = null;
        }
      } catch (err) {
        if (seq === this._systemSettingsReqSeq) this.systemSettingsError = err?.message || 'Failed to load overnight pipeline stages';
      } finally {
        this._systemSettingsInFlight = Math.max(0, this._systemSettingsInFlight - 1);
        this.isLoadingSystemSettings = this._systemSettingsInFlight > 0;
      }
    },

    async toggleOvernightStage(stageKey, nextVal, inputEl) {
      if (!${keysJson}.includes(stageKey) || this.savingOvernightStage) {
        if (inputEl && typeof inputEl === 'object') inputEl.checked = Boolean(this.overnightStages?.[stageKey]);
        return;
      }
      const prevVal = Boolean(this.overnightStages?.[stageKey]);
      const targetVal = typeof nextVal === 'boolean' ? nextVal : !prevVal;
      this._systemSettingsReqSeq += 1;
      this.overnightStages = { ...this.overnightStages, [stageKey]: targetVal };
      this.savingOvernightStage = stageKey;
      this.systemSettingsError = '';
      try {
        const res = await reqJson('/api/system/settings', { method: 'PATCH', json: { overnight_stages: { [stageKey]: targetVal } } });
        if (!res.ok) throw new Error(res.error || 'Failed to save overnight stage setting');
        const raw = res.data?.overnight_stages;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) this._applyOvernightStagesPayload(raw, this.overnightStages);
        if (res.data?.updated_at) this.systemSettingsUpdatedAt = String(res.data.updated_at);
        this.notify('Overnight pipeline stage updated', 'success');
      } catch (err) {
        this.overnightStages = { ...this.overnightStages, [stageKey]: prevVal };
        if (inputEl && typeof inputEl === 'object') inputEl.checked = prevVal;
        this.systemSettingsError = err?.message || 'Could not update overnight stage';
        this.notify(this.systemSettingsError, 'error');
      } finally {
        this.savingOvernightStage = '';
      }
    }
  `;
}
