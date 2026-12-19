/* Synchronize product facts from public One Piece Card Game product pages. */
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
process.loadEnvFile(path.join(root, '../mytcg-hub/.env.local'));
const write = process.argv.includes('--write');
const inspect = process.argv.includes('--inspect');
const argument = (name) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const requestedLanguage = argument('--language')?.toUpperCase();
const requestedCode = argument('--code')?.toUpperCase().replace(/-/g, '');
const strapiUrl = (process.env.STRAPI_URL || process.env.NEXT_PUBLIC_STRAPI_URL || 'http://localhost:1337').replace(/\/$/, '').replace(/\/api$/, '').replace('127.0.0.1', 'localhost');
const token = process.env.STRAPI_API_TOKEN;

if (!token) throw Error('Missing STRAPI_API_TOKEN');

const normalizeCode = (value) => String(value || '').toUpperCase().replace(/-/g, '');

function productType(code) {
  if (code.startsWith('PRB')) return 'PREMIUM_BOOSTER';
  if (code.startsWith('EB')) return 'EXTRA_BOOSTER';
  if (code.startsWith('ST') || code.startsWith('SD')) return 'STARTER_DECK';
  return code.startsWith('OP') ? 'BOOSTER' : 'OTHER';
}

function productUrlCandidates(language, code) {
  const base = language === 'FR' ? 'https://fr.onepiece-cardgame.com' : language === 'JP' ? 'https://www.onepiece-cardgame.com' : 'https://en.onepiece-cardgame.com';
  const normalized = normalizeCode(code).toLowerCase();
  return /^(st|sd)\d+$/.test(normalized)
    ? [`${base}/products/${normalized}.html`, `${base}/products/${normalized}/`]
    : [`${base}/products/boosters/${normalized}/`, `${base}/products/${normalized}/`, `${base}/products/${normalized}.html`];
}

const catalogueCache = new Map();

async function catalogueUrls(language, type) {
  const cacheKey = `${language}:${type}`;
  if (catalogueCache.has(cacheKey)) return catalogueCache.get(cacheKey);
  const base = language === 'FR' ? 'https://fr.onepiece-cardgame.com' : language === 'JP' ? 'https://www.onepiece-cardgame.com' : 'https://en.onepiece-cardgame.com';
  const subcategory = type === 'STARTER_DECK' ? 'decks' : 'boosters';
  const urls = new Map();
  for (let page = 1; page <= 20; page += 1) {
    const response = await request(`${base}/products/?subcategory=${subcategory}&page=${page}&view=normal`, { headers: { 'User-Agent': 'MYTCG-HUB official product sync/1.0 (+https://mytcghub.com)' } });
    const html = await response.text();
    const links = [...html.matchAll(/href=["']([^"']+)["']/gi)].map((match) => new URL(match[1], response.url));
    const productLinks = links.filter((link) => link.hostname === new URL(base).hostname && /\/products\//.test(link.pathname));
    const before = urls.size;
    for (const link of productLinks) {
      const match = link.pathname.toUpperCase().match(/(?:PRB|OP|EB|ST|SD)-?(\d{2})/);
      if (match) urls.set(link.pathname.toUpperCase().match(/(?:PRB|OP|EB|ST|SD)-?\d{2}/)?.[0].replace(/-/g, '') || '', link.href);
    }
    if (!productLinks.length || (page > 1 && urls.size === before)) break;
  }
  catalogueCache.set(cacheKey, urls);
  return urls;
}

const htmlEntities = {
  amp: '&', apos: "'", quot: '"', nbsp: ' ',
  agrave: 'à', acirc: 'â', auml: 'ä', ccedil: 'ç', eacute: 'é', egrave: 'è', ecirc: 'ê', euml: 'ë',
  icirc: 'î', iuml: 'ï', ocirc: 'ô', ouml: 'ö', ugrave: 'ù', ucirc: 'û', uuml: 'ü',
  lsquo: "'", rsquo: "'", ndash: '-', mdash: '-', laquo: '«', raquo: '»',
};

function decodeHtmlEntities(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const normalized = entity.toLowerCase();
    if (normalized.startsWith('#x')) return String.fromCodePoint(Number.parseInt(normalized.slice(2), 16));
    if (normalized.startsWith('#')) return String.fromCodePoint(Number.parseInt(normalized.slice(1), 10));
    return htmlEntities[normalized] || match;
  });
}

function repairMojibake(value) {
  // Some older official pages mix UTF-8 and Latin-1 in their HTML. Only
  // attempt this conversion when the usual malformed UTF-8 markers exist.
  if (!/[ÃÂ]/.test(value)) return value;
  const repaired = Buffer.from(value, 'latin1').toString('utf8');
  return repaired.includes('\uFFFD') ? value : repaired;
}

function linesFromHtml(html) {
  const text = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n');
  return repairMojibake(decodeHtmlEntities(text)).split(/\r?\n/).map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function after(lines, labels) {
  for (let index = 0; index < lines.length; index += 1) {
    if (labels.some((label) => label.test(lines[index]))) return lines.slice(index + 1).find((line) => !labels.some((label) => label.test(line))) || null;
  }
  return null;
}

function section(lines, labels, stops) {
  for (let index = 0; index < lines.length; index += 1) {
    if (!labels.some((label) => label.test(lines[index]))) continue;
    const values = [];
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      if (stops.some((label) => label.test(lines[cursor])) || /^(?:\*|※)/.test(lines[cursor])) break;
      values.push(lines[cursor]);
    }
    if (values.length) return values.join(' ');
  }
  return null;
}

