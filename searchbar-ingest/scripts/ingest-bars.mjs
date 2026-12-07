#!/usr/bin/env node
/**
 * searchBAR — bar ingestion script
 *
 * Reads bars from a CSV file (or a published Google Sheet CSV link),
 * cleans and validates every row against our schema (supabase/schema.sql),
 * and upserts them into the Supabase `bars` table.
 *
 * Usage:
 *   node scripts/ingest-bars.mjs data/bars.csv               # ingest a local CSV
 *   node scripts/ingest-bars.mjs "https://docs.google.com/...output=csv"
 *   node scripts/ingest-bars.mjs data/bars.csv --dry-run     # validate only, no DB writes
 *
 * Env vars (only needed without --dry-run):
 *   SUPABASE_URL               e.g. https://abcd1234.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY  Settings -> API -> service_role (keep secret! never commit it
 *                              and never put it in the React app)
 *
 * Re-running is safe: bars are matched on `address`, so existing bars are
 * updated instead of duplicated.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parse } from 'csv-parse/sync';
import { createClient } from '@supabase/supabase-js';

// ---------------------------------------------------------------------------
// Enums — must match the Postgres enums in supabase/schema.sql
// ---------------------------------------------------------------------------
export const MUSIC_TYPES = ['HIP_HOP', 'EDM', 'TOP_40', 'ROCK', 'COUNTRY', 'LATIN_MIXED'];
export const VIBES = ['COLLEGE_BAR', 'UPSCALE', 'SPEAKEASY', 'RESTAURANT_BAR', 'CLUB'];
export const DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

// Friendly spellings people will type in a spreadsheet / Google Form.
const MUSIC_ALIASES = {
  HIPHOP: 'HIP_HOP', RAP: 'HIP_HOP', RNB: 'HIP_HOP',
  ELECTRONIC: 'EDM', HOUSE: 'EDM', TECHNO: 'EDM', ED: 'EDM',
  TOP40: 'TOP_40', POP: 'TOP_40',
  LATIN: 'LATIN_MIXED', REGGAETON: 'LATIN_MIXED', LATINMIXED: 'LATIN_MIXED',
};
const VIBE_ALIASES = {
  COLLEGE: 'COLLEGE_BAR', DIVE: 'COLLEGE_BAR', DIVEBAR: 'COLLEGE_BAR',
  RESTAURANT: 'RESTAURANT_BAR', NIGHTCLUB: 'CLUB',
};

// Column headers we accept for each field (lower-cased, punctuation stripped).
// Lets the script read a hand-made CSV *or* a Google Form response sheet.
const HEADER_ALIASES = {
  bar_name: ['bar_name', 'barname', 'name', 'bar', 'bar name'],
  neighborhood: ['neighborhood', 'neighbourhood', 'area', 'location'],
  address: ['address', 'street address', 'full address'],
  music_type: ['music_type', 'musictype', 'music', 'music type'],
  vibe: ['vibe', 'vibes', 'atmosphere'],
  best_days: ['best_days', 'bestdays', 'best days', 'best days to go', 'days'],
  latitude: ['latitude', 'lat'],
  longitude: ['longitude', 'lng', 'lon', 'long'],
};

// Fallback when a row has no neighborhood: derive it from the ZIP code.
// (Several neighborhoods share a ZIP, so a few labels name the main ones.)
export const ZIP_TO_NEIGHBORHOOD = {
  // City of San Diego
  92101: 'Downtown / Gaslamp', 92102: 'Golden Hill', 92103: 'Hillcrest',
  92104: 'North Park', 92105: 'City Heights', 92106: 'Point Loma',
  92107: 'Ocean Beach', 92108: 'Mission Valley', 92109: 'Pacific Beach',
  92110: 'Old Town', 92111: 'Kearny Mesa / Linda Vista', 92113: 'Barrio Logan',
  92114: 'Encanto', 92115: 'College Area', 92116: 'Normal Heights',
  92117: 'Clairemont', 92119: 'San Carlos', 92120: 'Allied Gardens / Del Cerro',
  92121: 'Sorrento Valley', 92122: 'University City', 92123: 'Serra Mesa',
  92124: 'Tierrasanta', 92126: 'Mira Mesa', 92127: 'Rancho Bernardo',
  92128: 'Rancho Bernardo', 92129: 'Rancho Penasquitos', 92130: 'Carmel Valley',
  92131: 'Scripps Ranch', 92139: 'Paradise Hills', 92154: 'Otay Mesa',
  92173: 'San Ysidro', 92037: 'La Jolla',
  // Nearby cities
  92118: 'Coronado', 91941: 'La Mesa', 91942: 'La Mesa', 91945: 'Lemon Grove',
  91950: 'National City', 91910: 'Chula Vista', 91911: 'Chula Vista',
  91913: 'Chula Vista', 91914: 'Chula Vista', 91915: 'Chula Vista',
  91932: 'Imperial Beach', 91977: 'Spring Valley', 92019: 'El Cajon',
  92020: 'El Cajon', 92021: 'El Cajon', 92071: 'Santee', 92014: 'Del Mar',
  92075: 'Solana Beach',
};

// ---------------------------------------------------------------------------
// Normalizers
// ---------------------------------------------------------------------------
const clean = (v) => (v ?? '').toString().replace(/\s+/g, ' ').trim();
const key = (v) => clean(v).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');

export function toEnum(value, allowed, aliases) {
  const k = key(value);
  if (!k) return null;
  if (allowed.includes(k)) return k;
  return aliases[k.replace(/_/g, '')] ?? aliases[k] ?? undefined; // undefined = invalid
}

// Every spelling of a day we accept (plurals like "Thursdays" are handled below).
const DAY_WORDS = {
  MON: 'MON', MONDAY: 'MON',
  TUE: 'TUE', TUES: 'TUE', TUESDAY: 'TUE',
  WED: 'WED', WEDS: 'WED', WEDNESDAY: 'WED',
  THU: 'THU', THUR: 'THU', THURS: 'THU', THURSDAY: 'THU',
  FRI: 'FRI', FRIDAY: 'FRI',
  SAT: 'SAT', SATURDAY: 'SAT',
  SUN: 'SUN', SUNDAY: 'SUN',
};
const dayOf = (word) => DAY_WORDS[word] ?? DAY_WORDS[word.replace(/S$/, '')];

export function toDays(value) {
  const text = clean(value)
    // "Mon - Thu", "Mon–Thu", "Mon to Thu", "Mon through Thu" -> "Mon-Thu"
    .replace(/\s*(?:-|–|—|\bto\b|\bthrough\b|\bthru\b)\s*/gi, '-');
  const parts = text.split(/[,;/|&]|\band\b|\s+/i).map((p) => p.trim()).filter(Boolean);
  const days = new Set();
  const bad = [];
  for (const part of parts) {
    const k = key(part);
    if (k === 'WEEKEND' || k === 'WEEKENDS') { days.add('FRI'); days.add('SAT'); continue; }
    const ends = part.split('-').map(key);
    if (ends.length === 2 && dayOf(ends[0]) && dayOf(ends[1])) {
      // Range: walk forward from start to end, wrapping past Sunday (Fri-Sun, Sat-Mon).
      let i = DAYS.indexOf(dayOf(ends[0]));
      const end = DAYS.indexOf(dayOf(ends[1]));
      days.add(DAYS[i]);
      while (i !== end) { i = (i + 1) % 7; days.add(DAYS[i]); }
      continue;
    }
    const d = dayOf(k);
    d ? days.add(d) : bad.push(k);
  }
  return { days: DAYS.filter((d) => days.has(d)), bad }; // keep Mon..Sun order
}

