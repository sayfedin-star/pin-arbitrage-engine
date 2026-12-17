/**
 * Campaign Room 5: Simplified 3-Switch Campaign Settings & Smart Bulk Pin Pruning
 *
 * Strictly exposes the 3 independent campaign switches:
 * 1. serp_crawl_enabled (+ nullable serp_top_n inheriting workspace default_serp_top_n)
 * 2. newborn_crawl_enabled
 * 3. velocity_tracking_enabled
 * + Campaign Identity, optional Pin Graph Rules status/reset link to /settings, and Smart Bulk Pin Pruning.
 */

const SWITCH_TRACK = "w-9 h-5 bg-slate-300 dark:bg-slate-700 rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-slate-900 dark:peer-checked:bg-slate-100 dark:peer-checked:after:bg-slate-900";
const INHERIT_BADGE = 'px-2 py-0.5 rounded text-[10px] font-mono bg-white dark:bg-slate-900 border pae-border pae-muted';
const PRUNE_NUM = 'pae-input pae-num w-full mt-1 px-2.5 py-1.5 rounded-lg';

function renderPeerToggle(id, ariaLabel, model) {
  return `<label class="relative inline-flex items-center cursor-pointer shrink-0">
    <input id="${id}" type="checkbox" aria-label="${ariaLabel}" x-model="${model}" class="sr-only peer">
    <div class="${SWITCH_TRACK}"></div>
  </label>`;
}

