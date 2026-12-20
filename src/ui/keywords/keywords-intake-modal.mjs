/**
 * Single Modular Keyword Intake Modal (src/ui/keywords/keywords-intake-modal.mjs)
 */
import { renderIcon } from '../shared/pae-icon.mjs';

const CLOSE_BTN = 'inline-flex items-center justify-center w-7 h-7 rounded-lg kw-ico focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-400';

export function getKeywordsIntakeModalHtml() {
  return `<div x-show="isIntakeModalOpen" @keydown.escape.window="closeIntakeModal()" x-cloak class="fixed inset-0 z-50 flex items-center justify-center p-4">
        <div class="fixed inset-0 bg-slate-950/60 backdrop-blur-xs" @click="closeIntakeModal()"></div>
        <div class="relative z-10 w-full max-w-3xl max-h-[90vh] kw-s rounded-2xl shadow-2xl flex flex-col overflow-hidden" role="dialog" aria-modal="true" aria-label="Modular Keyword Intake">
          <div class="px-6 py-4 border-b kw-b flex items-center justify-between gap-3 kw-w shrink-0">
            <div class="flex items-center gap-3 min-w-0">
              <div class="w-9 h-9 rounded-xl kw-pri flex items-center justify-center shrink-0 pointer-events-none">${renderIcon('plus-circle', 'w-4 h-4')}</div>
              <div class="min-w-0">
                <h3 class="text-sm font-bold kw-i truncate">Modular Keyword Intake</h3>
                <p class="text-[11px] kw-m truncate" x-text="appSettings.execution_mode === 'direct' ? 'Expand seeds across 4 sources and run direct SERP or Newborn discovery.' : 'Expand seeds across 4 sources and dispatch via background fleet.'">Expand seeds across 4 sources and dispatch via background fleet.</p>
              </div>
            </div>
            <button type="button" @click="closeIntakeModal()" :disabled="intakeSubmitting" aria-label="Close Keyword Intake modal" class="${CLOSE_BTN} disabled:opacity-50">${renderIcon('x', 'w-4 h-4')}</button>
          </div>
          <div class="p-6 overflow-y-auto space-y-5 text-xs">
            <div class="space-y-3">
              <div class="flex items-center justify-between gap-2 flex-wrap">
                <label for="intake-keywords-textarea" class="text-[11px] kw-n uppercase tracking-wider font-semibold kw-m">Seed Keywords (One per line or comma-separated)</label>
                <div class="flex items-center gap-2">
                  <template x-if="getParsedIntakeKeywords().length > 500">
                    <span class="px-1.5 py-0.5 rounded text-[10px] kw-n font-semibold kw-amb">Max 500 per batch</span>
                  </template>
                  <span class="text-[11px] kw-n kw-m" x-text="getParsedIntakeKeywords().length + ' keyword(s) queued'"></span>
                </div>
              </div>
              <textarea id="intake-keywords-textarea" x-model="intakeForm.keywordsText" rows="3" placeholder="e.g. high protein breakfast&#10;crockpot chicken dinner&#10;minimalist bedroom ideas" class="w-full p-3 rounded-xl kw-inp kw-n text-xs placeholder-slate-400 kw-rf"></textarea>

              <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <div class="flex items-center justify-between gap-2 mb-1">
                    <label for="intake-folder-select" class="text-[10px] kw-n uppercase kw-m">Destination Campaign</label>
                    <button type="button" @click="openCreateFolderModal()" class="text-[10px] font-semibold kw-t hover:underline cursor-pointer kw-rf">+ New</button>
                  </div>
                  <select id="intake-folder-select" x-model="intakeForm.folder_id" @change="onIntakeFolderChange()" class="w-full px-3 py-2 rounded-xl kw-inp text-xs cursor-pointer kw-rf">
                    <template x-if="!folders || folders.length === 0"><option value="">Create a campaign (+ New)…</option></template>
                    <template x-for="f in folders" :key="f.id"><option :value="String(f.id)" x-text="decodeText(f.name) + ' (#' + f.id + ')'"></option></template>
                  </select>
                </div>
                <div>
                  <label for="intake-country-select" class="text-[10px] kw-n uppercase kw-m block mb-1">Trends Country</label>
                  <select id="intake-country-select" x-model="intakeForm.country" class="w-full px-3 py-2 rounded-xl kw-inp text-xs kw-n cursor-pointer kw-rf">
                    <option value="US">US — United States</option><option value="GB">GB — United Kingdom</option><option value="CA">CA — Canada</option><option value="AU">AU — Australia</option><option value="DE">DE — Germany</option><option value="FR">FR — France</option><option value="ES">ES — Spain</option><option value="IT">IT — Italy</option><option value="BR">BR — Brazil</option><option value="MX">MX — Mexico</option>
                  </select>
                </div>
                <div>
                  <span class="text-[10px] kw-n uppercase kw-m block mb-1">Capsule Query Mode</span>
                  <div class="grid grid-cols-2 p-0.5 rounded-xl kw-w">
                    <button type="button" @click="setIntakeCapsuleMode('smart_compound')" class="py-1.5 px-2 rounded-lg text-[11px] font-semibold cursor-pointer kw-rf" :class="intakeForm.capsule_mode === 'smart_compound' ? 'kw-pri' : 'kw-m'">Smart Compound</button>
                    <button type="button" @click="setIntakeCapsuleMode('raw_capsule')" class="py-1.5 px-2 rounded-lg text-[11px] font-semibold cursor-pointer kw-rf" :class="intakeForm.capsule_mode === 'raw_capsule' ? 'kw-pri' : 'kw-m'">Raw Capsule</button>
                  </div>
                </div>
              </div>
            </div>

            <div class="p-4 rounded-xl kw-w space-y-3">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <div class="flex items-center gap-2">
                    <span class="text-xs font-bold kw-i">4-Source Keyword Expansion Preview</span>
                    <span class="text-[10px] kw-n px-1.5 py-0.5 rounded kw-s kw-m" x-text="intakeExpansionCandidates.length + ' suggestions'"></span>
                  </div>
                  <p class="text-[11px] kw-m" x-text="getParsedIntakeKeywords().length > 1 ? ('Trends + Interests/Pivots + Ranked Guides + Typeahead (previewing primary seed: ' + getParsedIntakeKeywords()[0] + ')') : 'Trends + Interests/Pivots + BaseSearch Ranked Guides + Typeahead'">Trends + Interests/Pivots + BaseSearch Ranked Guides + Typeahead</p>
                </div>
                <div class="flex items-center gap-2">
                  <button type="button" @click="refreshIntakeTrends()" :disabled="intakeExpansionLoading || !getParsedIntakeKeywords().length" class="px-2.5 py-1.5 rounded-lg kw-btn text-[11px] font-medium disabled:opacity-50 kw-rf">Refresh Trends</button>
                  <button type="button" @click="previewIntakeExpansions()" :disabled="intakeExpansionLoading || !getParsedIntakeKeywords().length" class="px-3 py-1.5 rounded-lg kw-pri text-[11px] font-semibold disabled:opacity-50 inline-flex items-center gap-1.5 kw-rf">${renderIcon('sparkles', 'w-3 h-3', `:class="intakeExpansionLoading ? 'animate-spin' : ''"`)}<span x-text="intakeExpansionLoading ? 'Expanding...' : 'Preview 4 Sources'"></span></button>
                </div>
              </div>

              <div class="flex items-center justify-between flex-wrap gap-2">
                <div class="flex items-center gap-1 flex-wrap kw-n text-[10px]">
                  <template x-for="src in [{k:'all', l:'All'}, {k:'trends', l:'Trends'}, {k:'interests', l:'Interests & Pivots'}, {k:'guides', l:'Ranked Guides'}, {k:'typeahead', l:'Typeahead'}]" :key="src.k">
                    <button type="button" @click="intakeExpansionSourceTab = src.k" class="px-2 py-1 rounded-md cursor-pointer kw-rf" :class="intakeExpansionSourceTab === src.k ? 'kw-pri font-semibold' : 'kw-btn'" x-text="src.l + ' (' + getIntakeExpansionCountBySource(src.k) + ')'"></button>
                  </template>
                </div>
                <label class="inline-flex items-center gap-1.5 text-[11px] kw-m cursor-pointer"><input type="checkbox" x-model="intakeForm.run_expansion" @change="_intakeRunExpansionManual = true" class="rounded border-slate-300 dark:border-slate-700 text-slate-900"><span>Run fleet 4-source expansion on submit</span></label>
              </div>

              <template x-if="getFilteredIntakeExpansions().length > 0">
                <div class="max-h-44 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1">
                  <template x-for="exp in getFilteredIntakeExpansions()" :key="exp.key">
                    <div class="px-2.5 py-1.5 rounded-lg kw-s flex items-center justify-between gap-2">
                      <label class="flex items-center gap-2 min-w-0 cursor-pointer flex-1">
                        <input type="checkbox" :checked="isIntakeExpansionSelected(exp.term)" @change="toggleExpansionCandidate(exp.term)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 shrink-0">
                        <span class="truncate kw-i font-medium" :title="decodeText(exp.term)" x-text="decodeText(exp.term)"></span>
                      </label>
                      <div class="flex items-center gap-1 shrink-0 kw-n text-[9px]">
                        <span class="px-1.5 py-0.25 rounded kw-p" x-text="exp.sourceLabel"></span>
                        <template x-if="exp.id"><button type="button" @click="routeExpansionIds([exp.id], 'dismissed')" aria-label="Dismiss expansion" class="inline-flex items-center justify-center w-5 h-5 rounded kw-ico kw-rf" title="Dismiss saved expansion">${renderIcon('x', 'w-3 h-3')}</button></template>
                      </div>
                    </div>
                  </template>
                </div>
              </template>
              <template x-if="getFilteredIntakeExpansions().length === 0 && !intakeExpansionLoading"><p class="text-[11px] kw-m py-2">Enter a seed keyword above and click "Preview 4 Sources" to fetch live Pinterest Trends, uncapped Interests/Pivots, Ranked Guides, and Typeahead suggestions.</p></template>
            </div>

            <div class="space-y-2.5">
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label for="intake-extract-newborn" class="p-3.5 rounded-xl kw-w flex items-start justify-between gap-3 cursor-pointer">
                  <div class="space-y-0.5"><div class="flex items-center gap-1.5"><span class="text-xs font-bold kw-i">Extract Newborn Pins</span><span class="px-1.5 py-0.5 rounded text-[10px] kw-n kw-p" x-text="intakeForm.extract_newborn_pins ? 'ON' : 'OFF'"></span></div><p class="text-[11px] kw-m">Run Newborn discovery on default surfaces.</p></div>
                  <input id="intake-extract-newborn" type="checkbox" x-model="intakeForm.extract_newborn_pins" class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer">
                </label>
                <label for="intake-track-serp" class="p-3.5 rounded-xl kw-w flex items-start justify-between gap-3 cursor-pointer">
                  <div class="space-y-0.5"><div class="flex items-center gap-1.5"><span class="text-xs font-bold kw-i" x-text="'Track Top ' + intakeForm.serp_top_n + ' SERP Daily'">Track Top 25 SERP Daily</span><span class="px-1.5 py-0.5 rounded text-[10px] kw-n kw-p" x-text="intakeForm.trackingMode !== 'newborn_only' ? 'ON' : 'OFF'"></span></div><p class="text-[11px] kw-m">Track Top-N Dual-SERP &amp; daily velocity.</p></div>
                  <input id="intake-track-serp" type="checkbox" :checked="intakeForm.trackingMode !== 'newborn_only'" @change="toggleIntakeSerpTracking($event.target.checked)" class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer">
                </label>
              </div>
              <div x-show="intakeForm.trackingMode === 'newborn_and_serp'" class="flex items-center justify-between flex-wrap gap-2 p-3 rounded-xl kw-w">
                <span class="text-[11px] kw-n kw-m">Daily SERP Top-N Quota (5–50):</span>
                <div class="flex items-center gap-1.5 flex-wrap">
                  <template x-for="preset in [10, 25, 30, 50]" :key="preset">
                    <button type="button" @click="setIntakeSerpTopN(preset)" class="px-2.5 py-1 rounded-lg text-[11px] kw-n font-semibold cursor-pointer kw-rf" :class="Number(intakeForm.serp_top_n) === preset ? 'kw-pri' : 'kw-btn'" x-text="'Top ' + preset"></button>
                  </template>
                  <input type="number" min="5" max="50" x-model.number="intakeForm.serp_top_n" @input="onIntakeCustomSerpTopNInput()" aria-label="Custom SERP Top-N" class="w-16 px-2 py-1 rounded-lg kw-s kw-i text-xs kw-n text-right kw-rf">
                </div>
              </div>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div class="p-3.5 rounded-xl kw-w space-y-2.5" :class="intakeForm.extract_newborn_pins ? '' : 'opacity-60'">
                <span class="text-[11px] kw-n uppercase tracking-wider font-semibold kw-m block">Discovery Surfaces</span>
                <div class="grid grid-cols-2 gap-2">
                  <template x-for="sf in [{k:'search', l:'Search'}, {k:'idea_page', l:'Idea Page'}, {k:'boards', l:'Boards'}, {k:'home_feed', l:'Home Feed'}]" :key="sf.k">
                    <label class="flex items-center gap-2 text-xs kw-t cursor-pointer"><input type="checkbox" :checked="Boolean(intakeForm.surfaces[sf.k])" :disabled="!intakeForm.extract_newborn_pins" @change="toggleIntakeSurface(sf.k)" class="rounded border-slate-300 dark:border-slate-700 text-slate-900"><span x-text="sf.l"></span></label>
                  </template>
                </div>
                <template x-if="intakeForm.extract_newborn_pins && getIntakeActiveSurfacesCount() === 0">
                  <p class="text-[11px] font-medium text-amber-700 dark:text-amber-400">Select at least one discovery surface or turn off Extract Newborn Pins.</p>
                </template>
              </div>
              <div class="p-3.5 rounded-xl kw-w flex flex-col justify-between gap-2.5">
                <label for="intake-pure-guest" class="flex items-start justify-between gap-3 cursor-pointer">
                  <div>
                    <div class="flex items-center gap-1.5">
                      <span class="text-xs font-semibold kw-i">Pure Guest Discovery</span>
                      <span class="px-1.5 py-0.5 rounded text-[10px] kw-n kw-p" x-text="intakeForm.guest_only_discovery ? 'ON' : 'OFF'"></span>
                    </div>
                    <span class="text-[11px] kw-m block mt-0.5">Run Newborn discovery in Zero-Cookie Guest mode without sending your Session Cookie Vault.</span>
                  </div>
                  <input id="intake-pure-guest" type="checkbox" x-model="intakeForm.guest_only_discovery" class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 cursor-pointer">
                </label>
                <div class="pt-2 border-t kw-b flex items-center justify-between text-[11px] kw-n kw-m">
                  <span x-text="intakeForm.guest_only_discovery ? 'Zero-Cookie Guest override active' : 'Uses workspace cookie mode'"></span>
                  <a href="/settings" class="underline kw-i">Settings</a>
                </div>
              </div>
            </div>
          </div>

          <div class="px-6 py-4 border-t kw-b kw-w flex items-center justify-between gap-3 shrink-0">
            <span class="text-[11px] kw-n kw-m" x-text="appSettings.execution_mode === 'direct' ? 'Execution: Direct (VPS)' : 'Execution: Background Fleet'">Execution: Background Fleet</span>
            <div class="flex items-center gap-2">
              <button type="button" @click="closeIntakeModal()" :disabled="intakeSubmitting" class="px-4 py-2 rounded-xl text-xs font-medium kw-btn disabled:opacity-50 kw-rf">Cancel</button>
              <button type="button" @click="submitKeywordIntake()" :disabled="intakeSubmitting || !isIntakeFormSubmittable()" class="px-5 py-2 rounded-xl text-xs font-semibold kw-pri disabled:opacity-50 inline-flex items-center gap-1.5 kw-rf">${renderIcon('send', 'w-3.5 h-3.5', `:class="intakeSubmitting ? 'animate-pulse' : ''"`)}<span x-text="intakeSubmitting ? 'Submitting Intake...' : ('Launch Intake (' + getParsedIntakeKeywords().length + ')')"></span></button>
            </div>
          </div>
        </div>
      </div>`;
}