export function toTitleCase(s) {
  return clean(s).replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

export function toCoord(value, min, max) {
  const s = clean(value);
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
}

// ---------------------------------------------------------------------------
// Row -> bar record (returns { bar } or { errors })
// ---------------------------------------------------------------------------
export function mapHeaders(headers) {
  const norm = (h) => clean(h).toLowerCase().replace(/[^a-z0-9_ ]/g, '');
  const map = {};
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    const found = headers.find((h) => aliases.includes(norm(h)));
    if (found) map[field] = found;
  }
  return map;
}

// A downloaded bar nobody has filled in yet: both music_type and best_days are blank.
// These are skipped quietly (not errors) so a half-finished sheet can still be loaded.
export function isUnfilled(row, cols) {
  const get = (f) => (cols[f] ? clean(row[cols[f]]) : '');
  return !get('music_type') && !get('best_days');
}

export function buildBar(row, cols) {
  const get = (f) => (cols[f] ? row[cols[f]] : '');
  const errors = [];

  const bar_name = clean(get('bar_name'));
  if (!bar_name) errors.push('bar_name is required');
  if (/^example\b/i.test(bar_name)) {
    return { errors: ['this is an example row from the template, not a real bar — delete it from the sheet'] };
  }

  const address = clean(get('address'));
  if (!address) errors.push('address is required');

  let neighborhood = toTitleCase(get('neighborhood'));
  if (!neighborhood) {
    const zip = address.match(/\b(9\d{4})\b/)?.[1];
    neighborhood = ZIP_TO_NEIGHBORHOOD[zip] ?? '';
  }
  if (!neighborhood) errors.push('neighborhood is required (and could not be derived from the ZIP code)');

  const music_type = toEnum(get('music_type'), MUSIC_TYPES, MUSIC_ALIASES);
  if (music_type === null) errors.push('music_type is required');
  if (music_type === undefined) errors.push(`music_type "${clean(get('music_type'))}" is not one of ${MUSIC_TYPES.join(', ')}`);

  const vibe = toEnum(get('vibe'), VIBES, VIBE_ALIASES);
  if (vibe === undefined) errors.push(`vibe "${clean(get('vibe'))}" is not one of ${VIBES.join(', ')}`);

  const { days: best_days, bad } = toDays(get('best_days'));
  if (bad.length) errors.push(`best_days has unknown value(s): ${bad.join(', ')}`);
  if (!best_days.length) errors.push('best_days needs at least one day');

  const latitude = toCoord(get('latitude'), -90, 90);
  const longitude = toCoord(get('longitude'), -180, 180);
  if (latitude === undefined || longitude === undefined) errors.push('latitude/longitude is not a valid number');
  else if ((latitude === null) !== (longitude === null)) errors.push('latitude and longitude must both be filled in (or both left blank)');

  if (errors.length) return { errors };
  return {
    bar: {
      bar_name, neighborhood, address, music_type, vibe, best_days,
      latitude, longitude, updated_at: new Date().toISOString(),
    },
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
export async function loadCsv(source) {
  if (/^https?:\/\//i.test(source)) {
    const res = await fetch(source);
    if (!res.ok) throw new Error(`Could not download ${source}: HTTP ${res.status}`);
    return res.text();
  }
  return readFile(source, 'utf8');
}

// True for the publishable/anon key (new "sb_publishable_..." or a legacy JWT with role "anon").
export function isPublicKey(k) {
  if (k.startsWith('sb_publishable_')) return true;
  try {
    return JSON.parse(Buffer.from(k.split('.')[1], 'base64url').toString()).role === 'anon';
  } catch {
    return false;
  }
}

export async function main(args = process.argv.slice(2)) {
  // Load .env from the current folder if there is one (works on Windows, Mac and Linux).
  // Variables already set in the terminal take priority.
  try { process.loadEnvFile('.env'); } catch { /* no .env file — that's fine */ }

  const dryRun = args.includes('--dry-run');
  const source = args.find((a) => !a.startsWith('--'));
  if (!source) {
    console.error('Usage: node scripts/ingest-bars.mjs <file.csv | csv-url> [--dry-run]');
    process.exit(1);
  }

  const rows = parse(await loadCsv(source), { columns: true, skip_empty_lines: true, trim: true, bom: true });
  if (!rows.length) { console.log('No rows found.'); return; }

  const cols = mapHeaders(Object.keys(rows[0]));
  const missingCols = ['bar_name', 'address'].filter((c) => !cols[c]);
  if (missingCols.length) {
    console.error(`CSV is missing required column(s): ${missingCols.join(', ')}. Found: ${Object.keys(rows[0]).join(', ')}`);
    process.exit(1);
  }

  // Validate + de-duplicate within the file (same address = same bar; last row wins).
  const rejects = [];
  let unfilled = 0;
  let valid = [];
  rows.forEach((row, i) => {
    const line = i + 2; // +1 header, +1 for 1-based
    if (isUnfilled(row, cols) && !/^example\b/i.test(clean(row[cols.bar_name]))) { unfilled++; return; }
    const { bar, errors } = buildBar(row, cols);
    if (errors) { rejects.push({ line, row, errors }); return; }
    valid.push({ line, row, bar });
  });

  // The database allows one bar per address and one per name. Two rows that clash would
  // otherwise silently overwrite each other, so refuse BOTH and say which lines.
  const clashing = new Map(); // entry -> errors
  for (const field of ['address', 'bar_name']) {
    const groups = new Map();
    for (const v of valid) {
      const k = v.bar[field].toLowerCase();
      groups.set(k, [...(groups.get(k) ?? []), v]);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (const v of group) {
        const others = group.filter((o) => o !== v).map((o) => `line ${o.line} (${o.bar.bar_name})`).join(', ');
        const what = field === 'address' ? 'same address' : 'same name';
        clashing.set(v, [...(clashing.get(v) ?? []), `${what} as ${others} — the database allows only one; fix one of them (npm run clean:bars does this automatically)`]);
      }
    }
  }
  for (const [v, errors] of clashing) rejects.push({ line: v.line, row: v.row, errors });
  rejects.sort((a, b) => a.line - b.line);
  valid = valid.filter((v) => !clashing.has(v));

  console.log(`\nRead ${rows.length} row(s): ${valid.length} valid, ${rejects.length} rejected`
    + (unfilled ? `, ${unfilled} skipped (music_type and best_days not filled in yet).` : '.'));
  for (const r of rejects) console.log(`  ✗ line ${r.line} (${clean(r.row[cols.bar_name]) || 'no name'}): ${r.errors.join('; ')}`);

  if (rejects.length) {
    const out = 'data/rejected-bars.json';
    await mkdir('data', { recursive: true });
    await writeFile(out, JSON.stringify(rejects, null, 2));
    console.log(`  Rejected rows saved to ${out} — fix them in the sheet and re-run.`);
  }

  if (dryRun) {
    console.log('\n--dry-run: nothing written. Valid rows would be:');
    console.table(valid.map(({ bar }) => ({
      name: bar.bar_name, hood: bar.neighborhood, music: bar.music_type,
      vibe: bar.vibe ?? '', days: bar.best_days.join(','),
    })));
    return;
  }

  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error('\nSet SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or use --dry-run).');
    console.error('Easiest: copy .env.example to .env and fill it in. See README.md.');
    process.exit(1);
  }
  if (isPublicKey(SUPABASE_SERVICE_ROLE_KEY)) {
    console.error('\nThat is the PUBLISHABLE (anon) key — the one the website uses. It is not allowed to add bars.');
    console.error('Use the SECRET key instead: Supabase Dashboard -> Project Settings -> API Keys -> "sb_secret_..." (or the legacy "service_role" key).');
    process.exit(1);
  }
  console.log(`\nWriting to ${SUPABASE_URL} ...`);
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

  // Bars are matched by address. If the database already has a DIFFERENT bar at this
  // address, loading would overwrite it — refuse, unless this really is the same bar renamed.
  const allowRenames = args.includes('--allow-renames');
  const existingByAddress = new Map();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('bars').select('address, bar_name').range(from, from + 999);
    if (error) {
      const badKey = /JWS|JWT|Invalid API key|invalid.*key|401|unauthorized/i.test(`${error.message} ${error.code ?? ''}`);
      console.error(badKey
        ? '\nSupabase rejected the key. Check SUPABASE_SERVICE_ROLE_KEY is this project\'s SECRET key (sb_secret_...) and SUPABASE_URL is the right project.'
        : `\nCould not read the existing bars: ${error.message}`);
      console.error('Nothing was written.');
      process.exitCode = 1;
      return;
    }
    for (const b of data) existingByAddress.set(b.address, b.bar_name);
    if (data.length < 1000) break;
  }

  // One upsert per bar, so one bad row (e.g. a bar_name clash) doesn't sink the batch.
  let ok = 0;
  let failed = 0;
  let renamed = 0;
  for (const { line, bar } of valid) {
    const current = existingByAddress.get(bar.address);
    if (current !== undefined && current.toLowerCase() !== bar.bar_name.toLowerCase()) {
      if (!allowRenames) {
        failed++;
        console.log(`  ✗ line ${line} ${bar.bar_name}: the database already has "${current}" at ${bar.address}. Loading would replace it.`);
        console.log('      If it is the same bar with a new name, re-run with --allow-renames. If it is a different bar, fix its address.');
        continue;
      }
      renamed++;
      console.log(`  ↺ line ${line}: renaming "${current}" to "${bar.bar_name}" (--allow-renames)`);
    }
    const { error } = await supabase.from('bars').upsert(bar, { onConflict: 'address' });
    if (error) {
      failed++;
      const hint = error.code === '23505' ? ' (another bar already has this name)' : '';
      console.log(`  ✗ line ${line} ${bar.bar_name}: ${error.message}${hint}`);
    } else {
      ok++;
    }
  }
  console.log(`\nDone: ${ok} bar(s) inserted/updated${renamed ? ` (${renamed} renamed)` : ''}, ${failed} failed, ${rejects.length} rejected before upload.`);
  if (failed || rejects.length) process.exitCode = 1;
}

// Only run when executed directly (not when imported by the tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
