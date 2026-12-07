#!/usr/bin/env node
/**
 * searchBAR — clean the bar sheet so it fits the database's rules
 *
 * Usage:
 *   node scripts/clean-bars.mjs                # cleans data/bars.csv
 *   node scripts/clean-bars.mjs my-bars.csv
 *
 * In order:
 *  1. Removes bars inside EXCLUDED_AREAS (e.g. airport terminals)   — see bar-rules.mjs
 *  2. Removes bars on the EXCLUDED_NAMES list (e.g. Deja Vu)          — see bar-rules.mjs
 *  3. One bar per address (the database requires it). Which one stays:
 *       a bar the team already filled in  >  address straight from OpenStreetMap
 *       >  closest looked-up address  >  alphabetical.
 *     If TWO filled-in bars share an address, neither is removed — they're flagged for a person.
 *  4. Unique names (the database requires it): different locations of a chain get their
 *     neighborhood added, e.g. "Kilowatt Brewing (Ocean Beach)".
 *
 * Every removed bar is added to removed-bars.csv (next to the sheet) with the reason.
 * Safe to re-run: a clean sheet stays as it is.
 */

import { readFile, writeFile, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'csv-parse/sync';
import { toCsv } from './fetch-bars.mjs';
import { EXCLUDED_AREAS, EXCLUDED_NAMES } from './bar-rules.mjs';

const clean = (v) => (v ?? '').toString().replace(/\s+/g, ' ').trim();
const key = (v) => clean(v).toLowerCase();
const isFilled = (r) => Boolean(clean(r.music_type) || clean(r.best_days));
const lookedUpMeters = (r) => { const m = (r.notes ?? '').match(/about (\d+) m away/); return m ? Number(m[1]) : null; };
const CLASH_NOTE = /^Same (address|name) as another bar/;
const dropNotes = (r, re) => clean(r.notes).split(/;\s*/).filter((n) => n && !re.test(n));

export function inArea(r, { box: [s, w, n, e] }) {
  const lat = parseFloat(r.latitude);
  const lon = parseFloat(r.longitude);
  return lat >= s && lat <= n && lon >= w && lon <= e;
}

/** Which of several bars at one address to keep: lower rank wins. */
export function keepRank(r) {
  return [isFilled(r) ? 0 : 1, lookedUpMeters(r) === null ? 0 : 1, lookedUpMeters(r) ?? 0, key(r.bar_name)];
}
const byRank = (a, b) => {
  const x = keepRank(a);
  const y = keepRank(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
};

const groupBy = (rows, field) => {
  const groups = new Map();
  for (const r of rows) {
    const k = key(r[field]);
    if (k) groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.values()].filter((g) => g.length > 1);
};

/**
 * Apply all rules. Returns { rows, removed: [{ row, reason }], renamed: [[old, new]], flagged: [names] }.
 * `rows` is a new array; the row objects are updated in place (only bar_name and notes).
 */
export function cleanBars(input, { areas = EXCLUDED_AREAS, names = EXCLUDED_NAMES } = {}) {
  const removed = [];
  let rows = [];

  // 1 + 2: excluded areas and names.
  const excludedNames = new Map(names.map((n) => [key(n.name), n.reason]));
  for (const r of input) {
    const area = areas.find((a) => inArea(r, a));
    if (area) { removed.push({ row: r, reason: `inside ${area.name}` }); continue; }
    if (excludedNames.has(key(r.bar_name))) { removed.push({ row: r, reason: `on the excluded-names list: ${excludedNames.get(key(r.bar_name))}` }); continue; }
    rows.push(r);
  }

  // 3: one bar per address.
  const flagged = [];
  for (const group of groupBy(rows, 'address')) {
    const sorted = [...group].sort(byRank);
    if (sorted.filter(isFilled).length > 1) { flagged.push(...sorted.filter(isFilled).map((r) => r.bar_name)); continue; }
    const [keep, ...drop] = sorted;
    const why = isFilled(keep) ? 'it was already filled in'
      : lookedUpMeters(keep) === null ? 'its address came from OpenStreetMap'
        : `its looked-up address was closest to its pin (${lookedUpMeters(keep)} m)`;
    for (const d of drop) removed.push({ row: d, reason: `shares the address ${keep.address} with ${keep.bar_name} (kept that one: ${why})` });
  }
  const gone = new Set(removed.map((x) => x.row));
  rows = rows.filter((r) => !gone.has(r));

  // 4: unique names — add the neighborhood (or the street address if that's not enough).
  const renamed = [];
  for (const group of groupBy(rows, 'bar_name')) {
    const hoods = group.map((r) => clean(r.neighborhood));
    const useHood = hoods.every(Boolean) && new Set(hoods.map((h) => h.toLowerCase())).size === hoods.length;
    for (const r of group) {
      const suffix = useHood ? clean(r.neighborhood) : clean(r.address).split(',')[0];
      if (!suffix) continue; // nothing to tell them apart by: left for a person (flagged below)
      const old = r.bar_name;
      r.bar_name = `${clean(old)} (${suffix})`;
      r.notes = [...dropNotes(r, /^Renamed from /), `Renamed from "${old}" (another location has the same name)`].join('; ');
      renamed.push([old, r.bar_name]);
    }
  }

  // Refresh the clash notes so they describe the cleaned sheet.
  for (const r of rows) r.notes = dropNotes(r, CLASH_NOTE).join('; ');
  for (const g of groupBy(rows, 'address')) {
    for (const r of g) r.notes = [clean(r.notes), `Same address as another bar (two filled-in bars — fix one by hand): ${g.filter((o) => o !== r).map((o) => o.bar_name).join(', ')}`].filter(Boolean).join('; ');
  }
  for (const g of groupBy(rows, 'bar_name')) {
    for (const r of g) {
      r.notes = [clean(r.notes), 'Same name as another bar (couldn\'t rename automatically — add something to tell them apart)'].filter(Boolean).join('; ');
      flagged.push(r.bar_name);
    }
  }

  return { rows, removed, renamed, flagged: [...new Set(flagged)] };
}

export async function main(args = process.argv.slice(2)) {
  const file = args.find((a) => !a.startsWith('--')) ?? 'data/bars.csv';
  if (!existsSync(file)) {
    console.error(`${file} not found. Run "npm run fetch:bars" first.`);
    return 1;
  }
  const input = parse(await readFile(file, 'utf8'), { columns: true, skip_empty_lines: true, bom: true });
  if (!input.length) { console.log('No rows.'); return 0; }
  const columns = Object.keys(input[0]);
  if (!columns.includes('notes')) columns.push('notes');

  const { rows, removed, renamed, flagged } = cleanBars(input);
  if (!removed.length && !renamed.length && !flagged.length) {
    console.log(`${file} already follows all the rules (${rows.length} bars). Nothing changed.`);
    return 0;
  }

  await copyFile(file, `${file}.bak`);
  await writeFile(file, toCsv(rows, columns));

  if (removed.length) {
    const removedFile = path.join(path.dirname(file), 'removed-bars.csv');
    const previous = existsSync(removedFile) ? parse(await readFile(removedFile, 'utf8'), { columns: true, bom: true }) : [];
    const newRows = removed.map(({ row, reason }) => ({ removed_because: reason, ...row }));
    await writeFile(removedFile, toCsv([...previous, ...newRows], ['removed_because', ...columns]));
    console.log(`Removed ${removed.length} bar(s) (listed with reasons in ${removedFile}):`);
    for (const { row, reason } of removed) console.log(`  - ${row.bar_name}: ${reason}`);
  }
  if (renamed.length) {
    console.log(`\nRenamed ${renamed.length} bar(s) so every name is unique:`);
    for (const [o, n] of renamed) console.log(`  ${o}  ->  ${n}`);
  }
  if (flagged.length) {
    console.log(`\n${flagged.length} bar(s) need a person to decide (see notes): ${flagged.join(', ')}`);
  }
  console.log(`\n${file} now has ${rows.length} bars. Backup: ${file}.bak`);
  return flagged.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }).catch((err) => { console.error(err); process.exit(1); });
}
