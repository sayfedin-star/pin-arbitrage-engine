/**
 * tests/76-phase3a-verified-domain-ssot.test.mjs
 *
 * Phase 3A Stage-1 L0 Foundation SSOT verification:
 * - Bidirectional verified domain ownership (`src/domain/verified-domain-ownership.mjs`)
 * - Shared multi-tenant / marketplace / affiliate host second-order rejection
 * - 64-bit Story Pin ID UTC timestamp decoder (`decodeStoryPinCreatedAt`)
 * - Double-encoded `&amp;amp;` affiliate URL preservation + single-decode XSS immunity
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  SHARED_MULTI_TENANT_HOSTS,
  SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY,
  isSharedMultiTenantHost,
  normalizeDomainOfficialUser,
  extractDomainOfficialUser,
  resolveCreatorVerifiedDomains,
  resolveVerifiedDomainOwner
} from '../src/domain/verified-domain-ownership.mjs';
import {
  STORY_PIN_EPOCH_MS,
  decodeStoryPinCreatedAt,
  decodeHtmlEntities,
  decodeDoubleEncodedAmpEntities
} from '../src/domain/normalizers.mjs';
import {
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  formatPinterestBoardUrl,
  sanitizeWireMetadata
} from '../src/domain/wire-sanitizer.mjs';

const REQUIRED_SHARED_HOSTS = [
  'amazon.com', 'amzn.to', 'amzn.eu', 'amzn.asia', 'a.co', 'etsy.com', 'etsy.me',
  'linktr.ee', 'tr.ee', 'payhip.com', 'shopmy.us', 'myshop.my', 'beacons.ai',
  'blogspot.com', 'canva.site', 'my.canva.site', 'canva.com', 'myshopify.com',
  'shopify.com', 'facebook.com', 'fb.com', 'youtube.com', 'youtu.be', 'instagram.com',
  'tiktok.com', 'selar.co', 'stan.store', 'gumroad.com', 'shopltk.com',
  'liketoknow.it', 'rstyle.me', 'rewardstyle.com', 'shopstyle.com', 'shopstyle.it',
  'shareasale.com', 'substack.com', 'medium.com', 'wordpress.com', 'wixsite.com',
  'squarespace.com', 'carrd.co', 'bio.site', 'lnk.bio', 'msha.ke', 'campsite.bio',
  'taplink.cc', 'hoo.be', 'snipfeed.co', 'ko-fi.com', 'patreon.com',
  'buymeacoffee.com', 'bit.ly', 'tinyurl.com', 't.co', 'ebay.com', 'walmart.com',
  'target.com', 'aliexpress.com', 'temu.com', 'shein.com', 'redbubble.com',
  'zazzle.com', 'society6.com', 'teacherspayteachers.com', 'pinterest.com', 'pin.it'
];

describe('76.1 Shared Multi-Tenant Host Registry & Predicate', () => {
  it('exports frozen Set & SQL array covering all shared platforms, subdomains, and regional ccTLDs', () => {
    assert.equal(SHARED_MULTI_TENANT_HOSTS instanceof Set, true);
    assert.equal(Object.isFrozen(SHARED_MULTI_TENANT_HOSTS), true);
    assert.equal(Array.isArray(SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY), true);
    assert.equal(Object.isFrozen(SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY), true);
    assert.equal(SHARED_MULTI_TENANT_HOSTS.size, SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY.length);

    for (const host of REQUIRED_SHARED_HOSTS) {
      assert.equal(SHARED_MULTI_TENANT_HOSTS.has(host), true, `Expected ${host} in SHARED_MULTI_TENANT_HOSTS`);
      assert.equal(isSharedMultiTenantHost(host), true, `Expected isSharedMultiTenantHost(${host}) === true`);
    }

    const sharedVariants = [
      'https://www.amazon.com/dp/B00123456',
      'https://smile.amazon.com/dp/B00123456',
      'WWW.AMAZON.CO.UK.',
      'https://amazon.de/gp/product/123',
      'https://shop.amazon.com.au/item',
      'https://a.co/d/abc123',
      'https://shop.linktr.ee/creator',
      'https://tr.ee/xyz',
      'https://my.canva.site/menu',
      'https://studio.my.canva.site/lookbook',
      'https://foo.blogspot.com/2025/05/cake.html',
      'https://foo.blogspot.co.uk/',
      'https://foo.blogspot.com.br/post',
      'https://store.myshopify.com/products/mug',
      'https://shop.payhip.com/b/123',
      'https://shopmy.us/collections/42',
      'https://beacons.ai/creator',
      'https://selar.co/m/shop',
      'https://stan.store/creator',
      'https://creator.gumroad.com/l/guide',
      'https://www.shopltk.com/explore/creator',
      'https://rstyle.me/+abc123',
      'https://www.ebay.co.uk/itm/123',
      'https://www.ebay.com.au/itm/456',
      'https://fr.pinterest.com/chef/',
      'https://pinterest.co.uk/pin/1234567890/',
      'https://i.pinimg.com/736x/aa/bb/cc.jpg',
      'https://pin.it/abc123'
    ];
    for (const candidate of sharedVariants) {
      assert.equal(isSharedMultiTenantHost(candidate), true, `Expected shared variant rejected: ${candidate}`);
    }

    const independentDomains = [
      'sallysbakingaddiction.com',
      'https://www.minimalistbaker.com/recipes/',
      'recipetineats.com',
      'notamazon.com',
      'amazon-recipes.com',
      'myetsyguide.org',
      'cookingblog.co.uk'
    ];
    for (const dom of independentDomains) {
      assert.equal(isSharedMultiTenantHost(dom), false, `Independent domain must NOT be flagged shared: ${dom}`);
    }

    const hostile = { toString: 1, valueOf: 1 };
    assert.equal(isSharedMultiTenantHost(''), false);
    assert.equal(isSharedMultiTenantHost(null), false);
    assert.equal(isSharedMultiTenantHost(undefined), false);
    assert.equal(isSharedMultiTenantHost('uploaded by user'), false);
    assert.equal(isSharedMultiTenantHost(hostile), false);
  });
});

describe('76.2 normalizeDomainOfficialUser & extractDomainOfficialUser', () => {
  it('normalizes snake_case/camelCase official users cleanly and rejects invalid handles', () => {
    assert.deepEqual(
      normalizeDomainOfficialUser({
        username: '  @SallysBaking  ',
        fullName: 'Sally &amp; Team &#39;26\u0000',
        followerCount: '1,250,400',
        isVerifiedMerchant: 1
      }),
      {
        username: 'sallysbaking',
        full_name: "Sally & Team '26",
        follower_count: 1250400,
        is_verified_merchant: true
      }
    );

    assert.deepEqual(
      normalizeDomainOfficialUser({
        username: 'minimalistbaker',
        full_name: 'Minimalist Baker',
        follower_count: 10000001,
        is_verified_merchant: false
      }),
      {
        username: 'minimalistbaker',
        full_name: 'Minimalist Baker',
        follower_count: 10000001,
        is_verified_merchant: false
      }
    );

    assert.deepEqual(
      normalizeDomainOfficialUser({ username: 'bare_creator', follower_count: -10 }),
      { username: 'bare_creator', full_name: '', follower_count: 0, is_verified_merchant: false }
    );

    assert.equal(normalizeDomainOfficialUser(null), null);
    assert.equal(normalizeDomainOfficialUser('not-an-object'), null);
    assert.equal(normalizeDomainOfficialUser([]), null);
    assert.equal(normalizeDomainOfficialUser({ username: '' }), null);
    assert.equal(normalizeDomainOfficialUser({ username: 'pin' }), null);
    assert.equal(normalizeDomainOfficialUser({ username: 'preview_ghost' }), null);
    assert.equal(normalizeDomainOfficialUser({ username: { toString: 1 } }), null);
  });

  it('extracts domain_official_user across all 5 canonical pin payload locations in priority order', () => {
    assert.deepEqual(
      extractDomainOfficialUser({
        domain_official_user: { username: '@FirstBrand', full_name: 'First', follower_count: 500 },
        link_domain: { official_user: { username: 'secondbrand', follower_count: 900 } }
      }),
      { username: 'firstbrand', full_name: 'First', follower_count: 500, is_verified_merchant: false }
    );

    assert.deepEqual(
      extractDomainOfficialUser({
        domain_official_user: { username: '' },
        metadata: { domain_official_user: { username: 'meta_owner', full_name: 'Meta', follower_count: 1200, is_verified_merchant: true } }
      }),
      { username: 'meta_owner', full_name: 'Meta', follower_count: 1200, is_verified_merchant: true }
    );

    assert.deepEqual(
      extractDomainOfficialUser({
        link_domain: { official_user: { username: 'snake_owner', full_name: 'Snake &amp; Co', follower_count: 340 } }
      }),
      { username: 'snake_owner', full_name: 'Snake & Co', follower_count: 340, is_verified_merchant: false }
    );

    assert.deepEqual(
      extractDomainOfficialUser({
        linkDomain: { officialUser: { username: 'camel_owner', fullName: 'Camel Co', followerCount: 88, isVerifiedMerchant: true } }
      }),
      { username: 'camel_owner', full_name: 'Camel Co', follower_count: 88, is_verified_merchant: true }
    );

    assert.deepEqual(
      extractDomainOfficialUser({
        rich_metadata: { link_domain: { official_user: { username: 'rich_owner', full_name: 'Rich', follower_count: 77 } } }
      }),
      { username: 'rich_owner', full_name: 'Rich', follower_count: 77, is_verified_merchant: false }
    );

    assert.equal(extractDomainOfficialUser(null), null);
    assert.equal(extractDomainOfficialUser({}), null);
  });
});

describe('76.3 resolveCreatorVerifiedDomains (Second-Order Rejection & 1->N Union)', () => {
  it('rejects @amazon corporate verified root domain and subdomains while preserving isVerifiedMerchant', () => {
    const amazon = resolveCreatorVerifiedDomains({
      username: '@amazon',
      websiteUrl: 'https://www.amazon.com/',
      domainVerified: true,
      isVerifiedMerchant: true,
      pinClaimedDomains: ['amazon.com', 'smile.amazon.com', 'amazon.co.uk', 'a.co', 'amzn.to'],
      metadataClaimedDomains: ['https://www.amazon.com/stores']
    });
    assert.deepEqual(amazon, {
      primaryVerifiedDomain: null,
      verifiedDomains: [],
      bioDomain: 'amazon.com',
      isBioDomainVerified: false,
      isBioSharedHost: true,
      isVerifiedMerchant: true
    });
  });

  it('refuses to mark bio domain verified when domainVerified is false even if isVerifiedMerchant is true', () => {
    const unverifiedMerchant = resolveCreatorVerifiedDomains({
      username: 'sallysbaking',
      websiteUrl: 'https://www.sallysbakingaddiction.com/',
      domainVerified: false,
      isVerifiedMerchant: true
    });
    assert.deepEqual(unverifiedMerchant, {
      primaryVerifiedDomain: null,
      verifiedDomains: [],
      bioDomain: 'sallysbakingaddiction.com',
      isBioDomainVerified: false,
      isBioSharedHost: false,
      isVerifiedMerchant: true
    });

    const truthyString = resolveCreatorVerifiedDomains({
      username: 'sallysbaking',
      websiteUrl: 'https://sallysbakingaddiction.com',
      domainVerified: 'true',
      isVerifiedMerchant: false
    });
    assert.equal(truthyString.isBioDomainVerified, false);
    assert.deepEqual(truthyString.verifiedDomains, []);
  });

  it('unions 1 Creator -> N Claimed Independent Domains, deduplicates, and strips shared/internal hosts', () => {
    const multiDomain = resolveCreatorVerifiedDomains({
      username: 'chef_network',
      websiteUrl: 'https://www.brandone.com/recipes',
      domainVerified: true,
      isVerifiedMerchant: true,
      pinClaimedDomains: [
        'https://brandtwo.com/dinner',
        'www.brandone.com',
        'https://smile.amazon.com/dp/123',
        'https://store.myshopify.com/p/1',
        'https://www.pinterest.com/chef_network',
        { domain: 'brandthree.org', username: 'chef_network' },
        { domain: 'othercreator.org', username: 'someone_else' }
      ],
      metadataClaimedDomains: [
        'brandtwo.com',
        'brandfour.net',
        'linktr.ee',
        'foo.blogspot.co.uk'
      ]
    });
    assert.deepEqual(multiDomain, {
      primaryVerifiedDomain: 'brandone.com',
      verifiedDomains: ['brandone.com', 'brandtwo.com', 'brandthree.org', 'brandfour.net'],
      bioDomain: 'brandone.com',
      isBioDomainVerified: true,
      isBioSharedHost: false,
      isVerifiedMerchant: true
    });

    const pinterestBio = resolveCreatorVerifiedDomains({
      username: 'organic_creator',
      websiteUrl: 'https://www.pinterest.com/organic_creator/',
      domainVerified: true
    });
    assert.equal(pinterestBio.bioDomain, null);
    assert.equal(pinterestBio.isBioSharedHost, false);
    assert.equal(pinterestBio.isBioDomainVerified, false);
  });
});

describe('76.4 Bidirectional resolveVerifiedDomainOwner (1 Domain -> 1 Owner)', () => {
  it('rejects shared multi-tenant hosts even when corporate profiles or anomalous pins claim them', () => {
    for (const host of ['https://www.amazon.com/dp/B01', 'smile.amazon.com', 'amazon.co.uk', 'etsy.com', 'shop.linktr.ee', 'my.canva.site', 'foo.blogspot.co.uk']) {
      const res = resolveVerifiedDomainOwner({
        domain: host,
        profileVerifiedOwners: [
          { username: 'amazon', full_name: 'Amazon', follower_count: 5000000, website_url: `https://${host}`, domain_verified: true, is_verified_merchant: true }
        ],
        pinOfficialUsers: [
          { username: 'amazon', full_name: 'Amazon', follower_count: 5000000, is_verified_merchant: true }
        ]
      });
      assert.deepEqual(res, {
        username: null,
        full_name: null,
        follower_count: null,
        is_verified_merchant: false,
        verified: false,
        isSharedHost: true,
        source: 'shared_host_rejected'
      }, `Shared host ${host} must be rejected unconditionally`);
    }
  });

  it('returns unverified for empty, invalid, or Pinterest-internal domains', () => {
    for (const raw of ['', null, undefined, 'uploaded by user', 'https://www.pinterest.com/sally/', 'pin.it', 'i.pinimg.com']) {
      const res = resolveVerifiedDomainOwner({
        domain: raw,
        pinOfficialUsers: [{ username: 'sallysbaking', follower_count: 1000 }]
      });
      assert.deepEqual(res, {
        username: null,
        full_name: null,
        follower_count: null,
        is_verified_merchant: false,
        verified: false,
        isSharedHost: false,
        source: 'unverified'
      });
    }
  });

  it('prefers pinOfficialUsers (highest follower_count) and falls back to strictly verified profileVerifiedOwners', () => {
    const fromPins = resolveVerifiedDomainOwner({
      domain: 'https://www.sallysbakingaddiction.com/cake',
      pinOfficialUsers: [
        { username: 'smaller_claim', full_name: 'Smaller', follower_count: 1200 },
        { username: '@SallysBaking', full_name: 'Sally &amp; Co', follower_count: 950000, is_verified_merchant: true },
        { username: 'wrong_domain_claim', domain: 'otherblog.com', follower_count: 9999999 }
      ],
      profileVerifiedOwners: [
        { username: 'profile_owner', website_url: 'https://sallysbakingaddiction.com', domain_verified: true, follower_count: 100 }
      ]
    });
    assert.deepEqual(fromPins, {
      username: 'sallysbaking',
      full_name: 'Sally & Co',
      follower_count: 950000,
      is_verified_merchant: true,
      verified: true,
      isSharedHost: false,
      source: 'pin_official_user'
    });

    const fromProfile = resolveVerifiedDomainOwner({
      domain: 'minimalistbaker.com',
      profileVerifiedOwners: [
        { username: 'unverified_imposter', website_url: 'https://minimalistbaker.com', domain_verified: false, follower_count: 9999999 },
        { username: 'wrong_site', website_url: 'https://otherblog.com', domain_verified: true, follower_count: 9999999 },
        { username: 'minimalistbaker', display_name: 'Minimalist Baker', website_url: 'https://www.minimalistbaker.com/', metadata: { domain_verified: true }, follower_count: 820000, is_verified_merchant: true }
      ]
    });
    assert.deepEqual(fromProfile, {
      username: 'minimalistbaker',
      full_name: 'Minimalist Baker',
      follower_count: 820000,
      is_verified_merchant: true,
      verified: true,
      isSharedHost: false,
      source: 'profile_verified'
    });

    const fromPrefiltered = resolveVerifiedDomainOwner({
      domain: 'recipetineats.com',
      profileVerifiedOwners: [{ username: 'recipetineats', full_name: 'Nagi', follower_count: 410000 }]
    });
    assert.equal(fromPrefiltered.verified, true);
    assert.equal(fromPrefiltered.username, 'recipetineats');
    assert.equal(fromPrefiltered.source, 'profile_verified');

    const unclaimed = resolveVerifiedDomainOwner({
      domain: 'independentblog.com',
      profileVerifiedOwners: [{ username: 'unverified_user', website_url: 'https://independentblog.com' }]
    });
    assert.equal(unclaimed.verified, false);
    assert.equal(unclaimed.source, 'unverified');
  });
});

describe('76.5 64-bit Story Pin Created-At Decoder', () => {
  it('decodes exact (BigInt(storyId) >> 25n) + 1674432000000n UTC timestamps and rejects malformed/out-of-range inputs', () => {
    assert.equal(STORY_PIN_EPOCH_MS, 1674432000000n);
    assert.equal(new Date(Number(STORY_PIN_EPOCH_MS)).toISOString(), '2023-01-23T00:00:00.000Z');

    const testDates = [
      '2023-01-23T00:00:01.000Z',
      '2024-06-15T08:30:45.123Z',
      '2025-11-20T19:45:00.000Z',
      '2026-12-13T07:30:00.000Z',
      '2030-01-01T00:00:00.000Z'
    ];
    for (const iso of testDates) {
      const targetMs = BigInt(Date.parse(iso));
      const shardNoise = 0x1234567n; // non-zero lower 25 bits must be shifted out
      const storyId = ((targetMs - STORY_PIN_EPOCH_MS) << 25n) | shardNoise;
      assert.equal(decodeStoryPinCreatedAt(storyId.toString()), iso);
      assert.equal(decodeStoryPinCreatedAt(`  ${storyId.toString()}  `), iso);
      assert.equal(decodeStoryPinCreatedAt(storyId), iso);
    }

    // Numeric safe integer input within 10..30 digits
    const smallStoryId = Number((1000n << 25n) | 7n); // 33554432007 (11 digits)
    assert.equal(decodeStoryPinCreatedAt(smallStoryId), '2023-01-23T00:00:01.000Z');

    // Reject malformed, short, long, overflow (> 2100-01-01), booleans, null, and hostile objects
    const overflowStoryId = ((BigInt(Date.UTC(2101, 0, 1)) - STORY_PIN_EPOCH_MS) << 25n).toString();
    const invalidInputs = [
      '', '   ', null, undefined, true, false, '123456789', 'abc1234567890',
      '-2535265173504000000', '2535265173504000000.5', '9'.repeat(31),
      overflowStoryId, NaN, Infinity, { toString: 1, valueOf: 1 }
    ];
    for (const bad of invalidInputs) {
      assert.equal(decodeStoryPinCreatedAt(bad), null, 'Expected null for invalid story ID');
    }
  });
});

describe('76.6 Double-Encoded &amp;amp; Affiliate URL Preservation & XSS Single-Decode Immunity', () => {
  it('keeps default decodeHtmlEntities strictly single-pass while supporting opt-in collapseDoubleAmp safely', () => {
    const canary = 'AT&amp;amp;T &amp;lt;script&amp;gt; &#x26;#x27;';
    assert.equal(decodeHtmlEntities(canary), 'AT&amp;T &lt;script&gt; &#x27;');
    assert.deepEqual(['A &amp; B', 'C &amp;amp; D'].map(decodeHtmlEntities), ['A & B', 'C &amp; D']);
    assert.equal(decodeHtmlEntities('A &amp;amp; B', null), 'A &amp; B');

    assert.equal(decodeHtmlEntities(canary, { collapseDoubleAmp: true }), 'AT&T &lt;script&gt; &#x27;');
    assert.equal(decodeDoubleEncodedAmpEntities('AT&amp;amp;amp;T &amp;amp; Co'), 'AT&T & Co');
    assert.equal(decodeDoubleEncodedAmpEntities('a&amp;&amp;b'), 'a&&b');

    // Never multi-decode angle/quote/numeric XSS vectors even with double/triple amp prefixes
    assert.equal(decodeDoubleEncodedAmpEntities('&amp;lt;script&amp;gt;'), '&lt;script&gt;');
    assert.equal(decodeDoubleEncodedAmpEntities('&amp;amp;lt;script&amp;amp;gt;'), '&amp;lt;script&amp;gt;');
    assert.equal(decodeDoubleEncodedAmpEntities('&amp;amp;amp;lt;img&amp;amp;amp;gt;'), '&amp;amp;lt;img&amp;amp;gt;');
    assert.equal(decodeDoubleEncodedAmpEntities('&amp;amp;quot;&amp;amp;apos;'), '&amp;quot;&amp;apos;');
    assert.equal(decodeDoubleEncodedAmpEntities('&amp;amp;#60;&amp;amp;#0062;&amp;amp;#x3c;&amp;amp;#X3E;'), '&amp;#60;&amp;#0062;&amp;#x3c;&amp;#X3E;');
    assert.equal(decodeDoubleEncodedAmpEntities('&amp;amp;#106;avascript:alert(1)'), '&amp;#106;avascript:alert(1)');
  });

  it('preserves affiliate URLs with &amp;amp; / &amp;amp;amp; query params in wire-sanitizer while blocking XSS URLs', () => {
    const amazonAff = 'https://www.amazon.com/dp/B09XYZ?tag=baker-20&amp;amp;linkCode=ll1&amp;amp;amp;ref_=as_li_ss_tl';
    const expectedAmazon = 'https://www.amazon.com/dp/B09XYZ?tag=baker-20&linkCode=ll1&ref_=as_li_ss_tl';
    assert.equal(sanitizeDestinationUrl(amazonAff), expectedAmazon);
    assert.equal(sanitizeHttpUrl(amazonAff), expectedAmazon);

    const rstyleAff = 'https://rstyle.me/+abc123?aff_id=99&amp;amp;utm_source=pinterest&amp;amp;subid=pin1';
    const expectedRstyle = 'https://rstyle.me/+abc123?aff_id=99&utm_source=pinterest&subid=pin1';
    assert.equal(sanitizeDestinationUrl(rstyleAff), expectedRstyle);

    // XSS / residual entity URLs remain strictly rejected
    assert.equal(sanitizeDestinationUrl('https://shop.example.com/?x=&amp;lt;script&amp;gt;'), '');
    assert.equal(sanitizeDestinationUrl('https://shop.example.com/?x=&amp;amp;lt;script&amp;amp;gt;'), '');
    assert.equal(sanitizeDestinationUrl('https://shop.example.com/?x=&amp;amp;quot;onclick=1'), '');
    assert.equal(sanitizeDestinationUrl('&amp;#106;avascript:alert(1)'), '');
    assert.equal(sanitizeDestinationUrl('&amp;amp;#106;avascript:alert(1)'), '');
    assert.equal(sanitizeDestinationUrl('https://bad&amp;amp;host.com/item'), '');
    assert.equal(sanitizeHttpUrl('https://shop.example.com/?x=&amp;amp;#60;svg&amp;amp;#62;'), '');
    assert.equal(formatPinterestBoardUrl('https://www.pinterest.com/sallysbaking/cakes/'), 'https://www.pinterest.com/sallysbaking/cakes/');
    assert.equal(formatPinterestBoardUrl('&amp;amp;#106;avascript:alert(1)'), '');

    // sanitizeWireMetadata preserves double-encoded affiliate destination_url while keeping title single-pass
    const wire = sanitizeWireMetadata({
      title: 'AT&amp;amp;T &amp;lt;script&amp;gt; &#x26;#x27;',
      destination_url: amazonAff
    });
    assert.equal(wire.title, 'AT&amp;T &lt;script&gt; &#x27;');
    assert.equal(wire.destination_url, expectedAmazon);
  });
});
