#!/usr/bin/env node
/**
 * searchBAR — download REAL San Diego bars from OpenStreetMap into the spreadsheet
 *
 * Usage:
 *   node scripts/fetch-bars.mjs                    # writes/updates data/bars.csv
 *   node scripts/fetch-bars.mjs --out my-bars.csv
 *
 * What you get: one row per bar, pub, nightclub and beer garden in the San Diego area,
 * with bar_name, address, neighborhood, latitude and longitude filled in.
 * music_type, vibe and best_days are left blank — OpenStreetMap doesn't have them.
 * Your team fills those in, then runs the ingestion (npm run ingest:bars -- data/bars.csv).
 *
 * Safe to re-run: if the file already exists, every row in it is kept exactly as is
 * (including what your team filled in) and only bars that aren't in it yet are added.
 * A backup of the old file is saved next to it as .bak first.
 *
 * Extra columns (osm_id, type, website, opening_hours, notes) are there to help whoever
 * fills in the sheet; the ingestion ignores them.
 *
 * No API key needed. Data © OpenStreetMap contributors (ODbL) — credit it on the site's map.
 */

import { readFile, writeFile, copyFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'csv-parse/sync';
import { ZIP_TO_NEIGHBORHOOD } from './ingest-bars.mjs';

// ZIP codes that belong to a city other than San Diego (used when OpenStreetMap gives
// a ZIP but no city — e.g. 91910 is Chula Vista, not San Diego).
export const ZIP_TO_CITY = {
  92118: 'Coronado', 91941: 'La Mesa', 91942: 'La Mesa', 91945: 'Lemon Grove',
  91950: 'National City', 91910: 'Chula Vista', 91911: 'Chula Vista', 91913: 'Chula Vista',
  91914: 'Chula Vista', 91915: 'Chula Vista', 91932: 'Imperial Beach', 91902: 'Bonita',
  91977: 'Spring Valley', 92019: 'El Cajon', 92020: 'El Cajon', 92021: 'El Cajon',
  92071: 'Santee', 92014: 'Del Mar', 92075: 'Solana Beach', 92040: 'Lakeside', 92064: 'Poway',
};

// Cities inside the download area. An address naming any other city (OpenStreetMap
// sometimes has e.g. "Carlsbad" on a bar in Mission Valley) is flagged for checking.
const AREA_CITIES = new Set([
  'san diego', 'la jolla', ...Object.values(ZIP_TO_CITY).map((c) => c.toLowerCase()),
  'casa de oro', 'mount helix', 'rancho santa fe',
]);

// South, West, North, East. Covers San Diego from La Jolla/UTC down to the border,
// and east past SDSU to La Mesa / El Cajon. Coronado, Chula Vista etc. included.
export const SAN_DIEGO_BBOX = [32.56, -117.29, 32.98, -116.93];
const AMENITIES = ['bar', 'pub', 'nightclub', 'biergarten'];

// Public Overpass API servers (OpenStreetMap's query service). Tried in order.
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

export const COLUMNS = [
  'bar_name', 'neighborhood', 'address', 'music_type', 'vibe', 'best_days', 'latitude', 'longitude',
  'osm_id', 'type', 'website', 'opening_hours', 'notes',
];

export function buildQuery(bbox = SAN_DIEGO_BBOX) {
  return `[out:json][timeout:120];
nwr["amenity"~"^(${AMENITIES.join('|')})$"](${bbox.join(',')});
out center tags;`;
}

const clean = (v) => (v ?? '').toString().replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------
// OpenStreetMap element -> spreadsheet row
// ---------------------------------------------------------------------------
export function elementToRow(el) {
  const t = el.tags ?? {};
  const name = clean(t.name);
  if (!name) return null;

  const zip = clean(t['addr:postcode']).slice(0, 5);
  const osmCity = clean(t['addr:city']);
  const zipCity = ZIP_TO_CITY[zip];
  const city = osmCity || zipCity || 'San Diego';
  const street = [clean(t['addr:housenumber']), clean(t['addr:street'])].filter(Boolean).join(' ');
  let address = '';
  if (clean(t['addr:full'])) address = clean(t['addr:full']);
  else if (t['addr:housenumber'] && t['addr:street']) address = `${street}, ${city}, CA${zip ? ` ${zip}` : ''}`;

  const cityInArea = !osmCity || AREA_CITIES.has(osmCity.toLowerCase());
  const neighborhood = clean(t['addr:suburb']) || clean(t['addr:neighbourhood'])
    || ZIP_TO_NEIGHBORHOOD[zip] || (osmCity && cityInArea && city !== 'San Diego' ? city : '');
  // Which city this ZIP belongs to, if we know the ZIP at all.
  const expectedCity = zipCity ?? (ZIP_TO_NEIGHBORHOOD[zip] ? 'San Diego' : null);

  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;

  const notes = [];
  if (!address) notes.push('No street address in OpenStreetMap — please add it');
  else if (!zip) notes.push('Address has no ZIP — please add it');
  if (!neighborhood) notes.push('Neighborhood unknown — please add it');
  if (!cityInArea) {
    notes.push(`Address says "${osmCity}", which is outside San Diego, but the map pin is in the San Diego area — check the address`);
  } else if (osmCity && expectedCity && expectedCity.toLowerCase() !== osmCity.toLowerCase()
      && !(osmCity.toLowerCase() === 'la jolla' && expectedCity === 'San Diego')) { // La Jolla is part of San Diego
    notes.push(`City "${osmCity}" doesn't match ZIP ${zip} (that's ${expectedCity}) — check the address`);
  }

  return {
    bar_name: name,
    neighborhood,
    address,
    music_type: '',
    vibe: '',
    best_days: '',
    latitude: lat != null ? Number(lat.toFixed(6)) : '',
    longitude: lon != null ? Number(lon.toFixed(6)) : '',
    osm_id: `${el.type}/${el.id}`,
    type: t.amenity ?? '',
    website: clean(t.website || t['contact:website']),
    opening_hours: clean(t.opening_hours),
    notes: notes.join('; '),
  };
}

/** Turn an Overpass response into clean, de-duplicated, sorted rows. */
export function elementsToRows(elements) {
  let unnamed = 0;
  const byKey = new Map();
  for (const el of elements) {
    const row = elementToRow(el);
    if (!row) { unnamed++; continue; }
    // The same bar is sometimes mapped twice (a point AND its building). Treat as one,
    // preferring the copy that has an address.
    const where = row.address.toLowerCase()
      || `${Number(row.latitude).toFixed(3)},${Number(row.longitude).toFixed(3)}`;
    const key = `${row.bar_name.toLowerCase()}|${where}`;
    const prev = byKey.get(key);
    if (!prev || (!prev.address && row.address)) byKey.set(key, row);
  }
  const rows = [...byKey.values()];

  // The database allows one bar per address and one bar per name — flag clashes now,
  // so they're fixed in the sheet instead of failing during ingestion.
  const flag = (field, msg) => {
    const groups = new Map();
    for (const r of rows) {
      const k = r[field].toLowerCase();
      if (k) groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (const r of group) {
        const others = group.filter((o) => o !== r).map((o) => (field === 'address' ? o.bar_name : o.address || o.osm_id));
        r.notes = [r.notes, `${msg}: ${others.join(', ')}`].filter(Boolean).join('; ');
      }
    }
  };
  flag('address', 'Same address as another bar (database allows one per address — keep one or add a suite #)');
  flag('bar_name', 'Same name as another bar (database needs unique names — e.g. add the neighborhood)');

  rows.sort((a, b) => (!a.neighborhood - !b.neighborhood)
    || a.neighborhood.localeCompare(b.neighborhood) || a.bar_name.localeCompare(b.bar_name));
  return { rows, unnamed };
}

// ---------------------------------------------------------------------------
// Merge into the existing sheet without touching anything already there
// ---------------------------------------------------------------------------
export function mergeIntoSheet(existingRows, downloadedRows) {
  const isExample = (r) => /^example\b/i.test(clean(r.bar_name ?? r.name));
  const kept = existingRows.filter((r) => !isExample(r));
  const removedExamples = existingRows.length - kept.length;

  const seen = { osm: new Set(), address: new Set(), name: new Set() };
  for (const r of kept) {
    if (clean(r.osm_id)) seen.osm.add(clean(r.osm_id));
    if (clean(r.address)) seen.address.add(clean(r.address).toLowerCase());
    if (clean(r.bar_name)) seen.name.add(clean(r.bar_name).toLowerCase());
  }
  const added = downloadedRows.filter((r) => !seen.osm.has(r.osm_id)
    && !(r.address && seen.address.has(r.address.toLowerCase()))
    && !seen.name.has(r.bar_name.toLowerCase()));

  return { rows: [...kept, ...added], added: added.length, kept: kept.length, removedExamples };
}

export function toCsv(rows, columns) {
  const cell = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------
// Overpass sends errors as an HTML/XML page: "<strong>Error</strong>: runtime error: ...".
// Pull out that sentence so people see the real reason.
export function overpassErrorText(body) {
  const m = body.match(/Error<\/strong>:?\s*([\s\S]*?)<\/p>/i);
  const text = (m ? m[1] : body).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, 200) || 'empty response';
}

// "Busy" problems are worth waiting out; anything else, move on to the next server.
const BUSY = /rate_limited|timed out|timeout|too busy|load|dispatcher|out of memory/i;
const RETRY_STATUSES = new Set([429, 502, 503, 504]);

export async function download(query, endpoints, { attempts = 3, delayMs = 15_000, log = console.log } = {}) {
  const problems = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const url of endpoints) {
    const host = new URL(url).host;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let msg;
      let busy = false;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'searchBAR student project (bar list import)',
          },
          body: new URLSearchParams({ data: query }),
          signal: AbortSignal.timeout(180_000),
        });
        const body = await res.text();
        let json = null;
        try { json = JSON.parse(body); } catch { /* not JSON: an error page */ }

        if (!res.ok || !json) {
          const detail = overpassErrorText(body);
          msg = `${res.ok ? 'error page' : `HTTP ${res.status}`}: ${detail}`;
          busy = RETRY_STATUSES.has(res.status) || BUSY.test(detail);
        } else if (json.remark && /error|timed out|runtime/i.test(json.remark)) {
          // Overpass reports timeouts/overload as a "remark" on an otherwise normal response.
          msg = json.remark;
          busy = BUSY.test(json.remark);
        } else if (!Array.isArray(json.elements)) {
          msg = 'unexpected response';
        } else {
          log(`Downloading from ${host} ... ok (${json.elements.length} places)`);
          return json.elements;
        }
      } catch (err) {
        // Node's fetch hides the real reason (no internet, DNS, timeout) in err.cause.
        const why = { ENOTFOUND: 'no internet connection or DNS problem', ECONNREFUSED: 'connection refused',
          ECONNRESET: 'connection dropped', UND_ERR_CONNECT_TIMEOUT: 'connection timed out' }[err.cause?.code];
        busy = err.name === 'TimeoutError' || err.cause?.code === 'ECONNRESET';
        msg = err.name === 'TimeoutError' ? 'took too long (server busy)'
          : `${err.message}${why ? ` (${why})` : err.cause?.message ? ` (${err.cause.message})` : ''}`;
      }

      const retry = busy && attempt < attempts;
      log(`Downloading from ${host} ... failed: ${msg}`);
      if (retry) {
        const wait = delayMs * attempt;
        log(`  Server busy — waiting ${Math.round(wait / 1000)}s and trying again (attempt ${attempt + 1} of ${attempts})...`);
        await sleep(wait);
      } else {
        problems.push(`${host}: ${msg}`);
        break;
      }
    }
  }
  throw new Error(`Could not download from OpenStreetMap — all servers are busy or down right now.
Wait a few minutes and run it again. (Check https://overpass-api.de/api/status if it keeps happening.)
  ${problems.join('\n  ')}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
export async function main(args = process.argv.slice(2)) {
  const outIdx = args.indexOf('--out');
  const out = outIdx >= 0 ? args[outIdx + 1] : 'data/bars.csv';
  const endpoints = process.env.OVERPASS_URL ? [process.env.OVERPASS_URL] : ENDPOINTS;

  let elements;
  try {
    elements = await download(buildQuery(), endpoints, {
      delayMs: Number(process.env.OVERPASS_RETRY_DELAY_MS) || 15_000, // tests shorten the wait
    });
  } catch (err) {
    console.error(`\n${err.message}`);
    return 1;
  }
  const { rows: downloaded, unnamed } = elementsToRows(elements);

  let existing = [];
  let extraColumns = [];
  if (existsSync(out)) {
    existing = parse(await readFile(out, 'utf8'), { columns: true, skip_empty_lines: true, bom: true });
    extraColumns = existing.length ? Object.keys(existing[0]).filter((c) => !COLUMNS.includes(c)) : [];
    await copyFile(out, `${out}.bak`);
  }

  const { rows, added, kept, removedExamples } = mergeIntoSheet(existing, downloaded);
  await mkdir(path.dirname(out) || '.', { recursive: true });
  await writeFile(out, toCsv(rows, [...COLUMNS, ...extraColumns]));

  const noAddress = rows.filter((r) => !clean(r.address)).length;
  const toFill = rows.filter((r) => !clean(r.music_type) && !clean(r.best_days)).length;
  console.log(`\nFound ${downloaded.length} bar(s) in OpenStreetMap${unnamed ? ` (${unnamed} unnamed place(s) skipped)` : ''}.`);
  if (existing.length) console.log(`Kept all ${kept} row(s) already in ${out} unchanged (backup: ${out}.bak).`);
  if (removedExamples) console.log(`Removed ${removedExamples} example row(s) left over from the template.`);
  console.log(`Added ${added} new bar(s). ${out} now has ${rows.length} bar(s).`);
  console.log(`\nNext: open ${out} and fill in music_type and best_days (vibe is optional).`);
  console.log(`  ${toFill} bar(s) still need them. Rows left blank are simply skipped when you load.`);
  if (noAddress) {
    console.log(`  ${noAddress} bar(s) have no street address in OpenStreetMap. To look most of them up from their`);
    console.log(`  map location automatically (about ${Math.ceil(noAddress * 1.2 / 60)} min), run:  npm run fill:addresses`);
  }
  console.log(`Then: npm run ingest:bars -- ${out} --dry-run`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }).catch((err) => { console.error(err); process.exit(1); });
}
