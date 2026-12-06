#!/usr/bin/env node
/**
 * fetch-catalog-images.js — Elnour Home catalog image fetcher.
 * ============================================================
 * Downloads real product-design photos for one catalog section, straight
 * from the live Instinct catalog (https://files.instinct.com/i4jbsvlk93f8),
 * so the bot can send them to a customer as Messenger image attachments.
 *
 * How it works (verified 2026-12-06 — this supersedes the earlier
 * "browser-only" assumption):
 *   1. The catalog's data lives in its own app bundle: a GraphQL call
 *      (hostedFileContentLease) returns a signed lease token + the
 *      runtime host; main.js on that host contains every section and
 *      every product (title, size, price, photo file).
 *   2. Image URLs are signed leases that live only ~60 seconds — so the
 *      script requests a FRESH lease, parses main.js, and downloads the
 *      images IMMEDIATELY in the same run, before the lease dies.
 *   3. Downloads run from this VM with plain Node fetch. The lease works
 *      from here (same egress IP as the browser); the Dec-5 "dead URL"
 *      finding was a lease that had already expired by the time curl ran.
 *      A JS browser (Playwright + Firefox, installed in
 *      ../catalog-fetcher) is therefore NOT needed at runtime — it was
 *      used during development to discover this API and remains the
 *      fallback if Instinct ever changes the data format.
 *
 * The catalog link itself is NEVER sent to a customer — only the images.
 * Image quality: curated (named/priced) products have full-resolution
 * photos (e.g. 1024x1536); bulk "photo from our work" products only exist
 * as ~340px files in the catalog — the script downloads the best file the
 * catalog has for each product.
 *
 * Usage:
 *   node fetch-catalog-images.js --section partition [--count 6] [--out DIR]
 *   node fetch-catalog-images.js --list
 *
 * Sections (keys -> catalog section ids):
 *   partition   بارتيشنات ستيل ديكوري      gates       بوابات وسياج
 *   stand       ستاندات ملابس              tables      طربيزات
 *   wall-decor  ديكور حائط ميتال           doors       أبواب حديد
 *   railings    درابزين وسلالم             window      شبابيك حماية
 *   shelves     أرفف ووحدات                lighting    إضاءة
 *   entry       وحدات مدخل                 wardrobe    دواليب وخزائن
 *   grills      شوايات                     beds        أسرّة
 *   swing       كراسي أرجوحة               dining      ركن الطعام والبار
 *   misc        أثاث متنوع
 *
 * Output: one JSON object on stdout with { section, requested, found,
 * downloaded, files: [absolute paths], designs: [{file,title,price,alt}] }
 * — the hook worker parses it. A designs.json manifest is also written
 * next to the images. Human progress goes to stderr.
 */

const fs = require('fs');
const path = require('path');

const CATALOG_URL = 'https://files.instinct.com/i4jbsvlk93f8';
const FILE_ID = 'i4jbsvlk93f8';
const GRAPHQL_URL = 'https://api.instinct.com/-/api/graphql';

const SECTIONS = {
  'wall-decor': { id: 'wall', name: 'ديكور حائط ميتال' },
  partition: { id: 'part', name: 'بارتيشنات ستيل ديكوري' },
  doors: { id: 'doors', name: 'أبواب حديد' },
  gates: { id: 'gates', name: 'بوابات وسياج' },
  railings: { id: 'rails', name: 'درابزين وسلالم' },
  window: { id: 'win', name: 'شبابيك حماية' },
  shelves: { id: 'shelf', name: 'أرفف ووحدات' },
  tables: { id: 'tables', name: 'طربيزات' },
  lighting: { id: 'lighting', name: 'إضاءة' },
  entry: { id: 'entry', name: 'وحدات مدخل' },
  stand: { id: 'racks', name: 'ستاندات ملابس' },
  wardrobe: { id: 'wardrobes', name: 'دواليب وخزائن' },
  grills: { id: 'grill', name: 'شوايات' },
  beds: { id: 'beds', name: 'أسرّة' },
  swing: { id: 'swing', name: 'كراسي أرجوحة' },
  dining: { id: 'dining', name: 'ركن الطعام والبار' },
  misc: { id: 'misc', name: 'أثاث متنوع' },
};

const LEASE_MUTATION = `mutation useHostedFileLeaseMutation($id: ID!, $revisionId: ID) { hostedFileContentLease(id: $id, revisionId: $revisionId) { token runtimeUrl expiresAt revisionId isOwnerUser localStorageScope localStorageSession } }`;