function parseDate(value, language) {
  if (!value) return null;
  const jp = value.match(/(20\d{2})[.年\/-](\d{1,2})[.月\/-](\d{1,2})/);
  if (jp) return `${jp[1]}-${jp[2].padStart(2, '0')}-${jp[3].padStart(2, '0')}`;
  const localized = language === 'FR' ? value.replace(/janvier/i, 'January').replace(/février/i, 'February').replace(/mars/i, 'March').replace(/avril/i, 'April').replace(/mai/i, 'May').replace(/juin/i, 'June').replace(/juillet/i, 'July').replace(/août/i, 'August').replace(/septembre/i, 'September').replace(/octobre/i, 'October').replace(/novembre/i, 'November').replace(/décembre/i, 'December') : value;
  const parsed = Date.parse(localized);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString().slice(0, 10);
}

function parseProduct(html, language, code) {
  const lines = linesFromHtml(html);
  const labels = language === 'FR'
    ? { pre: [/^Date de sortie anticipée$/i], release: [/^Date de sortie$/i], msrp: [/^(?:Prix conseillé|Prix de vente conseillé)$/i], contents: [/^Contenu$/i], rarity: [/^Rareté$/i] }
    : language === 'JP'
      ? { pre: [/^(?:先行発売日|先行販売日)$/], release: [/^発売日$/], msrp: [/^メーカー希望小売価格$/], contents: [/^内容$/], rarity: [/^レアリティ$/] }
      : { pre: [/^Pre-Release$/i], release: [/^Release Date$/i], msrp: [/^MSRP$/i], contents: [/^Contents$/i], rarity: [/^Rarit(?:y|ies)$/i] };
  const all = Object.values(labels).flat();
  return {
    productType: productType(normalizeCode(code)),
    preReleaseDate: parseDate(after(lines, labels.pre), language),
    releaseDate: parseDate(after(lines, labels.release), language),
    msrp: after(lines, labels.msrp),
    contents: section(lines, labels.contents, all),
    rarityBreakdown: section(lines, labels.rarity, all),
    officialNotes: lines.filter((line) => /^(?:\*|※)/.test(line) && !/^(?:\*\s*)?(?:Apple,|Google Play)/i.test(line)).join('\n') || null,
  };
}

async function request(url, init = {}) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw Error(`${init.method || 'GET'} ${url}: HTTP ${response.status}`);
  return response;
}

async function fetchSets() {
  const params = new URLSearchParams({ 'pagination[pageSize]': '100' });
  if (requestedLanguage) params.set('filters[language][$eq]', requestedLanguage);
  const result = [];
  for (let page = 1; ; page += 1) {
    params.set('pagination[page]', String(page));
    const response = await request(`${strapiUrl}/api/sets?${params}`, { headers: { Authorization: `Bearer ${token}` } });
    const payload = await response.json();
    result.push(...payload.data);
    if (page >= payload.meta.pagination.pageCount) break;
  }
  return result.filter((set) => !set.isLegacy && (!requestedCode || normalizeCode(set.code) === requestedCode));
}

async function fetchProduct(language, code) {
  let failure;
  for (const url of productUrlCandidates(language, code)) {
    try {
      const response = await request(url, { headers: { 'User-Agent': 'MYTCG-HUB official product sync/1.0 (+https://mytcghub.com)' }, redirect: 'follow' });
      return { url: response.url, html: await response.text() };
    } catch (error) { failure = error; }
  }
  const discovered = (await catalogueUrls(language, productType(normalizeCode(code)))).get(normalizeCode(code));
  if (discovered) {
    const response = await request(discovered, { headers: { 'User-Agent': 'MYTCG-HUB official product sync/1.0 (+https://mytcghub.com)' }, redirect: 'follow' });
    return { url: response.url, html: await response.text() };
  }
  throw failure;
}

function nonEmpty(data) { return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== null && value !== undefined && value !== '')); }

async function main() {
  const report = { generatedAt: new Date().toISOString(), write, inspect, scope: { language: requestedLanguage || null, code: requestedCode || null, strapiUrl }, scanned: 0, updated: [], unchanged: [], unresolved: [] };
  const sets = await fetchSets();
  report.scanned = sets.length;
  if (inspect) {
    report.sets = sets.map((set) => ({ key: set.key, language: set.language, code: set.code }));
    const output = path.join(root, '.tmp', 'reports', 'official-set-products-inspect.json');
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ scanned: report.scanned, scope: report.scope, report: output }, null, 2));
    return;
  }
  for (const set of sets) {
    try {
      const source = await fetchProduct(set.language, set.code);
      const facts = nonEmpty({ ...parseProduct(source.html, set.language, set.code), officialProductUrl: source.url });
      const changes = Object.fromEntries(Object.entries(facts).filter(([field, value]) => set[field] !== value));
      if (!Object.keys(changes).length) { report.unchanged.push(set.key); continue; }
      report.updated.push({ key: set.key, source: source.url, changes });
      if (write) await request(`${strapiUrl}/api/sets/${encodeURIComponent(set.documentId)}`, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ data: { ...facts, officialProductUpdatedAt: new Date().toISOString() } }) });
    } catch (error) { report.unresolved.push({ key: set.key, code: set.code, language: set.language, error: error instanceof Error ? error.message : String(error) }); }
  }
  const output = path.join(root, '.tmp', 'reports', `official-set-products-${write ? `write-${Date.now()}` : 'dry-run'}.json`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ scanned: report.scanned, updated: report.updated.length, unchanged: report.unchanged.length, unresolved: report.unresolved.length, report: output }, null, 2));
  if (report.unresolved.length) process.exitCode = 1;
}

main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
