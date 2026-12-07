#!/usr/bin/env node
/**
 * searchBAR — fill in missing street addresses from each bar's map location
 *
 * Usage:
 *   node scripts/fill-addresses.mjs                 # updates data/bars.csv
 *   node scripts/fill-addresses.mjs my-bars.csv
 *
 * For every row with a blank address but a latitude/longitude, asks OpenStreetMap's
 * Nominatim service "what's the street address at this spot?".
 *
 * It is strict on purpose:
 *  - only a full address WITH a house number is used (a bare street name is not an address);
 *  - the address must be within MAX_DISTANCE_M of the bar's map pin, or it's probably
 *    a different building;
 *  - every address it fills in is labelled in the notes column so the team can check it;
 *  - it only fills BLANK cells — existing addresses and anything the team typed are untouched.
 *
 * Nominatim's rules: at most 1 request per second, identify the app. This script follows
 * both. ~4 minutes for 200 bars. Progress is saved as it goes; if it stops, run it again
 * and it continues where it left off.
 *
 * Data © OpenStreetMap contributors (ODbL).
 */

import { readFile, writeFile, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parse } from 'csv-parse/sync';
import { ZIP_TO_NEIGHBORHOOD } from './ingest-bars.mjs';
import { ZIP_TO_CITY, toCsv } from './fetch-bars.mjs';

const NOMINATIM = 'https://nominatim.openstreetmap.org/reverse';
export const MAX_DISTANCE_M = 150;
const USER_AGENT = 'searchBAR student project (address lookup for a bar list)';

// Markers in the notes column. LOOKED_UP / NOT_FOUND also mean "already tried — skip next time".
export const NOTE = {
  missing: 'No street address in OpenStreetMap — please add it',
  lookedUp: (m) => `Address looked up from map location (about ${m} m away) — double-check it`,
  notFound: (why) => `Address lookup: ${why} — please add the address by hand`,
};
const ALREADY_TRIED = /Address looked up from map location|Address lookup:/;

const clean = (v) => (v ?? '').toString().replace(/\s+/g, ' ').trim();

// Distance in meters between two points (haversine).
export function distanceM(lat1, lon1, lat2, lon2) {
  const rad = (d) => (d * Math.PI) / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2
    + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.sqrt(a));
}

/**
 * Turn a Nominatim reverse-lookup result into { address, neighborhood, distance } or { reason }.
 */
export function addressFromResult(result, lat, lon) {
  if (!result || result.error) return { reason: 'no address found near the map pin' };
  const a = result.address ?? {};
  if (a.country_code && a.country_code !== 'us') return { reason: 'map pin is outside the US' };
  if (!a.house_number || !a.road) return { reason: 'no house number found near the map pin' };

  const distance = Math.round(distanceM(lat, lon, Number(result.lat), Number(result.lon)));
  if (!(distance <= MAX_DISTANCE_M)) return { reason: `nearest address is ${distance} m from the map pin, too far to trust` };

  const zip = clean(a.postcode).slice(0, 5);
  const city = clean(a.city || a.town || a.village || a.hamlet) || ZIP_TO_CITY[zip] || 'San Diego';
  // Some places give "123;125" or "123-125" — keep the first number.
  const number = clean(a.house_number).split(/[;,]/)[0];
  const address = `${number} ${clean(a.road)}, ${city}, CA${zip ? ` ${zip}` : ''}`;
  const neighborhood = ZIP_TO_NEIGHBORHOOD[zip] || clean(a.neighbourhood || a.suburb || a.quarter)
    || (city !== 'San Diego' ? city : '');
  return { address, neighborhood, distance };
}

/** One reverse lookup, retrying if Nominatim says it's busy. Returns the JSON, or throws. */
export async function lookup(lat, lon, { url = NOMINATIM, attempts = 3, delayMs = 30_000, log = console.log } = {}) {
  const q = new URL(url);
  q.search = new URLSearchParams({
    format: 'jsonv2', lat: String(lat), lon: String(lon), zoom: '18', layer: 'address', addressdetails: '1',
  });
  for (let attempt = 1; ; attempt++) {
    let busy;
    try {
      const res = await fetch(q, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(30_000) });
      if (res.ok) return await res.json();
      busy = res.status === 429 || res.status >= 500;
      if (!busy || attempt >= attempts) throw new Error(`HTTP ${res.status}${res.status === 403 ? ' (blocked — too many requests; try again tomorrow)' : ''}`);
    } catch (err) {
      if (busy === undefined) { // network problem, not an HTTP status
        if (attempt >= attempts) throw new Error(err.cause?.code === 'ENOTFOUND' ? 'no internet connection' : err.message);
      } else if (!busy || attempt >= attempts) throw err;
    }
    log(`    lookup service busy — waiting ${Math.round((delayMs * attempt) / 1000)}s...`);
    await new Promise((r) => setTimeout(r, delayMs * attempt));
  }
}