function log(...args) {
  console.error('[fetch-catalog]', ...args);
}

function parseArgs() {
  const args = {};
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === '--list') args.list = true;
    else if (a === '--section') args.section = process.argv[++i];
    else if (a === '--count') args.count = parseInt(process.argv[++i], 10);
    else if (a === '--out') args.out = process.argv[++i];
  }
  return args;
}

// The catalog's signed lease: ~60 seconds, bound to this run.
async function freshLease() {
  const res = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: LEASE_MUTATION, variables: { id: FILE_ID, revisionId: null } }),
  });
  if (!res.ok) throw new Error(`lease request failed: HTTP ${res.status}`);
  const json = await res.json();
  const lease = json && json.data && json.data.hostedFileContentLease;
  if (!lease || !lease.token) throw new Error('no lease token in GraphQL response');
  return lease;
}

function decodeEscapes(s) {
  return s
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

// Extract a [...] literal starting at startIdx (bracket matching that
// skips string contents).
function extractBracket(src, startIdx) {
  let depth = 0;
  let inStr = null;
  let esc = false;
  for (let i = startIdx; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '[' || c === '{') depth++;
    if (c === ']' || c === '}') {
      depth--;
      if (depth === 0) return src.slice(startIdx, i + 1);
    }
  }
  return null;
}