export function getFoldersSettingsViewHtml() {
  return `      <!-- CAMPAIGN SETTINGS & SMART BULK PIN PRUNING (/campaigns/:id/settings) -->
      <div class="space-y-6">
        <div class="pae-card p-6">
          <div class="flex items-center justify-between flex-wrap gap-4 pb-5 border-b pae-border">
            <div>
              <h3 class="text-base font-bold pae-text flex items-center gap-2">
                <i data-lucide="sliders" class="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true"></i>
                <span>Campaign Settings &amp; Pruning</span>
              </h3>
              <p class="text-xs pae-muted mt-1">Manage independent campaign automation switches, identity, and bulk pin pruning.</p>
            </div>
            <div class="flex items-center gap-2.5">
              <span x-show="hasUnsavedSettingsChanges()" x-cloak class="pae-badge px-2.5 py-1 rounded-lg text-[11px] font-mono">Unsaved changes</span>
              <button type="button" @click="saveFolderSettings(false)" :disabled="settingsLoading || !activeFolder" class="pae-btn-pri px-4 py-2 disabled:opacity-50 disabled:cursor-not-allowed">
                <span x-text="settingsLoading ? 'Saving...' : 'Save Settings'"></span>
              </button>
            </div>
          </div>

          <!-- Campaign Identity Bar -->
          <div class="pt-5 pb-5 border-b pae-border grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label for="room5-folder-name" class="text-[10px] font-mono uppercase tracking-wider pae-muted">Campaign Name</label>
              <input id="room5-folder-name" type="text" maxlength="255" x-model="folderSettings.name" placeholder="e.g. High Protein Meals" class="pae-input w-full mt-1 px-3 py-2 bg-slate-50 dark:bg-slate-950 font-semibold">
            </div>
            <div>
              <label for="room5-folder-desc" class="text-[10px] font-mono uppercase tracking-wider pae-muted">Description</label>
              <input id="room5-folder-desc" type="text" x-model="folderSettings.description" placeholder="Campaign focus and target niche" class="pae-input w-full mt-1 px-3 py-2 bg-slate-50 dark:bg-slate-950">
            </div>
            <div class="flex items-end">
              <div>
                <span class="text-[10px] font-mono uppercase tracking-wider pae-muted block">Accent Swatch</span>
                <div class="flex items-center gap-1.5 mt-2">
                  <template x-for="c in colorOptions" :key="c">
                    <button type="button" @click="folderSettings.color = c" :aria-label="'Select campaign color ' + c" :aria-pressed="folderSettings.color === c ? 'true' : 'false'" class="w-6 h-6 rounded-lg border-2 transition-transform cursor-pointer" :class="folderSettings.color === c ? 'scale-110 border-slate-900 dark:border-slate-100' : 'border-transparent'" :style="'background-color: ' + safeColor(c, '#475569')"></button>
                  </template>
                </div>
              </div>
            </div>
          </div>

          <div class="grid grid-cols-1 lg:grid-cols-2 gap-6 pt-6">
            <!-- Left Column: The 3 Independent Campaign Switches + Pin Graph Inheritance -->
            <div class="space-y-4">
              <h4 class="text-xs font-bold uppercase tracking-wider pae-muted font-mono">Campaign Automation Switches</h4>

              <!-- Switch 1: SERP Crawl + Nullable serp_top_n -->
              <div class="p-4 pae-panel space-y-3.5">
                <div class="flex items-center justify-between gap-3">
                  <div>
                    <label for="room5-switch-serp" class="text-xs font-semibold pae-text cursor-pointer">1. Daily SERP Crawl</label>
                    <p class="text-[11px] pae-muted">Harvest daily Pinterest SERP rankings for campaign keywords.</p>
                  </div>
                  ${renderPeerToggle('room5-switch-serp', 'Enable Daily SERP Crawl', 'folderSettings.serp_crawl_enabled')}
                </div>

                <div class="pt-3 border-t pae-border space-y-2.5">
                  <div class="flex items-center justify-between flex-wrap gap-2">
                    <div class="flex items-center gap-2">
                      <label for="room5-serp-top-n" class="text-xs font-medium text-slate-700 dark:text-slate-300">Tracked SERP Top-N</label>
                      <span class="${INHERIT_BADGE}" x-text="isSerpTopNInherited() ? 'Inherited from /settings' : 'Custom Override'"></span>
                      <button type="button" x-show="!isSerpTopNInherited()" @click="resetSerpTopNToWorkspace()" class="text-[10px] font-semibold pae-text underline cursor-pointer">Reset</button>
                    </div>
                    <span class="text-xs pae-num font-bold pae-text" x-text="'Top ' + getEffectiveSerpTopN() + ' / keyword'"></span>
                  </div>
                  <input id="room5-serp-top-n" type="range" min="5" max="100" step="5" x-model.number="folderSettings.serp_top_n" @input="serpTopNInherited = false" class="w-full accent-slate-900 dark:accent-slate-100 cursor-pointer">
                  <div class="flex justify-between text-[10px] pae-muted pae-num">
                    <span>Top 5</span>
                    <span x-text="'Workspace Default: Top ' + (workspaceSettingsDefaults.default_serp_top_n || 25)"></span>
                    <span>Top 100</span>
                  </div>
                </div>

                <div class="pt-3 border-t pae-border space-y-2">
                  <div class="flex items-center justify-between flex-wrap gap-2">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span id="room5-auto-track-label" class="text-xs font-medium text-slate-700 dark:text-slate-300">Auto-Track SERP Creators</span>
                      <span class="${INHERIT_BADGE}" x-text="isAutoTrackSerpCreatorsInherited() ? 'Inherited from /settings' : 'Custom Override'"></span>
                      <button type="button" x-show="!isAutoTrackSerpCreatorsInherited()" @click="setAutoTrackSerpCreatorsMode('inherit')" class="text-[10px] font-semibold pae-text underline cursor-pointer">Reset</button>
                    </div>
                    <span class="px-2 py-0.5 rounded text-[10px] pae-num font-semibold border" :class="getEffectiveAutoTrackSerpCreators() ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'" x-text="getEffectiveAutoTrackSerpCreators() ? 'Effective: ON' : 'Effective: OFF'"></span>
                  </div>
                  <p class="text-[11px] pae-muted">Auto-link active SERP creators into Campaign Creators for daily metrics-only tracking without adding them to your Watchlist. Dead (0, 0) and (1, 1) accounts are pruned automatically.</p>
                  <div role="radiogroup" aria-labelledby="room5-auto-track-label" class="grid grid-cols-3 gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border pae-border">
                    <button type="button" role="radio" :aria-checked="folderSettings.auto_track_serp_creators_mode === 'inherit' ? 'true' : 'false'" @click="setAutoTrackSerpCreatorsMode('inherit')" class="px-2.5 py-1.5 rounded-lg text-[11px] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" :class="radioBtnCls(folderSettings.auto_track_serp_creators_mode === 'inherit')" x-text="'Inherit (' + (workspaceSettingsDefaults.auto_track_serp_creators !== false ? 'ON' : 'OFF') + ')'"></button>
                    <button type="button" role="radio" :aria-checked="folderSettings.auto_track_serp_creators_mode === 'on' ? 'true' : 'false'" @click="setAutoTrackSerpCreatorsMode('on')" class="px-2.5 py-1.5 rounded-lg text-[11px] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" :class="radioBtnCls(folderSettings.auto_track_serp_creators_mode === 'on')">Force ON</button>
                    <button type="button" role="radio" :aria-checked="folderSettings.auto_track_serp_creators_mode === 'off' ? 'true' : 'false'" @click="setAutoTrackSerpCreatorsMode('off')" class="px-2.5 py-1.5 rounded-lg text-[11px] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" :class="radioBtnCls(folderSettings.auto_track_serp_creators_mode === 'off')">Force OFF</button>
                  </div>
                </div>
              </div>

              <!-- Switch 2: Newborn Discovery Crawl + Periodic Cadence -->
              <div class="p-4 pae-panel space-y-3.5">
                <div class="flex items-center justify-between gap-3">
                  <div>
                    <label for="room5-switch-newborn" class="text-xs font-semibold pae-text cursor-pointer">2. Newborn Discovery Crawl</label>
                    <p class="text-[11px] pae-muted">Discover newly uploaded pins across surfaces and surface them directly in Campaign Overview and Keyword Studio.</p>
                  </div>
                  ${renderPeerToggle('room5-switch-newborn', 'Enable Newborn Discovery Crawl', 'folderSettings.newborn_crawl_enabled')}
                </div>

                <div class="pt-3 border-t pae-border space-y-2.5">
                  <div class="flex items-center justify-between flex-wrap gap-2">
                    <div class="flex items-center gap-2 flex-wrap">
                      <label for="room5-newborn-cadence" class="text-xs font-medium text-slate-700 dark:text-slate-300">Periodic Re-Hunt Cadence</label>
                      <span class="${INHERIT_BADGE}" x-text="isNewbornCadenceInherited() ? 'Inherited from /settings' : 'Custom Override'"></span>
                      <button type="button" x-show="!isNewbornCadenceInherited()" @click="resetNewbornCadenceToWorkspace()" class="text-[10px] font-semibold pae-text underline cursor-pointer">Reset</button>
                    </div>
                    <span class="text-xs pae-num font-bold pae-text" x-text="folderSettings.newborn_crawl_enabled ? formatCadenceLabel(getEffectiveNewbornCadenceDays()) : 'Paused'"></span>
                  </div>
                  <select id="room5-newborn-cadence" x-model="folderSettings.newborn_cadence_mode" :disabled="!folderSettings.newborn_crawl_enabled" class="pae-input w-full px-2.5 py-1.5 rounded-lg font-mono cursor-pointer disabled:opacity-50">
                    <option value="" x-text="'Inherited (Workspace default: ' + formatCadenceLabel(workspaceSettingsDefaults.default_newborn_cadence_days) + ')'"></option>
                    <option value="0">0d — Once only (manual re-hunt)</option>
                    <option value="7">7d — Every 7 days</option>
                    <option value="10">10d — Every 10 days</option>
                    <option value="14">14d — Every 14 days</option>
                    <option value="30">30d — Every 30 days</option>
                  </select>
                  <div class="text-[10px] pae-num pae-muted flex items-center gap-2 flex-wrap pt-0.5">
                    <span x-text="'Last hunted: ' + formatScheduleTimestamp(activeFolder?.newborn_last_hunted_at, 'Not yet')"></span>
                    <span>&middot;</span>
                    <span x-text="'Next scheduled: ' + (folderSettings.newborn_crawl_enabled && getEffectiveNewbornCadenceDays() > 0 ? formatScheduleTimestamp(activeFolder?.newborn_next_hunt_at, 'Pending') : 'Manual only')"></span>
                  </div>
                </div>
              </div>

              <!-- Switch 3: Daily Velocity Tracking -->
              <div class="p-4 pae-panel flex items-center justify-between gap-3">
                <div>
                  <label for="room5-switch-velocity" class="text-xs font-semibold pae-text cursor-pointer">3. Daily Velocity Tracking</label>
                  <p class="text-[11px] pae-muted">Refresh daily save &amp; repin deltas on tracked campaign pins.</p>
                </div>
                ${renderPeerToggle('room5-switch-velocity', 'Enable Daily Velocity Tracking', 'folderSettings.velocity_tracking_enabled')}
              </div>

              <!-- Optional Pin Graph Rules Inheritance Status -->
              <div class="p-4 pae-panel space-y-2.5">
                <div class="flex items-center justify-between flex-wrap gap-2">
                  <span class="text-xs font-semibold pae-text flex items-center gap-1.5">
                    <i data-lucide="git-branch" class="w-3.5 h-3.5 text-slate-500" aria-hidden="true"></i>
                    <span>Related Pins Rules</span>
                  </span>
                  <div class="flex items-center gap-2 text-[11px]">
                    <span class="${INHERIT_BADGE}" x-text="isPinGraphInherited() ? 'Inherited from /settings' : 'Custom Override'"></span>
                    <button type="button" x-show="!isPinGraphInherited()" @click="resetPinGraphToWorkspace()" class="font-semibold pae-text underline cursor-pointer">Reset</button>
                    <a href="/settings" class="font-mono pae-muted hover:text-slate-900 dark:hover:text-slate-100 underline">Workspace Defaults</a>
                  </div>
                </div>
                <p class="text-[11px] pae-muted pae-num" x-text="'Engine: ' + formatRelatedEngineLabel(folderSettings.pin_graph_rules.engine_mode) + ' · Auto-Trigger: ' + (folderSettings.pin_graph_rules.auto_trigger_enabled ? 'ON' : 'OFF') + ' · Min Repins: ' + (folderSettings.pin_graph_rules.min_repins ?? 1500) + ' · Max Pages: ' + (folderSettings.pin_graph_rules.max_pages ?? 20)"></p>
                <div class="pt-1">
                  <label for="room5-pg-engine-mode" class="block text-[10px] font-mono uppercase pae-muted mb-1">Related Pins Engine Override</label>
                  <select id="room5-pg-engine-mode" x-model="folderSettings.pin_graph_rules.engine_mode" @change="pinGraphInherited = false" class="pae-input w-full px-2.5 py-1.5 rounded-lg cursor-pointer">
                    <option value="seo_pure">SEO Pure Match (RelatedPinFeed)</option>
                    <option value="personalized">Personalized Graph (RelatedModules)</option>
                    <option value="both">Dual Merge (SEO + Personalized)</option>
                  </select>
                </div>
              </div>

              <!-- Taxonomy Refresh Cadence Override -->
              <div class="p-4 pae-panel space-y-2.5">
                <div class="flex items-center justify-between flex-wrap gap-2">
                  <div class="flex items-center gap-2 flex-wrap">
                    <label for="room5-taxonomy-cadence" class="text-xs font-semibold pae-text flex items-center gap-1.5">
                      <i data-lucide="network" class="w-3.5 h-3.5 text-slate-500" aria-hidden="true"></i>
                      <span>Taxonomy Refresh Cadence</span>
                    </label>
                    <span class="${INHERIT_BADGE}" x-text="isTaxonomyRefreshInherited() ? 'Inherited from /settings' : 'Custom Override'"></span>
                    <button type="button" x-show="!isTaxonomyRefreshInherited()" @click="resetTaxonomyRefreshToWorkspace()" class="text-[10px] font-semibold pae-text underline cursor-pointer">Reset</button>
                  </div>
                  <span class="text-xs pae-num font-bold pae-text" x-text="formatTaxonomyRefreshLabel(getEffectiveTaxonomyRefreshDays())"></span>
                </div>
                <select id="room5-taxonomy-cadence" x-model="folderSettings.taxonomy_refresh_mode" class="pae-input w-full px-2.5 py-1.5 rounded-lg font-mono cursor-pointer">
                  <option value="" x-text="'Inherit Workspace Default (' + formatTaxonomyRefreshLabel(workspaceSettingsDefaults.default_taxonomy_refresh_days) + ')'"></option>
                  <option value="0">Manual only (0d)</option>
                  <option value="7">Every 7 days (7d)</option>
                  <option value="14">Every 14 days (14d)</option>
                  <option value="30">Every 30 days (30d)</option>
                </select>
                <div class="text-[10px] pae-num pae-muted" x-text="'Last taxonomy sync: ' + formatScheduleTimestamp(activeFolder?.taxonomy_last_synced_at, 'Not synced yet')"></div>

                <div class="pt-3 border-t pae-border space-y-2">
                  <div class="flex items-center justify-between flex-wrap gap-2">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span id="room5-scope-related-label" class="text-xs font-medium text-slate-700 dark:text-slate-300">Include Related Pins in Scope</span>
                      <span class="${INHERIT_BADGE}" x-text="isTaxonomyScopeIncludeRelatedInherited() ? 'Inherited from /settings' : 'Custom Override'"></span>
                      <button type="button" x-show="!isTaxonomyScopeIncludeRelatedInherited()" @click="setTaxonomyScopeIncludeRelatedMode('inherit')" class="text-[10px] font-semibold pae-text underline cursor-pointer">Reset</button>
                    </div>
                    <span class="px-2 py-0.5 rounded text-[10px] pae-num font-semibold border" :class="getEffectiveTaxonomyScopeIncludeRelated() ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-400 dark:border-emerald-800' : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700'" x-text="getEffectiveTaxonomyScopeIncludeRelated() ? 'Effective: ON' : 'Effective: OFF'"></span>
                  </div>
                  <p class="text-[11px] pae-muted">Include Related Pin Graph discoveries in campaign pin membership and visual taxonomy rollups.</p>
                  <div role="radiogroup" aria-labelledby="room5-scope-related-label" class="grid grid-cols-3 gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border pae-border">
                    <button type="button" role="radio" :aria-checked="folderSettings.taxonomy_scope_include_related_mode === 'inherit' ? 'true' : 'false'" @click="setTaxonomyScopeIncludeRelatedMode('inherit')" class="px-2.5 py-1.5 rounded-lg text-[11px] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" :class="radioBtnCls(folderSettings.taxonomy_scope_include_related_mode === 'inherit')" x-text="'Inherit (' + (workspaceSettingsDefaults.taxonomy_scope_include_related !== false ? 'ON' : 'OFF') + ')'"></button>
                    <button type="button" role="radio" :aria-checked="folderSettings.taxonomy_scope_include_related_mode === 'on' ? 'true' : 'false'" @click="setTaxonomyScopeIncludeRelatedMode('on')" class="px-2.5 py-1.5 rounded-lg text-[11px] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" :class="radioBtnCls(folderSettings.taxonomy_scope_include_related_mode === 'on')">Force ON</button>
                    <button type="button" role="radio" :aria-checked="folderSettings.taxonomy_scope_include_related_mode === 'off' ? 'true' : 'false'" @click="setTaxonomyScopeIncludeRelatedMode('off')" class="px-2.5 py-1.5 rounded-lg text-[11px] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400" :class="radioBtnCls(folderSettings.taxonomy_scope_include_related_mode === 'off')">Force OFF</button>
                  </div>
                </div>
              </div>
            </div>

            <!-- Right Column: Smart Bulk Pin Pruning -->
            <div class="space-y-4">
              <h4 class="text-xs font-bold uppercase tracking-wider pae-muted font-mono">Smart Bulk Pin Pruning</h4>

              <div class="p-4 pae-panel space-y-3">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-xs font-semibold pae-text">Prune Low-Traction Pins</span>
                  <span class="text-[10px] font-mono pae-muted">Preserves unhydrated pins</span>
                </div>
                <p class="text-[11px] pae-muted">Dry-run preview before removing stale pins from this campaign.</p>

                <div>
                  <label for="room5-prune-scope" class="text-[10px] uppercase font-mono pae-muted">Target Scope</label>
                  <select id="room5-prune-scope" x-model="pruneForm.scope" @change="invalidatePrunePreview()" class="pae-input w-full mt-1 px-2.5 py-1.5 rounded-lg font-mono cursor-pointer">
                    <option value="displaced">Displaced Vault Pins</option>
                    <option value="all">All Cluster Pins (Active + Vault)</option>
                    <option value="active">Active SERP Only</option>
                  </select>
                </div>

                <div class="grid grid-cols-2 gap-2.5 text-xs">
                  <div><label for="room5-prune-min-age" class="text-[10px] uppercase font-mono pae-muted">Min Pin Age (&gt;= 30d)</label><input id="room5-prune-min-age" type="number" x-model="pruneForm.min_pin_age_days" @input="invalidatePrunePreview()" min="30" placeholder="30" class="${PRUNE_NUM}"></div>
                  <div><label for="room5-prune-max-saves" class="text-[10px] uppercase font-mono pae-muted">Max Saves</label><input id="room5-prune-max-saves" type="number" x-model="pruneForm.max_saves" @input="invalidatePrunePreview()" min="0" placeholder="5" class="${PRUNE_NUM}"></div>
                  <div><label for="room5-prune-min-folder-age" class="text-[10px] uppercase font-mono pae-muted">Min Days in Campaign</label><input id="room5-prune-min-folder-age" type="number" x-model="pruneForm.min_folder_age_days" @input="invalidatePrunePreview()" min="0" placeholder="Any" class="${PRUNE_NUM}"></div>
                  <div><label for="room5-prune-max-repins" class="text-[10px] uppercase font-mono pae-muted">Max Repins</label><input id="room5-prune-max-repins" type="number" x-model="pruneForm.max_repins" @input="invalidatePrunePreview()" min="0" placeholder="Any" class="${PRUNE_NUM}"></div>
                  <div class="col-span-2"><label for="room5-prune-max-velocity" class="text-[10px] uppercase font-mono pae-muted">Max Daily Velocity (saves/day)</label><input id="room5-prune-max-velocity" type="number" x-model="pruneForm.max_daily_velocity" @input="invalidatePrunePreview()" min="0" step="0.5" placeholder="0" class="${PRUNE_NUM}"></div>
                </div>

                <label for="room5-prune-skip-rising" class="flex items-center justify-between text-xs text-slate-700 dark:text-slate-300 cursor-pointer pt-0.5">
                  <span>Skip pins with 24h velocity &gt; 0</span>
                  <input id="room5-prune-skip-rising" type="checkbox" x-model="pruneForm.skip_rising_velocity" @change="invalidatePrunePreview()" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400">
                </label>

                <template x-if="(activeFolder?.items || []).length > 0">
                  <div class="space-y-1.5 pt-1">
                    <div class="flex items-center justify-between text-[10px] font-mono uppercase pae-muted">
                      <span x-text="pruneForm.keyword_ids.length ? ('Keywords (' + pruneForm.keyword_ids.length + ' selected)') : ('Keywords (All ' + activeFolder.items.length + ')')"></span>
                      <button type="button" x-show="pruneForm.keyword_ids.length > 0" @click="pruneForm.keyword_ids = []; invalidatePrunePreview()" class="underline text-slate-700 dark:text-slate-300 cursor-pointer">All</button>
                    </div>
                    <div class="flex flex-wrap gap-1 max-h-20 overflow-y-auto p-1.5 rounded-lg bg-white dark:bg-slate-900 border pae-border">
                      <template x-for="kw in activeFolder.items" :key="kw.keyword_id || kw.id">
                        <button type="button" @click="togglePruneKeywordId(kw.keyword_id || kw.id)" :aria-pressed="pruneForm.keyword_ids.includes(Number(kw.keyword_id || kw.id)) ? 'true' : 'false'" class="px-2 py-0.5 rounded text-[10px] font-mono transition cursor-pointer border" :class="pruneForm.keyword_ids.includes(Number(kw.keyword_id || kw.id)) ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-800'" x-text="decodeText(kw.keyword)"></button>
                      </template>
                    </div>
                  </div>
                </template>

                <div x-show="prunePreviewResult" x-cloak class="p-2.5 rounded-lg bg-white dark:bg-slate-900 border pae-border text-xs font-mono space-y-2">
                  <div class="grid grid-cols-2 gap-2 text-slate-700 dark:text-slate-300">
                    <div class="flex items-center justify-between gap-1">
                      <span>Pins affected:</span>
                      <span class="font-bold tabular-nums pae-text" x-text="prunePreviewResult?.pins_affected ?? prunePreviewResult?.candidates_count ?? prunePreviewResult?.matched_count ?? 0"></span>
                    </div>
                    <div class="flex items-center justify-between gap-1">
                      <span>Daily Pidgets saved:</span>
                      <span class="font-bold tabular-nums text-emerald-700 dark:text-emerald-400" x-text="formatNumber(prunePreviewResult?.daily_pidgets_calls_saved ?? prunePreviewResult?.pins_affected ?? prunePreviewResult?.candidates_count ?? 0) + '/d'"></span>
                    </div>
                  </div>
                  <template x-if="(prunePreviewResult?.sample_pins || []).length > 0">
                    <div class="border-t pae-border pt-2 max-h-36 overflow-y-auto space-y-1 text-[11px]">
                      <template x-for="sp in (prunePreviewResult?.sample_pins || []).slice(0, 15)" :key="sp.keyword_id + ':' + sp.pin_id">
                        <div class="flex items-center justify-between gap-2 py-0.5">
                          <a :href="pinHref(sp.pin_id)" class="truncate pae-text hover:underline font-sans" x-text="decodeText(sp.title || ('Pin #' + sp.pin_id))"></a>
                          <span class="shrink-0 tabular-nums text-[10px] pae-muted" x-text="(sp.save_count ?? '—') + 's · ' + (sp.repin_count ?? '—') + 'r'"></span>
                        </div>
                      </template>
                    </div>
                  </template>
                </div>

                <div class="flex items-center gap-2 pt-1">
                  <button type="button" @click="runPrunePreview()" :disabled="pruningLoading" class="pae-btn flex-1 py-2 px-3 rounded-lg disabled:opacity-50"><span x-text="pruningLoading ? 'Inspecting...' : 'Preview (Dry-Run)'"></span></button>
                  <button type="button" @click="executePrune()" :disabled="pruningLoading || !(prunePreviewResult?.candidates_count || prunePreviewResult?.matched_count)" class="pae-btn-pri flex-1 py-2 px-3 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed" x-text="pruningLoading ? 'Pruning...' : ('Prune ' + (prunePreviewResult?.candidates_count ?? prunePreviewResult?.matched_count ?? 0) + ' Pins')"></button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>`;
}
