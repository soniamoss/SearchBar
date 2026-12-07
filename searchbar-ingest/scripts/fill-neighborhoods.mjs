#!/usr/bin/env node
/**
 * searchBAR — fill in blank neighborhoods from nearby bars (no internet needed)
 *
 * Usage:
 *   node scripts/fill-neighborhoods.mjs               # updates data/bars.csv
 *   node scripts/fill-neighborhoods.mjs my-bars.csv
 *
 * For each bar with a blank neighborhood, it looks at the K closest bars (by map pin)
 * that DO have a neighborhood and uses the one most of them share. If even the closest
 * of them is more than MAX_KM away, it leaves the neighborhood blank rather than guess.
 * Every guess is marked in the notes column. Only blank cells are filled.
 */

import { readFile, writeFile, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parse } from 'csv-parse/sync';
import { toCsv } from './fetch-bars.mjs';
import { distanceM } from './fill-addresses.mjs';

export const K = 5;
export const MAX_KM = 1.5;
const clean = (v) => (v ?? '').toString().replace(/\s+/g, ' ').trim();
const UNKNOWN_NOTE = /^Neighborhood unknown/;

/**
 * Guess a neighborhood for one point from bars that already have one.
 * Returns { neighborhood, agree, of } or { reason }.
 */
export function guessNeighborhood(lat, lon, labeled, { k = K, maxKm = MAX_KM } = {}) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return { reason: 'no map location' };
  const near = labeled
    .map((b) => ({ hood: b.neighborhood, d: distanceM(lat, lon, b.lat, b.lon) }))
    .filter((b) => b.d <= maxKm * 1000)
    .sort((a, b) => a.d - b.d)
    .slice(0, k);
  if (!near.length) return { reason: `no other bar within ${maxKm} km` };

  // Majority vote; ties go to the neighborhood of the closer bars.
  const votes = new Map();
  for (const [i, b] of near.entries()) {
    const v = votes.get(b.hood) ?? { count: 0, firstRank: i };
    v.count++;
    votes.set(b.hood, v);
  }
  const [neighborhood, best] = [...votes.entries()].sort((a, b) => b[1].count - a[1].count || a[1].firstRank - b[1].firstRank)[0];
  return { neighborhood, agree: best.count, of: near.length };
}

export function fillNeighborhoods(rows, opts) {
  const labeled = rows
    .filter((r) => clean(r.neighborhood) && Number.isFinite(parseFloat(r.latitude)) && Number.isFinite(parseFloat(r.longitude)))
    .map((r) => ({ neighborhood: clean(r.neighborhood), lat: parseFloat(r.latitude), lon: parseFloat(r.longitude) }));

  const results = [];
  for (const r of rows) {
    if (clean(r.neighborhood)) continue;
    const g = guessNeighborhood(parseFloat(r.latitude), parseFloat(r.longitude), labeled, opts);
    const notes = clean(r.notes).split(/;\s*/).filter((n) => n && !UNKNOWN_NOTE.test(n));
    if (g.neighborhood) {
      r.neighborhood = g.neighborhood;
      // Fewer than 3 neighbors, or no clear majority: say so loudly.
      const weak = g.of < 3 || g.agree / g.of < 0.6;
      notes.push(`Neighborhood guessed from nearby bars (${g.agree} of ${g.of} are in ${g.neighborhood}) — ${weak ? 'WEAK guess, please check' : 'check it'}`);
      g.weak = weak;
    } else {
      notes.push(`Neighborhood unknown (${g.reason}) — please add it`);
    }
    r.notes = notes.join('; ');
    results.push({ bar: r.bar_name, ...g });
  }
  return results;
}

export async function main(args = process.argv.slice(2)) {
  const file = args.find((a) => !a.startsWith('--')) ?? 'data/bars.csv';
  if (!existsSync(file)) {
    console.error(`${file} not found. Run "npm run fetch:bars" first.`);
    return 1;
  }
  const rows = parse(await readFile(file, 'utf8'), { columns: true, skip_empty_lines: true, bom: true });
  if (!rows.length) { console.log('No rows.'); return 0; }
  const columns = Object.keys(rows[0]);
  if (!columns.includes('notes')) columns.push('notes');

  const results = fillNeighborhoods(rows);
  if (!results.length) { console.log('Every bar already has a neighborhood.'); return 0; }

  await copyFile(file, `${file}.bak`);
  await writeFile(file, toCsv(rows, columns));
  for (const r of results) {
    console.log(r.neighborhood
      ? `  ${r.bar}: ${r.neighborhood}  (${r.agree} of ${r.of} nearby bars${r.weak ? ' — weak guess' : ''})`
      : `  ${r.bar}: left blank — ${r.reason}`);
  }
  const filled = results.filter((r) => r.neighborhood).length;
  const weak = results.filter((r) => r.weak).length;
  console.log(`\nFilled in ${filled} of ${results.length} blank neighborhood(s). Each guess is marked in notes`
    + (weak ? ` (${weak} marked as a WEAK guess — check those first).` : '.'));
  console.log(`Backup of the sheet before this run: ${file}.bak`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }).catch((err) => { console.error(err); process.exit(1); });
}