// Split a top-level [...] literal into its {...} object entries.
function splitObjects(arrayLiteral) {
  const out = [];
  let depth = 0;
  let start = -1;
  let inStr = null;
  let esc = false;
  for (let i = 0; i < arrayLiteral.length; i++) {
    const c = arrayLiteral[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '{' || c === '[') {
      if (c === '{' && depth === 1 && start === -1) start = i;
      depth++;
    }
    if (c === '}' || c === ']') {
      depth--;
      if (c === '}' && depth === 1 && start !== -1) {
        out.push(arrayLiteral.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

function fieldStr(obj, name) {
  const m = new RegExp(name + ':\\s*"((?:[^"\\\\]|\\\\.)*)"').exec(obj);
  if (!m) return '';
  return m[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').trim();
}

function fieldNum(obj, name) {
  const m = new RegExp(name + ':\\s*(\\d+)').exec(obj);
  return m ? parseInt(m[1], 10) : null;
}

// Parse main.js into: { sectionId: [ {file,title,detail,size,price,alt} ] }
function parseCatalog(bundle) {
  const src = decodeEscapes(bundle);

  // var NAME = "./assets/FILE" — photo variable -> asset file.
  const varMap = {};
  for (const m of src.matchAll(/var\s+([A-Za-z_$][\w$]*)\s*=\s*"\.\/assets\/([A-Za-z0-9._-]+)"/g)) {
    varMap[m[1]] = m[2];
  }
  if (Object.keys(varMap).length < 100) {
    throw new Error(`catalog bundle format changed: only ${Object.keys(varMap).length} asset vars found`);
  }

  function getArray(varName) {
    const m = new RegExp(`var\\s+${varName}\\s*=\\s*\\[`).exec(src);
    if (!m) return null;
    return extractBracket(src, m.index + m[0].length - 1);
  }

  // One array's entries, in order. Handles curated objects
  // ({photo, title, detail, size, price, alt}) and bulk objects
  // ({src, alt}).
  function arrayEntries(varName) {
    const lit = getArray(varName);
    if (!lit) return [];
    const out = [];
    for (const obj of splitObjects(lit)) {
      const photoVar = (obj.match(/(?:photo|src):\s*([A-Za-z_$][\w$]*)/) || [])[1];
      if (!photoVar || !varMap[photoVar]) continue;
      out.push({
        file: varMap[photoVar],
        title: fieldStr(obj, 'title'),
        detail: fieldStr(obj, 'detail'),
        size: fieldStr(obj, 'size'),
        price: fieldNum(obj, 'price'),
        alt: fieldStr(obj, 'alt'),
      });
    }
    return out;
  }

  // catSections: ordered array names per section id.
  const sections = {};
  const catLit = getArray('catSections');
  if (!catLit) throw new Error('catalog bundle format changed: catSections not found');
  for (const obj of splitObjects(catLit)) {
    const id = fieldStr(obj, 'id');
    const name = fieldStr(obj, 'name');
    if (!id) continue;
    // Ordered references: bulkProducts("...", arrayName) and ...arrayName.
    // NOTE: the spread must not swallow "...bulkProducts(...)" — the
    // negative lookahead keeps the bulkProducts call for its own branch.
    const refs = [];
    for (const m of obj.matchAll(/bulkProducts\([^,]+,\s*([A-Za-z_$][\w$]*)\s*\)|\.\.\.(?!bulkProducts\()([A-Za-z_$][\w$]*)/g)) {
      refs.push(m[1] || m[2]);
    }
    const entries = [];
    const seen = new Set();
    for (const ref of refs) {
      for (const e of arrayEntries(ref)) {
        if (seen.has(e.file)) continue;
        seen.add(e.file);
        entries.push(e);
      }
    }
    sections[id] = { name, entries };
  }
  return sections;
}

function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  for (let i = 2; i < buf.length - 9; i++) {
    if (buf[i] === 0xff && (buf[i + 1] === 0xc0 || buf[i + 1] === 0xc2)) {
      return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    }
  }
  return { w: 0, h: 0 };
}

async function main() {
  const args = parseArgs();

  if (args.list) {
    console.log(JSON.stringify({ sections: SECTIONS }, null, 2));
    return;
  }

  const sectionKey = args.section;
  if (!sectionKey || !SECTIONS[sectionKey]) {
    console.error('Usage: node fetch-catalog-images.js --section <key> [--count N] [--out DIR]');
    console.error('Sections:', Object.keys(SECTIONS).join(', '));
    process.exit(2);
  }
  const section = SECTIONS[sectionKey];
  const count = args.count && args.count > 0 ? args.count : 6;
  const outDir = path.resolve(args.out || path.join(__dirname, 'catalog-images', sectionKey));
  fs.mkdirSync(outDir, { recursive: true });

  const started = Date.now();

  // Lease #1: fetch the catalog bundle.
  log('requesting lease…');
  const lease1 = await freshLease();
  const host = new URL(lease1.runtimeUrl).origin;
  log('downloading catalog data…');
  const bundleRes = await fetch(`${host}/main.js?lease=${encodeURIComponent(lease1.token)}`);
  if (!bundleRes.ok) throw new Error(`main.js fetch failed: HTTP ${bundleRes.status}`);
  const bundle = await bundleRes.text();
  const sections = parseCatalog(bundle);
  const found = sections[section.id];
  if (!found || found.entries.length === 0) {
    throw new Error(`section "${section.name}" (${section.id}) not found or empty in catalog data`);
  }
  log(`section "${found.name}": ${found.entries.length} products`);

  const wanted = found.entries.slice(0, count);

  // Lease #2 (fresh): download the images immediately, in parallel.
  log('requesting fresh lease for downloads…');
  const lease2 = await freshLease();
  const host2 = new URL(lease2.runtimeUrl).origin;

  const files = [];
  const designs = [];
  const failed = [];
  const results = await Promise.all(
    wanted.map(async (entry) => {
      try {
        const url = `${host2}/assets/${entry.file}?lease=${encodeURIComponent(lease2.token)}`;
        const res = await fetch(url);
        if (!res.ok) return { entry, error: `HTTP ${res.status}` };
        const buf = Buffer.from(await res.arrayBuffer());
        const size = jpegSize(buf);
        if (!size || buf.length < 3000) return { entry, error: `not a valid JPEG (${buf.length} bytes)` };
        const dest = path.join(outDir, entry.file);
        fs.writeFileSync(dest, buf);
        return { entry, dest, size };
      } catch (e) {
        return { entry, error: e.message };
      }
    })
  );
  for (const r of results) {
    if (r.dest) {
      files.push(r.dest);
      designs.push({ file: path.basename(r.dest), title: r.entry.title, detail: r.entry.detail, size: r.entry.size, price: r.entry.price, alt: r.entry.alt, dimensions: r.size });
    } else {
      failed.push({ file: r.entry.file, error: r.error });
    }
  }

  fs.writeFileSync(path.join(outDir, 'designs.json'), JSON.stringify({ section: sectionKey, sectionName: found.name, designs }, null, 2), 'utf8');

  const summary = {
    section: sectionKey,
    sectionName: found.name,
    requested: count,
    found: found.entries.length,
    downloaded: files.length,
    failed,
    files,
    designs,
    seconds: Math.round((Date.now() - started) / 1000),
  };
  console.log(JSON.stringify(summary, null, 2));
  if (failed.length > 0) log('WARNING: failed downloads:', JSON.stringify(failed));
}

main().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
