/**
 * src/modules/domains/rdap-registry-map.mjs
 *
 * Compact authoritative IANA HTTPS RDAP registry bootstrap map covering modern gTLDs
 * and major ccTLDs before falling back to `rdap.org` and port-43 WHOIS (`< 160 LOC`, 0 SCCs).
 */

const IDENTITY_DIGITAL_RDAP = 'https://rdap.identitydigital.services/rdap/domain/';
const GOOGLE_RDAP = 'https://pubapi.registry.google/rdap/domain/';
const PIR_RDAP = 'https://rdap.publicinterestregistry.org/rdap/domain/';
const TUCOWS_RDAP = 'https://rdap.tucowsregistry.net/rdap/domain/';

const DIRECT_TLD_ENDPOINTS = Object.freeze({
  // Verisign
  com: ['https://rdap.verisign.com/com/v1/domain/', 'verisign'],
  net: ['https://rdap.verisign.com/net/v1/domain/', 'verisign'],
  cc: ['https://tld-rdap.verisign.com/cc/v1/domain/', 'verisign'],
  tv: ['https://tld-rdap.verisign.com/tv/v1/domain/', 'verisign'],
  name: ['https://tld-rdap.verisign.com/name/v1/domain/', 'verisign'],
  // Major ccTLDs with direct authoritative IANA RDAP endpoints
  uk: ['https://rdap.nominet.uk/uk/domain/', 'nominet_uk'],
  ca: ['https://rdap.ca.fury.ca/rdap/domain/', 'cira_ca'],
  au: ['https://rdap.auda.org.au/domain/', 'auda_au'],
  nl: ['https://rdap.sidn.nl/domain/', 'sidn_nl'],
  fr: ['https://rdap.nic.fr/domain/', 'afnic_fr'],
  br: ['https://rdap.registro.br/domain/', 'registro_br'],
  ch: ['https://rdap.nic.ch/domain/', 'switch_ch'],
  li: ['https://rdap.nic.ch/domain/', 'switch_ch'],
  cz: ['https://rdap.nic.cz/domain/', 'nic_cz'],
  no: ['https://rdap.norid.no/domain/', 'norid_no'],
  pl: ['https://rdap.dns.pl/domain/', 'nask_pl'],
  in: ['https://rdap.nixiregistry.in/rdap/domain/', 'nixi_in'],
  id: ['https://rdap.pandi.id/rdap/domain/', 'pandi_id'],
  ar: ['https://rdap.nic.ar/domain/', 'nic_ar'],
  is: ['https://rdap.isnic.is/domain/', 'isnic_is'],
  fi: ['https://rdap.fi/rdap/rdap/domain/', 'traficom_fi'],
  sg: ['https://rdap.sgnic.sg/rdap/domain/', 'sgnic_sg'],
  tw: ['https://ccrdap.twnic.tw/rdap/domain/', 'twnic_tw'],
  si: ['https://rdap.register.si/domain/', 'arnes_si'],
  ua: ['https://rdap.hostmaster.ua/domain/', 'hostmaster_ua'],
  to: ['https://rdap.tonicregistry.to/rdap/domain/', 'tonic_to'],
  gg: ['https://rdap.channelisles.net/domain/', 'channelisles'],
  je: ['https://rdap.channelisles.net/domain/', 'channelisles'],
  ly: ['https://rdap.nic.ly/domain/', 'nic_ly'],
  gl: ['https://rdap.nic.gl/domain/', 'nic_gl'],
  cx: ['https://rdap.nic.cx/domain/', 'nic_cx'],
  ms: ['https://rdap.nic.ms/domain/', 'nic_ms'],
  th: ['https://rdap.thains.co.th/domain/', 'thnic_th'],
  ke: ['https://rdap.kenic.or.ke/domain/', 'kenic_ke'],
  cr: ['https://rdap.nic.cr/domain/', 'nic_cr'],
  ec: ['https://rdap.registry.ec/domain/', 'nic_ec'],
  hn: ['https://rdap.nic.hn/domain/', 'nic_hn'],
  gy: ['https://rdap.registry.gy/domain/', 'nic_gy'],
  uz: ['https://rdap.cctld.uz/domain/', 'cctld_uz'],
  kg: ['https://rdap.cctld.kg/domain/', 'cctld_kg'],
  // Dedicated modern gTLD operators
  blog: ['https://rdap.blog.fury.ca/rdap/domain/', 'fury_rdap'],
  shop: ['https://rdap.gmoregistry.net/rdap/domain/', 'gmo_rdap'],
  cloud: ['https://rdap.registry.cloud/rdap/domain/', 'cloud_rdap'],
  top: ['https://rdap.zdnsgtld.com/top/domain/', 'zdns_rdap']
});