// Notes column without the "no address" note (it gets replaced).
const withoutMissing = (notes) => clean(notes).split(/;\s*/).filter((n) => n && n !== NOTE.missing && !/^Neighborhood unknown/.test(n)).join('; ');
const addNote = (notes, note) => [withoutMissing(notes), note].filter(Boolean).join('; ');

export async function main(args = process.argv.slice(2)) {
  const file = args.find((a) => !a.startsWith('--')) ?? 'data/bars.csv';
  if (!existsSync(file)) {
    console.error(`${file} not found. Run "npm run fetch:bars" first.`);
    return 1;
  }
  const url = process.env.NOMINATIM_URL || NOMINATIM;
  const pauseMs = Number(process.env.NOMINATIM_DELAY_MS ?? 1100); // Nominatim: max 1 request/second
  const retryMs = Number(process.env.NOMINATIM_RETRY_MS ?? 30_000);

  const text = await readFile(file, 'utf8');
  const rows = parse(text, { columns: true, skip_empty_lines: true, bom: true });
  if (!rows.length) { console.log('No rows.'); return 0; }
  const columns = Object.keys(rows[0]);
  for (const c of ['address', 'latitude', 'longitude', 'notes']) if (!columns.includes(c)) columns.push(c);

  const todo = rows.filter((r) => !clean(r.address) && clean(r.latitude) && clean(r.longitude) && !ALREADY_TRIED.test(r.notes ?? ''));
  const skippedNoPin = rows.filter((r) => !clean(r.address) && !(clean(r.latitude) && clean(r.longitude))).length;
  if (!todo.length) {
    console.log(`Nothing to look up: every bar in ${file} has an address or was already tried.`);
    return 0;
  }

  await copyFile(file, `${file}.bak`);
  console.log(`Looking up ${todo.length} address(es) — about ${Math.ceil((todo.length * pauseMs) / 60000)} minute(s). Progress is saved as it goes.\n`);

  const save = () => writeFile(file, toCsv(rows, columns));
  let filled = 0;
  let notFound = 0;
  let last = 0;
  for (const [i, row] of todo.entries()) {
    const wait = last + pauseMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));

    const lat = Number(row.latitude);
    const lon = Number(row.longitude);
    let result;
    try {
      result = await lookup(lat, lon, { url, delayMs: retryMs });
      // Time the pause from when the answer arrived, so the server never sees two
      // requests closer together than pauseMs (even if one was slow to arrive).
      last = Date.now();
    } catch (err) {
      await save();
      console.error(`\nStopped: the lookup service failed (${err.message}).`);
      console.error(`Saved ${filled} address(es) so far. Run "npm run fill:addresses" again later to continue.`);
      return 1;
    }

    const got = addressFromResult(result, lat, lon);
    const label = `[${i + 1}/${todo.length}] ${row.bar_name}`;
    if (got.address) {
      row.address = got.address;
      if (!clean(row.neighborhood) && got.neighborhood) row.neighborhood = got.neighborhood;
      row.notes = addNote(row.notes, NOTE.lookedUp(got.distance));
      if (!clean(row.neighborhood)) row.notes = addNote(row.notes, 'Neighborhood unknown — please add it');
      filled++;
      console.log(`${label}: ${got.address}`);
    } else {
      row.notes = [clean(row.notes), NOTE.notFound(got.reason)].filter(Boolean).join('; ');
      notFound++;
      console.log(`${label}: not found (${got.reason})`);
    }
    if ((i + 1) % 10 === 0) await save();
  }

  // Two bars can resolve to the same building (e.g. a food hall). The database allows one
  // bar per address, so flag it now rather than fail during loading.
  const byAddress = new Map();
  for (const r of rows) if (clean(r.address)) byAddress.set(r.address.toLowerCase(), [...(byAddress.get(r.address.toLowerCase()) ?? []), r]);
  let clashes = 0;
  for (const group of byAddress.values()) {
    if (group.length < 2) continue;
    for (const r of group) {
      if (/Same address as another bar/.test(r.notes ?? '')) continue;
      const others = group.filter((o) => o !== r).map((o) => o.bar_name).join(', ');
      r.notes = [clean(r.notes), `Same address as another bar (database allows one per address — keep one or add a suite #): ${others}`].filter(Boolean).join('; ');
      clashes++;
    }
  }
  await save();

  console.log(`\nFilled in ${filled} address(es). ${notFound} couldn't be found automatically.`);
  if (filled) console.log('Each filled-in address is marked in the notes column — glance at them while filling in the sheet.');
  if (notFound) console.log(`The ${notFound} not found are marked "Address lookup: ..." in notes — add those by hand if you want them on the site.`);
  if (clashes) console.log(`${clashes} bar(s) now share an address with another bar — see notes.`);
  if (skippedNoPin) console.log(`${skippedNoPin} bar(s) have no map location, so they couldn't be looked up.`);
  console.log(`Backup of the sheet before this run: ${file}.bak`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }).catch((err) => { console.error(err); process.exit(1); });
}
