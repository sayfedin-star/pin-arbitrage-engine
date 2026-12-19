/**
 * tests/94-pr13-track4-schema-serialization.test.mjs
 *
 * PR #13 Track 4 — Compiled Fastify Response Schema Nullability & Serialization Parity Suite.
 *
 * Uses real Fastify instances with actual imported `fast-json-stringify` response schemas and
 * `preSerialization` hooks to verify strict hook-to-wire parity (`JSON.parse(res.payload)` ===
 * pre-serialized handler object) across:
 * 1. `PIN_DOSSIER_200_SCHEMA` — 10 hardened nullable fields (creative metadata/URLs, creator
 *    watchlist status, related-pins seed status & launch URL, dominant category max_search_volume).
 * 2. `CREATOR_DETAIL_200_SCHEMA` — all 6 creator detail `domains[]` breakdown properties,
 *    preserving honest Day-1 `daily_saves_velocity: null` without `0` or `false` coercion.
 * 3. `WORKSPACE_SETTINGS_200_SCHEMA` — nullable `['object', 'null']` extraction surface targets
 *    (`search`, `boards`, `idea_page`, `home_feed`, `related_pins`) with zero `{}` coercion,
 *    zero valid-property stripping, and intact zero-secret-leak allowlisting.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

import { PIN_DOSSIER_200_SCHEMA } from '../src/routes/schemas/pin-dossier-schema.mjs';
import { CREATOR_DETAIL_200_SCHEMA } from '../src/routes/schemas/creator-detail-schema.mjs';
import {
  HEALTH_RESPONSE_200_SCHEMA,
  WORKSPACES_LIST_200_SCHEMA,
  WORKSPACE_SETTINGS_200_SCHEMA,
  WATCHLIST_GET_200_SCHEMA,
  FOLDER_DETAIL_200_SCHEMA
} from '../src/routes/schemas/hot-responses.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { formatCreatorDetailDomains } from '../src/modules/creators/creator-detail-domains.mjs';
import { buildEnrichedWorkspaceSettingsResponse } from '../src/routes/workspaces-settings-payload.mjs';

function createParityApp(routes) {
  const app = Fastify();
  const captured = new Map();
  app.addHook('preSerialization', async (request, _reply, payload) => {
    captured.set(request.url, structuredClone(payload));
    return payload;
  });
  for (const { url, schema, handler } of routes) {
    app.get(url, { schema: { response: { 200: schema } } }, handler);
  }
  return {
    app,
    async injectParity(url) {
      const res = await app.inject({ method: 'GET', url });
      return {
        statusCode: res.statusCode,
        rawPayload: res.payload,
        preSerialized: captured.get(url),
        wire: JSON.parse(res.payload)
      };
    }
  };
}

describe('94. PR #13 Track 4 — PIN_DOSSIER_200_SCHEMA Nullability & Hook-to-Wire Parity (10 Fields)', () => {
  it('declares nullable union types on all hardened pin dossier fields while preserving additionalProperties: true', () => {
    const creativeProps = PIN_DOSSIER_200_SCHEMA.properties.creative.properties;
    const dualProps = PIN_DOSSIER_200_SCHEMA.properties.dual_serp.properties;
    const creatorProps = PIN_DOSSIER_200_SCHEMA.properties.creator_summary.properties;
    const relatedProps = PIN_DOSSIER_200_SCHEMA.properties.related_pins.properties;

    assert.equal(PIN_DOSSIER_200_SCHEMA.additionalProperties, true);
    assert.equal(PIN_DOSSIER_200_SCHEMA.properties.creative.additionalProperties, true);
    assert.equal(PIN_DOSSIER_200_SCHEMA.properties.seo.additionalProperties, true);
    assert.equal(PIN_DOSSIER_200_SCHEMA.properties.dual_serp.additionalProperties, true);
    assert.equal(PIN_DOSSIER_200_SCHEMA.properties.creator_summary.additionalProperties, true);
    assert.equal(PIN_DOSSIER_200_SCHEMA.properties.related_pins.additionalProperties, true);

    for (const key of ['title', 'description', 'alt_text', 'destination_url', 'image_url', 'board_name']) {
      assert.deepStrictEqual(creativeProps[key], { type: ['string', 'null'] }, `creative.${key} must be nullable string`);
    }
    assert.deepStrictEqual(creatorProps.watchlist_status, { type: ['string', 'null'] });
    assert.deepStrictEqual(relatedProps.seed_status, { type: ['string', 'null'] });
    assert.deepStrictEqual(relatedProps.launch_url, { type: ['string', 'null'] });
    assert.deepStrictEqual(dualProps.best_auth_rank, { type: ['integer', 'null'] });
    assert.deepStrictEqual(dualProps.best_guest_rank, { type: ['integer', 'null'] });
    assert.equal(dualProps.daily_serp_history.type, 'array');
    assert.equal(dualProps.popular_pins_history.type, 'array');
    assert.equal(dualProps.popular_pins_keywords.type, 'array');
    assert.equal('dominant_category_trees' in (PIN_DOSSIER_200_SCHEMA.properties.seo.properties || {}), false);
  });

  it('preserves strict null (0 empty-string/zero/false coercion) on partial dossiers and exact values on populated & builder dossiers', async () => {
    const partialDossier = {
      success: true,
      pin_id: '900000000101',
      focused_keyword_id: null,
      watchlist: { is_watchlisted: false, item_id: null },
      creative: {
        title: null, description: null, alt_text: null, destination_url: null, tracked_link: null,
        clean_domain: null, is_linkless: true, domain_display: null, image_url: null, dominant_color: null,
        board_id: null, board_name: null, board_url: null, save_count: null, daily_save_velocity: null,
        is_day1_baseline: true, extra_dynamic_field: 'preserved-by-additionalProperties'
      },
      seo: {
        is_indexed_google: false, noindex_reason: null, canonical_url: null, seo_title: null, seo_description: null,
        category_breadcrumbs: [],
        pin_category_rows: [], related_interests: [], visual_objects: []
      },
      dual_serp: {
        best_auth_rank: null, best_guest_rank: null,
        daily_serp_history: [], popular_pins_history: [], popular_pins_keywords: []
      },
      creator_summary: {
        competitor_id: null, username: null, watchlist_status: null,
        is_watchlisted: false, is_paused: false, is_owned: false
      },
      related_pins: {
        seed_status: null, last_crawled_at: null, total_related_pins: 0, filtered_total: null,
        fresh_30d_count: null, launch_url: null, summary: null, arbitrage_summary: null, nodes: [], reverse_edges: []
      },
      campaigns: [],
      newborn_context: null
    };

    const populatedDossier = {
      success: true,
      pin_id: '900000000102',
      focused_keyword_id: 42,
      watchlist: { is_watchlisted: true, item_id: 77 },
      creative: {
        title: 'Minimalist Linen Pendant Lamp',
        description: 'Warm minimalist dining room lighting inspiration.',
        alt_text: 'Woven linen pendant light above oak dining table',
        destination_url: 'https://studio.example.com/linen-pendant',
        tracked_link: null, clean_domain: 'studio.example.com', is_linkless: false,
        domain_display: 'studio.example.com',
        image_url: 'https://i.pinimg.com/736x/aa/bb/cc/sample.jpg',
        dominant_color: '#d8cfc4', board_id: '1122334455', board_name: 'Warm Minimalist Lighting',
        board_url: 'https://www.pinterest.com/lightingstudio/warm-minimalist-lighting/',
        save_count: 1850, daily_save_velocity: 24.5, is_day1_baseline: false
      },
      seo: {
        is_indexed_google: true, noindex_reason: null,
        canonical_url: 'https://www.pinterest.com/pin/900000000102/',
        seo_title: 'Minimalist Linen Pendant Lamp', seo_description: 'Warm dining room lighting ideas.',
        category_breadcrumbs: ['Home Decor', { name: 'Lighting', url: 'https://www.pinterest.com/ideas/lighting/901/' }],
        pin_category_rows: [], related_interests: [], visual_objects: []
      },
      dual_serp: {
        best_auth_rank: 3, best_guest_rank: 5,
        daily_serp_history: [{ keyword_id: 42, rank_position: 3, folder_id: 7 }],
        popular_pins_history: [],
        popular_pins_keywords: [{ keyword_id: 42, keyword: 'pendant lamp', folder_id: 7, country: 'US', best_slot_rank: 2 }]
      },
      creator_summary: {
        competitor_id: 19, username: 'lightingstudio', watchlist_status: 'full_sweep',
        is_watchlisted: true, is_paused: false, is_owned: true
      },
      related_pins: {
        seed_status: 'seeded', last_crawled_at: '2026-12-10T12:00:00.000Z',
        total_related_pins: 18, filtered_total: 18, fresh_30d_count: 7,
        launch_url: '/api/pins/900000000102/related-pins/crawl',
        summary: { total_extracted: 18 }, arbitrage_summary: null, nodes: [], reverse_edges: []
      },
      campaigns: [],
      newborn_context: null
    };

    const realBuilderDossier = buildUnifiedDossier({
      pin: {
        pin_id: '900000000103', title: null, description: null, alt_text: null,
        destination_url: null, image_url: null, board_name: null, save_count: 25
      },
      cleanPinId: '900000000103'
    });

    const { app, injectParity } = createParityApp([
      { url: '/pin-partial', schema: PIN_DOSSIER_200_SCHEMA, handler: async () => partialDossier },
      { url: '/pin-populated', schema: PIN_DOSSIER_200_SCHEMA, handler: async () => populatedDossier },
      { url: '/pin-builder', schema: PIN_DOSSIER_200_SCHEMA, handler: async () => realBuilderDossier }
    ]);

    try {
      const partial = await injectParity('/pin-partial');
      assert.equal(partial.statusCode, 200);
      assert.deepStrictEqual(partial.wire, partial.preSerialized);
      for (const k of ['title', 'description', 'alt_text', 'destination_url', 'image_url', 'board_name']) {
        assert.strictEqual(partial.wire.creative[k], null, `creative.${k} must remain strict null`);
      }
      assert.strictEqual(partial.wire.creator_summary.watchlist_status, null);
      assert.strictEqual(partial.wire.related_pins.seed_status, null);
      assert.strictEqual(partial.wire.related_pins.launch_url, null);
      assert.strictEqual(partial.wire.dual_serp.best_auth_rank, null);
      assert.strictEqual(partial.wire.dual_serp.best_guest_rank, null);
      assert.equal(partial.wire.creative.extra_dynamic_field, 'preserved-by-additionalProperties');
      assert.equal(partial.rawPayload.includes('"best_auth_rank":null'), true);
      assert.equal(partial.rawPayload.includes('"watchlist_status":null'), true);
      assert.equal(partial.rawPayload.includes('"seed_status":null'), true);
      assert.equal(partial.rawPayload.includes('"launch_url":null'), true);

      const populated = await injectParity('/pin-populated');
      assert.equal(populated.statusCode, 200);
      assert.deepStrictEqual(populated.wire, populated.preSerialized);
      assert.equal(populated.rawPayload.includes('[object Object]'), false);
      assert.equal(populated.wire.creative.title, 'Minimalist Linen Pendant Lamp');
      assert.equal(populated.wire.dual_serp.best_auth_rank, 3);
      assert.equal(populated.wire.dual_serp.popular_pins_keywords[0].keyword, 'pendant lamp');
      assert.equal(populated.wire.creator_summary.watchlist_status, 'full_sweep');
      assert.equal(populated.wire.related_pins.seed_status, 'seeded');
      assert.equal(populated.wire.related_pins.launch_url, '/api/pins/900000000102/related-pins/crawl');

      const built = await injectParity('/pin-builder');
      assert.equal(built.statusCode, 200);
      assert.deepStrictEqual(built.wire, built.preSerialized);
    } finally {
      await app.close();
    }
  });
});

describe('94. PR #13 Track 4 — CREATOR_DETAIL_200_SCHEMA Domain Breakdown Nullability (6 Fields, Day-1 Safety)', () => {
  it('declares nullable union types on all 6 hardened creator domain breakdown fields with additionalProperties: true', () => {
    const domainItems = CREATOR_DETAIL_200_SCHEMA.properties.domains.items;
    const props = domainItems.properties;

    assert.equal(CREATOR_DETAIL_200_SCHEMA.additionalProperties, true);
    assert.equal(domainItems.additionalProperties, true);
    assert.deepStrictEqual(props.is_primary, { type: ['boolean', 'null'] });
    assert.deepStrictEqual(props.pin_count, { type: ['integer', 'null'] });
    assert.deepStrictEqual(props.share_pct, { type: ['number', 'null'] });
    assert.deepStrictEqual(props.total_saves, { type: ['integer', 'null'] });
    assert.deepStrictEqual(props.daily_saves_velocity, { type: ['number', 'null'] });
    assert.deepStrictEqual(props.is_watchlisted, { type: ['boolean', 'null'] });
  });

  it('preserves Day-1 daily_saves_velocity: null and all 6 null domain properties without 0/false coercion while retaining formatted PG16 parity', async () => {
    const mixedPayload = {
      success: true,
      has_full_sweep: true,
      domains: [
        {
          domain: 'day1-rookie.example.com', is_primary: true, is_verified_domain: true,
          pin_count: 14, share_pct: 58.3, total_saves: 420,
          daily_saves_velocity: null, delta_saves_24h: null, is_watchlisted: false, has_domain_dossier: false
        },
        {
          domain: 'all-null-metrics.example.com', is_primary: null, is_verified_domain: null,
          pin_count: null, share_pct: null, total_saves: null, daily_saves_velocity: null,
          delta_saves_24h: null, is_watchlisted: null, has_domain_dossier: null, custom_domain_badge: 'retained'
        },
        {
          domain: 'mature-brand.example.com', is_primary: false, is_verified_domain: false,
          pin_count: 10, share_pct: 41.7, total_saves: 8900,
          daily_saves_velocity: 14.75, delta_saves_24h: 15, is_watchlisted: true, has_domain_dossier: true
        },
        {
          domain: 'measured-zero.example.com', is_primary: false, is_verified_domain: false,
          pin_count: 2, share_pct: 8.3, total_saves: 0,
          daily_saves_velocity: 0, delta_saves_24h: 0, is_watchlisted: false, has_domain_dossier: false
        }
      ],
      linkless_summary: { pin_count: 0, share_pct: 0 }
    };

    const pg16FormattedPayload = {
      success: true,
      has_full_sweep: false,
      ...formatCreatorDetailDomains({
        rawDomains: [{
          domain: 'pg16-string-nums.example.com', is_primary: true, pin_count: '12',
          total_saves: '5400', daily_saves_velocity: '7.25', delta_saves_24h: '18.4', is_watchlisted: true
        }],
        totalCatalogPins: 36,
        linklessPinCount: 0,
        primaryDomain: 'pg16-string-nums.example.com'
      })
    };

    const { app, injectParity } = createParityApp([
      { url: '/creator-mixed', schema: CREATOR_DETAIL_200_SCHEMA, handler: async () => mixedPayload },
      { url: '/creator-pg16', schema: CREATOR_DETAIL_200_SCHEMA, handler: async () => pg16FormattedPayload }
    ]);

    try {
      const mixed = await injectParity('/creator-mixed');
      assert.equal(mixed.statusCode, 200);
      assert.deepStrictEqual(mixed.wire, mixed.preSerialized);

      const [day1Entry, allNullEntry, matureEntry, measuredZeroEntry] = mixed.wire.domains;
      assert.strictEqual(day1Entry.daily_saves_velocity, null, 'Day-1 velocity must never coerce null -> 0');
      assert.strictEqual(day1Entry.is_primary, true);
      assert.strictEqual(day1Entry.pin_count, 14);

      for (const k of ['is_primary', 'pin_count', 'share_pct', 'total_saves', 'daily_saves_velocity', 'is_watchlisted']) {
        assert.strictEqual(allNullEntry[k], null, `domains[].${k} must remain strict null`);
      }
      assert.equal(allNullEntry.custom_domain_badge, 'retained');

      assert.strictEqual(matureEntry.is_primary, false);
      assert.strictEqual(matureEntry.pin_count, 10);
      assert.strictEqual(matureEntry.share_pct, 41.7);
      assert.strictEqual(matureEntry.total_saves, 8900);
      assert.strictEqual(matureEntry.daily_saves_velocity, 14.75);
      assert.strictEqual(matureEntry.is_watchlisted, true);
      assert.strictEqual(measuredZeroEntry.daily_saves_velocity, 0, 'Genuine measured 0 must remain 0');
      assert.equal(mixed.rawPayload.includes('"daily_saves_velocity":null'), true);

      const pg16 = await injectParity('/creator-pg16');
      assert.equal(pg16.statusCode, 200);
      assert.deepStrictEqual(pg16.wire, pg16.preSerialized);
      assert.strictEqual(pg16.wire.domains[0].pin_count, 12);
      assert.strictEqual(pg16.wire.domains[0].share_pct, 33.3);
      assert.strictEqual(pg16.wire.domains[0].total_saves, 5400);
      assert.strictEqual(pg16.wire.domains[0].daily_saves_velocity, 7.25);
    } finally {
      await app.close();
    }
  });
});

describe('94. PR #13 Track 4 — WORKSPACE_SETTINGS_200_SCHEMA Extraction Surface Target Nullability', () => {
  it('declares nullable [object, null] unions on all extraction surface target sub-schemas and preserves schema additionalProperties contracts', () => {
    const extProps = WORKSPACE_SETTINGS_200_SCHEMA.properties.settings.properties.extraction_targets.properties;
    for (const surface of ['search', 'boards', 'idea_page', 'home_feed', 'related_pins']) {
      assert.deepStrictEqual(extProps[surface].type, ['object', 'null'], `extraction_targets.${surface} must be nullable object`);
    }
    assert.equal(WORKSPACE_SETTINGS_200_SCHEMA.additionalProperties, false);
    assert.equal(HEALTH_RESPONSE_200_SCHEMA.additionalProperties, true);
    assert.equal(WORKSPACES_LIST_200_SCHEMA.additionalProperties, true);
    assert.equal(WATCHLIST_GET_200_SCHEMA.additionalProperties, true);
    assert.equal(FOLDER_DETAIL_200_SCHEMA.additionalProperties, true);
  });

  it('serializes null and populated extraction surface targets with strict hook-to-wire parity and intact secret-stripping allowlist', async () => {
    const allNullTargets = {
      success: true,
      workspace_id: 1,
      settings: {
        workspace_id: 1,
        extraction_targets: { search: null, boards: null, idea_page: null, home_feed: null, related_pins: null }
      }
    };
    const mixedTargets = {
      success: true,
      workspace_id: 2,
      settings: {
        workspace_id: 2,
        extraction_targets: {
          search: { enabled: true, target_pins: 500 }, boards: null, idea_page: null,
          home_feed: { enabled: false, target_pins: 250 }, related_pins: null
        }
      }
    };
    const populatedTargets = {
      success: true,
      workspace_id: 3,
      settings: {
        workspace_id: 3,
        extraction_targets: {
          search: { enabled: true, target_pins: 500 },
          boards: { enabled: true, max_boards_per_keyword: 12, target_pins_per_board: 150 },
          idea_page: { enabled: true, target_pins: 250 },
          home_feed: { enabled: false, target_pins: 200 },
          related_pins: { target_pins: 300 }
        }
      }
    };
    const enrichedDefault = await buildEnrichedWorkspaceSettingsResponse(null, 1, { env: {} });
    const withSecretLeakAttempt = {
      success: true,
      workspace_id: 4,
      pinterest_cookie_enc: 'enc:v1:MUST_BE_STRIPPED',
      settings: {
        workspace_id: 4,
        pinterest_cookie_enc: 'enc:v1:MUST_BE_STRIPPED',
        rawCookie: '_pinterest_sess=MUST_BE_STRIPPED',
        newborn_settings: { internal: true },
        extraction_targets: {
          search: { enabled: true, target_pins: 400 }, boards: null, idea_page: null, home_feed: null,
          related_pins: { enabled: false, target_pins: 300 }, dismissed_creator_handles: ['hidden_handle']
        }
      }
    };

    const { app, injectParity } = createParityApp([
      { url: '/ws-all-null', schema: WORKSPACE_SETTINGS_200_SCHEMA, handler: async () => allNullTargets },
      { url: '/ws-mixed', schema: WORKSPACE_SETTINGS_200_SCHEMA, handler: async () => mixedTargets },
      { url: '/ws-populated', schema: WORKSPACE_SETTINGS_200_SCHEMA, handler: async () => populatedTargets },
      { url: '/ws-enriched', schema: WORKSPACE_SETTINGS_200_SCHEMA, handler: async () => enrichedDefault },
      { url: '/ws-secret-guard', schema: WORKSPACE_SETTINGS_200_SCHEMA, handler: async () => withSecretLeakAttempt }
    ]);

    try {
      const allNull = await injectParity('/ws-all-null');
      assert.equal(allNull.statusCode, 200);
      assert.deepStrictEqual(allNull.wire, allNull.preSerialized);
      for (const surface of ['search', 'boards', 'idea_page', 'home_feed', 'related_pins']) {
        assert.strictEqual(allNull.wire.settings.extraction_targets[surface], null, `${surface} must stay null (never {})`);
      }

      const mixed = await injectParity('/ws-mixed');
      assert.equal(mixed.statusCode, 200);
      assert.deepStrictEqual(mixed.wire, mixed.preSerialized);
      assert.deepStrictEqual(mixed.wire.settings.extraction_targets.search, { enabled: true, target_pins: 500 });
      assert.strictEqual(mixed.wire.settings.extraction_targets.boards, null);
      assert.strictEqual(mixed.wire.settings.extraction_targets.idea_page, null);
      assert.deepStrictEqual(mixed.wire.settings.extraction_targets.home_feed, { enabled: false, target_pins: 250 });
      assert.strictEqual(mixed.wire.settings.extraction_targets.related_pins, null);

      const populated = await injectParity('/ws-populated');
      assert.equal(populated.statusCode, 200);
      assert.deepStrictEqual(populated.wire, populated.preSerialized);
      assert.deepStrictEqual(populated.wire.settings.extraction_targets.boards, {
        enabled: true, max_boards_per_keyword: 12, target_pins_per_board: 150
      });

      const enriched = await injectParity('/ws-enriched');
      assert.equal(enriched.statusCode, 200);
      assert.deepStrictEqual(enriched.wire, enriched.preSerialized);
      for (const dropped of ['surfaces_catalog', 'valid_upload_provenance', 'l1_interests_catalog', 'supported_trend_types', 'supported_countries']) {
        assert.equal(dropped in enriched.wire, false, `Dropped static catalog ${dropped} must not be on GET /api/workspaces/settings`);
      }

      const guarded = await injectParity('/ws-secret-guard');
      assert.equal(guarded.statusCode, 200);
      assert.equal('pinterest_cookie_enc' in guarded.wire, false);
      assert.equal('pinterest_cookie_enc' in guarded.wire.settings, false);
      assert.equal('rawCookie' in guarded.wire.settings, false);
      assert.equal('newborn_settings' in guarded.wire.settings, false);
      assert.equal('dismissed_creator_handles' in guarded.wire.settings.extraction_targets, false);
      assert.deepStrictEqual(guarded.wire.settings.extraction_targets.search, { enabled: true, target_pins: 400 });
      assert.strictEqual(guarded.wire.settings.extraction_targets.boards, null);
      assert.strictEqual(guarded.wire.settings.extraction_targets.idea_page, null);
      assert.strictEqual(guarded.wire.settings.extraction_targets.home_feed, null);
      assert.deepStrictEqual(guarded.wire.settings.extraction_targets.related_pins, { target_pins: 300 });
    } finally {
      await app.close();
    }
  });

  it('aligns FOLDER_DETAIL_200_SCHEMA with canonical header_counts and removes retired tracked_only_pins_count', async () => {
    const folderProps = FOLDER_DETAIL_200_SCHEMA.properties.folder.properties;
    assert.equal('tracked_only_pins_count' in folderProps, false);
    assert.deepStrictEqual(folderProps.header_counts.type, ['object', 'null']);
    const hcKeys = [
      'unique_pins_count', 'promoted_ads_count', 'keyword_count', 'taxonomy_terms_count',
      'discovered_creator_count', 'domain_count', 'pinned_domain_count',
      'newborn_inbox_count', 'pin_graph_seeds_count'
    ];
    for (const k of hcKeys) {
      assert.ok(folderProps.header_counts.properties[k], `header_counts.${k} must be declared`);
    }
    const sampleFolder = {
      success: true,
      folder: {
        id: 11,
        workspace_id: 1,
        name: 'Autumn Decor',
        header_counts: {
          unique_pins_count: 42, promoted_ads_count: 3, keyword_count: 5, taxonomy_terms_count: 9,
          discovered_creator_count: 7, domain_count: 12, pinned_domain_count: 2,
          newborn_inbox_count: 4, pin_graph_seeds_count: 6
        },
        items: []
      }
    };
    const { app, injectParity } = createParityApp([
      { url: '/folder-detail-hc', schema: FOLDER_DETAIL_200_SCHEMA, handler: async () => sampleFolder }
    ]);
    try {
      const res = await injectParity('/folder-detail-hc');
      assert.equal(res.statusCode, 200);
      assert.deepStrictEqual(res.wire, res.preSerialized);
      assert.equal(res.wire.folder.header_counts.unique_pins_count, 42);
    } finally {
      await app.close();
    }
  });
});