const PIR_TLDS = new Set(['org', 'ngo', 'ong', 'charity', 'foundation', 'gives', 'giving']);

const GOOGLE_TLDS = new Set([
  'app', 'dev', 'page', 'how', 'day', 'new', 'foo', 'boo', 'dad', 'esq',
  'ing', 'meme', 'mov', 'nexus', 'phd', 'prof', 'rsvp', 'soy', 'zip',
  'channel', 'docs', 'eat', 'fly', 'here', 'map', 'meet', 'play', 'search'
]);

const TUCOWS_TLDS = new Set([
  'click', 'country', 'diy', 'food', 'gift', 'lifestyle', 'link', 'living',
  'property', 'sexy', 'trust', 'vana'
]);

const IDENTITY_DIGITAL_TLDS = new Set([
  'info', 'pro', 'mobi', 'live', 'life', 'io', 'me', 'ai', 'sh', 'ac', 'ag',
  'bz', 'lc', 'mn', 'sc', 'vc', 'academy', 'agency', 'apartments', 'associates',
  'band', 'bargains', 'bike', 'bingo', 'boutique', 'builders', 'business', 'cab',
  'cafe', 'camera', 'camp', 'capital', 'cards', 'care', 'careers', 'cash',
  'catering', 'center', 'chat', 'cheap', 'church', 'city', 'claims', 'cleaning',
  'clinic', 'clothing', 'coach', 'codes', 'coffee', 'community', 'company',
  'computer', 'condos', 'construction', 'consulting', 'contact', 'contractors',
  'cool', 'coupons', 'credit', 'creditcard', 'cruises', 'dance', 'dating',
  'deals', 'degree', 'delivery', 'dental', 'dentist', 'diamonds', 'digital',
  'direct', 'directory', 'discount', 'doctor', 'dog', 'domains', 'education',
  'email', 'energy', 'engineer', 'engineering', 'enterprises', 'equipment',
  'estate', 'events', 'exchange', 'expert', 'exposed', 'express', 'family',
  'fan', 'farm', 'finance', 'financial', 'fish', 'fitness', 'flights', 'florist',
  'football', 'forsale', 'fund', 'furniture', 'fyi', 'gallery', 'games', 'gifts',
  'glass', 'global', 'gmbh', 'gold', 'golf', 'graphics', 'gratis', 'green',
  'group', 'guide', 'guru', 'haus', 'healthcare', 'hockey', 'holdings', 'holiday',
  'hospital', 'house', 'immo', 'industries', 'institute', 'insure', 'international',
  'investments', 'irish', 'jewelry', 'kitchen', 'land', 'lawyer', 'lease', 'legal',
  'limited', 'limo', 'loans', 'ltd', 'maison', 'management', 'market', 'marketing',
  'mba', 'media', 'memorial', 'money', 'mortgage', 'movie', 'network', 'news',
  'ninja', 'organic', 'partners', 'parts', 'pet', 'photography', 'photos',
  'pictures', 'pink', 'pizza', 'place', 'plumbing', 'plus', 'productions',
  'promo', 'properties', 'pub', 'recipes', 'red', 'rehab', 'rentals', 'repair',
  'report', 'restaurant', 'reviews', 'rip', 'rocks', 'run', 'sale', 'salon',
  'school', 'services', 'shoes', 'shopping', 'show', 'singles', 'ski', 'soccer',
  'social', 'software', 'solar', 'solutions', 'studio', 'style', 'supplies',
  'supply', 'support', 'surgery', 'systems', 'tax', 'taxi', 'team', 'technology',
  'tennis', 'theater', 'tips', 'tires', 'today', 'tools', 'tours', 'town', 'toys',
  'training', 'travel', 'university', 'vacations', 'ventures', 'vet', 'video',
  'villas', 'vin', 'vision', 'voyage', 'watch', 'wine', 'works', 'world', 'wtf', 'zone'
]);

