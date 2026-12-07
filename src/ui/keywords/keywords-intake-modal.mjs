/**
 * Single Modular Keyword Intake Modal (src/ui/keywords/keywords-intake-modal.mjs)
 *
 * Bound to POST /api/keywords/intake with:
 * - Seed/batch textarea + 4-source expansion preview/grid (Trends, Interests/Pivots,
 *   BaseSearch rankedGuides, AdvancedTypeahead + stored /api/keywords/expansions routing)
 * - Smart Compound <-> Raw Capsule segmented toggle
 * - 2 tracking mode cards (Newborn Hunt Only vs Newborn + Track Top 25 SERP Daily with 10/25/30/50 presets)
 * - Surface checkboxes (Search, Idea Page, Boards ON by default; Related Pins & Home Feed OFF)
 * - Live Auto-Trigger Related Pins 1-click checkbox + status readout
 * - Destination campaign selector
 */
export function getKeywordsIntakeModalHtml() {
  return `      <!-- SINGLE MODULAR KEYWORD INTAKE MODAL -->
      <div x-show="isIntakeModalOpen" @keydown.escape.window="closeIntakeModal()" x-cloak class="fixed inset-0 z-50 flex items-center justify-center p-4">
        <div class="fixed inset-0 bg-slate-950/60 backdrop-blur-xs" @click="closeIntakeModal()"></div>

        <div class="relative z-10 w-full max-w-3xl max-h-[90vh] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden"
             role="dialog" aria-modal="true" aria-label="Modular Keyword Intake">

          <!-- Modal Header -->
          <div class="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 bg-slate-50 dark:bg-slate-950 shrink-0">
            <div class="flex items-center gap-3 min-w-0">
              <div class="w-9 h-9 rounded-xl bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900 flex items-center justify-center shrink-0">
                <i data-lucide="plus-circle" class="w-4 h-4"></i>
              </div>
              <div class="min-w-0">
                <h3 class="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">Modular Keyword Intake</h3>
                <p class="text-[11px] text-slate-500 dark:text-slate-400 truncate">Expand seeds across 4 sources, choose tracking cadence, and dispatch via background fleet.</p>
              </div>
            </div>
            <button type="button" @click="closeIntakeModal()" aria-label="Close Keyword Intake modal" class="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/60 dark:hover:bg-slate-800 cursor-pointer">
              <i data-lucide="x" class="w-4 h-4"></i>
            </button>
          </div>

          <!-- Modal Body -->
          <div class="p-6 overflow-y-auto space-y-5 text-xs">

            <!-- 1. Seed / Batch Textarea + Destination Campaign & Country -->
            <div class="space-y-3">
              <div class="flex items-center justify-between gap-2 flex-wrap">
                <label for="intake-keywords-textarea" class="text-[11px] font-mono uppercase tracking-wider font-semibold text-slate-600 dark:text-slate-400">Seed Keywords (One per line or comma-separated)</label>
                <span class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400" x-text="getParsedIntakeKeywords().length + ' keyword(s) queued'"></span>
              </div>
              <textarea id="intake-keywords-textarea"
                        x-model="intakeForm.keywordsText"
                        rows="3"
                        placeholder="e.g. high protein breakfast&#10;crockpot chicken dinner&#10;minimalist bedroom ideas"
                        class="w-full p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:border-slate-400"></textarea>

              <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <div class="flex items-center justify-between gap-2 mb-1">
                    <label for="intake-folder-select" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400">Destination Campaign</label>
                    <button type="button" @click="openCreateFolderModal()" class="text-[10px] font-semibold text-slate-700 dark:text-slate-300 hover:underline cursor-pointer">+ New</button>
                  </div>
                  <select id="intake-folder-select" x-model="intakeForm.folder_id" class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-slate-100 cursor-pointer">
                    <option value="">Workspace Default Campaign</option>
                    <template x-for="f in folders" :key="f.id">
                      <option :value="String(f.id)" x-text="decodeText(f.name) + ' (#' + f.id + ')'"></option>
                    </template>
                  </select>
                </div>

                <div>
                  <label for="intake-country-select" class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Trends Country</label>
                  <select id="intake-country-select" x-model="intakeForm.country" class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-mono text-slate-900 dark:text-slate-100 cursor-pointer">
                    <option value="US">US — United States</option>
                    <option value="GB">GB — United Kingdom</option>
                    <option value="CA">CA — Canada</option>
                    <option value="AU">AU — Australia</option>
                    <option value="DE">DE — Germany</option>
                    <option value="FR">FR — France</option>
                    <option value="ES">ES — Spain</option>
                    <option value="IT">IT — Italy</option>
                    <option value="BR">BR — Brazil</option>
                    <option value="MX">MX — Mexico</option>
                  </select>
                </div>

                <div>
                  <span class="text-[10px] font-mono uppercase text-slate-500 dark:text-slate-400 block mb-1">Capsule Query Mode</span>
                  <div class="grid grid-cols-2 p-0.5 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                    <button type="button" @click="setIntakeCapsuleMode('smart_compound')"
                            class="py-1.5 px-2 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer"
                            :class="intakeForm.capsule_mode === 'smart_compound' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                      Smart Compound
                    </button>
                    <button type="button" @click="setIntakeCapsuleMode('raw_capsule')"
                            class="py-1.5 px-2 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer"
                            :class="intakeForm.capsule_mode === 'raw_capsule' ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900' : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'">
                      Raw Capsule
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <!-- 2. 4-Source Expansion Preview & Routing Grid -->
            <div class="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 space-y-3">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <div class="flex items-center gap-2">
                    <span class="text-xs font-bold text-slate-900 dark:text-slate-100">4-Source Keyword Expansion Preview</span>
                    <span class="text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400"
                          x-text="intakeExpansionCandidates.length + ' suggestions'"></span>
                  </div>
                  <p class="text-[11px] text-slate-500 dark:text-slate-400">Trends + Interests/Pivots + BaseSearch Ranked Guides + Typeahead</p>
                </div>

                <div class="flex items-center gap-2">
                  <button type="button" @click="refreshIntakeTrends()" :disabled="intakeExpansionLoading || !getParsedIntakeKeywords().length"
                          class="px-2.5 py-1.5 rounded-lg bg-white hover:bg-slate-100 dark:bg-slate-900 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 text-[11px] font-medium disabled:opacity-50 cursor-pointer">
                    Refresh Trends
                  </button>
                  <button type="button" @click="previewIntakeExpansions()" :disabled="intakeExpansionLoading || !getParsedIntakeKeywords().length"
                          class="px-3 py-1.5 rounded-lg bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white text-[11px] font-semibold disabled:opacity-50 cursor-pointer inline-flex items-center gap-1.5">
                    <i data-lucide="sparkles" class="w-3 h-3" :class="intakeExpansionLoading ? 'animate-spin' : ''"></i>
                    <span x-text="intakeExpansionLoading ? 'Expanding...' : 'Preview 4 Sources'"></span>
                  </button>
                </div>
              </div>

              <!-- Expansion Source Filter Tabs -->
              <div class="flex items-center justify-between flex-wrap gap-2">
                <div class="flex items-center gap-1 flex-wrap font-mono text-[10px]">
                  <template x-for="src in [{k:'all', l:'All'}, {k:'trends', l:'Trends'}, {k:'interests', l:'Interests & Pivots'}, {k:'guides', l:'Ranked Guides'}, {k:'typeahead', l:'Typeahead'}]" :key="src.k">
                    <button type="button" @click="intakeExpansionSourceTab = src.k"
                            class="px-2 py-1 rounded-md border transition-colors cursor-pointer"
                            :class="intakeExpansionSourceTab === src.k ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100 font-semibold' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-800'"
                            x-text="src.l + ' (' + getIntakeExpansionCountBySource(src.k) + ')'"></button>
                  </template>
                </div>
                <label class="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-400 cursor-pointer">
                  <input type="checkbox" x-model="intakeForm.run_expansion" class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400">
                  <span>Run fleet 4-source expansion on submit</span>
                </label>
              </div>

              <!-- 4-Source Suggestions Grid -->
              <template x-if="getFilteredIntakeExpansions().length > 0">
                <div class="max-h-44 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1">
                  <template x-for="exp in getFilteredIntakeExpansions()" :key="exp.key">
                    <div class="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
                      <label class="flex items-center gap-2 min-w-0 cursor-pointer flex-1">
                        <input type="checkbox"
                               :checked="isIntakeExpansionSelected(exp.term)"
                               @change="toggleExpansionCandidate(exp.term)"
                               class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400 shrink-0">
                        <span class="truncate text-slate-800 dark:text-slate-200 font-medium" x-text="decodeText(exp.term)"></span>
                      </label>
                      <div class="flex items-center gap-1 shrink-0 font-mono tabular-nums text-[9px]">
                        <span class="px-1.5 py-0.25 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700" x-text="exp.sourceLabel"></span>
                        <template x-if="exp.id">
                          <button type="button" @click="routeExpansionIds([exp.id], 'dismissed')" aria-label="Dismiss expansion" class="p-0.5 text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer" title="Dismiss saved expansion">
                            <i data-lucide="x" class="w-3 h-3"></i>
                          </button>
                        </template>
                      </div>
                    </div>
                  </template>
                </div>
              </template>

              <template x-if="getFilteredIntakeExpansions().length === 0 && !intakeExpansionLoading">
                <p class="text-[11px] text-slate-500 dark:text-slate-400 py-2">Enter a seed keyword above and click "Preview 4 Sources" to fetch live Pinterest Trends, uncapped Interests/Pivots, Ranked Guides, and Typeahead suggestions.</p>
              </template>
            </div>

            <!-- 3. Two Tracking Mode Cards -->
            <div class="space-y-2.5">
              <span class="text-[11px] font-mono uppercase tracking-wider font-semibold text-slate-600 dark:text-slate-400 block">Tracking Mode</span>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button type="button" @click="setIntakeTrackingMode('newborn_only')"
                        class="p-4 rounded-xl border text-left transition-colors cursor-pointer space-y-1.5"
                        :class="intakeForm.trackingMode === 'newborn_only' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-800 hover:border-slate-400'">
                  <div class="flex items-center justify-between">
                    <span class="text-xs font-bold">Newborn Hunt Only</span>
                    <span class="text-[10px] font-mono uppercase opacity-75">Lightweight</span>
                  </div>
                  <p class="text-[11px] opacity-80">Stages fresh high-traction pins into Newborn Inbox without daily SERP rank tracking.</p>
                </button>

                <button type="button" @click="setIntakeTrackingMode('newborn_and_serp')"
                        class="p-4 rounded-xl border text-left transition-colors cursor-pointer space-y-1.5"
                        :class="intakeForm.trackingMode === 'newborn_and_serp' ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-800 hover:border-slate-400'">
                  <div class="flex items-center justify-between">
                    <span class="text-xs font-bold" x-text="'Newborn + Track Top ' + intakeForm.serp_top_n + ' SERP Daily'">Newborn + Track Top 25 SERP Daily</span>
                    <span class="text-[10px] font-mono uppercase opacity-75">Full Radar</span>
                  </div>
                  <p class="text-[11px] opacity-80">Runs newborn discovery and monitors Top-N SERP rankings &amp; daily save velocity.</p>
                </button>
              </div>

              <!-- Top-N Presets (10 / 25 / 30 / 50) -->
              <div x-show="intakeForm.trackingMode === 'newborn_and_serp'" class="flex items-center justify-between flex-wrap gap-2 p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                <span class="text-[11px] font-mono text-slate-600 dark:text-slate-400">Daily SERP Top-N Quota (5–100):</span>
                <div class="flex items-center gap-1.5 flex-wrap">
                  <template x-for="preset in [10, 25, 30, 50]" :key="preset">
                    <button type="button" @click="setIntakeSerpTopN(preset)"
                            class="px-2.5 py-1 rounded-lg text-[11px] font-mono tabular-nums font-semibold border cursor-pointer transition-colors"
                            :class="Number(intakeForm.serp_top_n) === preset ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900 dark:border-slate-100' : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800'"
                            x-text="'Top ' + preset"></button>
                  </template>
                  <input type="number" min="5" max="100" x-model.number="intakeForm.serp_top_n" aria-label="Custom SERP Top-N"
                         class="w-16 px-2 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-mono tabular-nums text-right text-slate-900 dark:text-slate-100">
                </div>
              </div>
            </div>

            <!-- 4. Discovery Surface Checkboxes + Live Auto-Trigger Related Pins -->
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div class="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 space-y-2.5">
                <span class="text-[11px] font-mono uppercase tracking-wider font-semibold text-slate-600 dark:text-slate-400 block">Discovery Surfaces</span>
                <div class="grid grid-cols-2 gap-2">
                  <template x-for="sf in [{k:'search', l:'Search'}, {k:'idea_page', l:'Idea Page'}, {k:'boards', l:'Boards'}, {k:'related_pins', l:'Related Pins'}, {k:'home_feed', l:'Home Feed'}]" :key="sf.k">
                    <label class="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                      <input type="checkbox"
                             :checked="Boolean(intakeForm.surfaces[sf.k])"
                             @change="toggleIntakeSurface(sf.k)"
                             class="rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400">
                      <span x-text="sf.l"></span>
                    </label>
                  </template>
                </div>
              </div>

              <div class="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex flex-col justify-between gap-2.5">
                <label for="intake-auto-related" class="flex items-start justify-between gap-3 cursor-pointer">
                  <div>
                    <span class="text-xs font-semibold text-slate-900 dark:text-slate-100 block">Auto-Trigger Related Pins</span>
                    <span class="text-[11px] text-slate-500 dark:text-slate-400">Expand qualifying SERP &amp; newborn pins into the Related Pins graph.</span>
                  </div>
                  <input id="intake-auto-related" type="checkbox" x-model="intakeForm.enable_related_pins" class="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-slate-900 focus:ring-slate-400 cursor-pointer">
                </label>
                <div class="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
                  <span x-text="intakeForm.enable_related_pins ? ('Active · Min ' + (appSettings.pin_graph_rules?.min_repins ?? 200) + ' repins · ' + (appSettings.pin_graph_rules?.max_pages ?? 20) + 'p') : 'Disabled for this intake batch'"></span>
                  <a href="/settings" class="underline text-slate-900 dark:text-slate-100">Rules</a>
                </div>
              </div>
            </div>

          </div>

          <!-- Modal Footer -->
          <div class="px-6 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex items-center justify-between gap-3 shrink-0">
            <span class="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">Execution: Background Fleet</span>
            <div class="flex items-center gap-2">
              <button type="button" @click="closeIntakeModal()" class="px-4 py-2 rounded-xl text-xs font-medium bg-white hover:bg-slate-100 dark:bg-slate-900 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 cursor-pointer">
                Cancel
              </button>
              <button type="button" @click="submitKeywordIntake()" :disabled="intakeSubmitting || !getParsedIntakeKeywords().length"
                      class="px-5 py-2 rounded-xl text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white disabled:opacity-50 transition-colors cursor-pointer inline-flex items-center gap-1.5">
                <i data-lucide="send" class="w-3.5 h-3.5" :class="intakeSubmitting ? 'animate-pulse' : ''"></i>
                <span x-text="intakeSubmitting ? 'Submitting Intake...' : ('Launch Intake (' + getParsedIntakeKeywords().length + ')')"></span>
              </button>
            </div>
          </div>

        </div>
      </div>`;
}