const CENTRALNIC_TLDS = new Set([
  'xyz', 'online', 'store', 'site', 'tech', 'space', 'website', 'fun', 'host',
  'press', 'pw', 'uno', 'icu', 'cyou', 'cfd', 'sbs', 'bond', 'monster', 'quest',
  'beauty', 'hair', 'skin', 'makeup', 'baby', 'autos', 'boats', 'homes',
  'motorcycles', 'yachts', 'art', 'ink', 'wiki', 'love', 'ceo', 'best', 'buzz',
  'cam', 'college', 'feedback', 'forum', 'gay', 'ooo', 'pics', 'realty', 'rent',
  'security', 'storage', 'theatre', 'tickets', 'fm'
]);

const NIC_RDAP_TLDS = new Set([
  'co', 'us', 'biz', 'club', 'vip', 'work', 'fashion', 'fit', 'garden', 'health',
  'horse', 'law', 'luxe', 'miami', 'nyc', 'rodeo', 'surf', 'vodka', 'wedding',
  'yoga', 'cooking', 'casa', 'compare', 'select', 'courses', 'study', 'beer',
  'boston', 'design', 'earth', 'film', 'fishing', 'kiwi', 'melbourne', 'sydney'
]);

/**
 * Resolves a direct authoritative HTTPS RDAP endpoint for `cleanDomain`, or `null`
 * if the TLD should fall through directly to `rdap.org` / port-43 WHOIS.
 *
 * @param {string} cleanDomain
 * @returns {{ url: string, source: string, tld: string } | null}
 */
export function resolveDirectRdapEndpoint(cleanDomain) {
  const host = String(cleanDomain || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!host || !host.includes('.')) return null;
  const tld = host.split('.').pop();
  if (!tld || !/^[a-z]{2,24}$/.test(tld)) return null;
  const encoded = encodeURIComponent(host);

  const direct = DIRECT_TLD_ENDPOINTS[tld];
  if (direct) return { url: `${direct[0]}${encoded}`, source: direct[1], tld };
  if (PIR_TLDS.has(tld)) return { url: `${PIR_RDAP}${encoded}`, source: 'pir', tld };
  if (GOOGLE_TLDS.has(tld)) return { url: `${GOOGLE_RDAP}${encoded}`, source: 'google_rdap', tld };
  if (IDENTITY_DIGITAL_TLDS.has(tld)) return { url: `${IDENTITY_DIGITAL_RDAP}${encoded}`, source: 'identity_digital', tld };
  if (TUCOWS_TLDS.has(tld)) return { url: `${TUCOWS_RDAP}${encoded}`, source: 'tucows_rdap', tld };
  if (CENTRALNIC_TLDS.has(tld)) return { url: `https://rdap.centralnic.com/${tld}/domain/${encoded}`, source: 'centralnic_rdap', tld };
  if (NIC_RDAP_TLDS.has(tld)) return { url: `https://rdap.nic.${tld}/domain/${encoded}`, source: 'nic_rdap', tld };
  return null;
}
