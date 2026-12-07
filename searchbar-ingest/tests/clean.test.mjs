// Tests for scripts/clean-bars.mjs (no network, no database).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'csv-parse/sync';
import { cleanBars } from '../scripts/clean-bars.mjs';
import { toCsv, COLUMNS } from '../scripts/fetch-bars.mjs';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/clean-bars.mjs');
const row = (o) => ({ ...Object.fromEntries(COLUMNS.map((c) => [c, ''])), latitude: '32.75', longitude: '-117.15', ...o });
const names = (rows) => rows.map((r) => r.bar_name).sort();

describe('excluded areas (airport)', () => {
  // Real pins from the San Diego download.
  const terminal2 = row({ bar_name: 'Delta Sky Club', latitude: '32.732489', longitude: '-117.204277' });
  const terminal1 = row({ bar_name: 'SIP Wine Bar', latitude: '32.730818', longitude: '-117.189986' });
  const harborIsland = row({ bar_name: "Quinn's Ale House", latitude: '32.727215', longitude: '-117.197963' });
  const libertyStation = row({ bar_name: 'Liberty Station Bar', latitude: '32.7385', longitude: '-117.2108' });
  const middletown = row({ bar_name: 'Airport Lounge', latitude: '32.729477', longitude: '-117.170952' });

  test('bars inside the terminals are removed, with the reason', () => {
    const { rows, removed } = cleanBars([terminal2, terminal1, harborIsland]);
    assert.deepEqual(names(removed.map((x) => x.row)), ['Delta Sky Club', 'SIP Wine Bar']);
    assert.match(removed[0].reason, /inside San Diego International Airport/);
    assert.deepEqual(names(rows), ["Quinn's Ale House"]);
  });
  test('Harbor Island, Liberty Station, and a bar merely NAMED "Airport" are kept', () => {
    const { rows, removed } = cleanBars([harborIsland, libertyStation, middletown]);
    assert.equal(removed.length, 0);
    assert.equal(rows.length, 3);
  });
});

describe('excluded names', () => {
  test('Deja Vu is removed (any capitals); similar names are not', () => {
    const { rows, removed } = cleanBars([row({ bar_name: 'Deja Vu', address: '1 A St' }), row({ bar_name: 'DEJA VU', address: '2 A St' }), row({ bar_name: 'Deja Vu Lounge', address: '3 A St' })]);
    assert.equal(removed.length, 2);
    assert.match(removed[0].reason, /excluded-names list/);
    assert.deepEqual(names(rows), ['Deja Vu Lounge']);
  });
});

describe('one bar per address', () => {
  const addr = '1921 Bacon Street, San Diego, CA 92107';
  const fromOsm = row({ bar_name: "Winston's Beach Club", address: addr });
  const lookedUp6 = row({ bar_name: 'Winston’s Beach Club', address: addr, notes: 'Address looked up from map location (about 6 m away) — double-check it' });
  const lookedUp24 = row({ bar_name: 'Arizona Cafe', address: addr, notes: 'Address looked up from map location (about 24 m away) — double-check it' });

  test('keeps the address that came from OpenStreetMap over looked-up ones', () => {
    const { rows, removed } = cleanBars([lookedUp24, lookedUp6, fromOsm]);
    assert.deepEqual(names(rows), ["Winston's Beach Club"]);
    assert.equal(removed.length, 2);
    assert.match(removed[0].reason, /kept that one: its address came from OpenStreetMap/);
  });
  test('among looked-up addresses, keeps the one closest to its pin', () => {
    const { rows } = cleanBars([lookedUp24, lookedUp6]);
    assert.deepEqual(names(rows), ['Winston’s Beach Club']);
  });
  test('a bar the team already filled in always wins', () => {
    const filled = { ...lookedUp24, music_type: 'Rock', best_days: 'Fri' };
    const { rows } = cleanBars([fromOsm, filled]);
    assert.deepEqual(names(rows), ['Arizona Cafe']);
  });
  test('two FILLED bars at one address: neither removed, both flagged for a person', () => {
    const a = { ...fromOsm, music_type: 'Rock', best_days: 'Fri' };
    const b = { ...lookedUp24, music_type: 'EDM', best_days: 'Sat' };
    const { rows, removed, flagged } = cleanBars([a, b]);
    assert.equal(removed.length, 0);
    assert.equal(rows.length, 2);
    assert.deepEqual(flagged.sort(), ['Arizona Cafe', "Winston's Beach Club"]);
    assert.match(rows[0].notes, /two filled-in bars — fix one by hand/);
  });
  test('team-typed columns of the kept bar are untouched', () => {
    const filled = { ...fromOsm, music_type: 'Rock', best_days: 'Fri', vibe: 'Dive', neighborhood: 'Our OB' };
    const { rows } = cleanBars([filled, lookedUp6]);
    assert.deepEqual(
      [rows[0].music_type, rows[0].best_days, rows[0].vibe, rows[0].neighborhood, rows[0].address],
      ['Rock', 'Fri', 'Dive', 'Our OB', addr],
    );
  });
});

describe('unique names', () => {
  test('chain locations get their neighborhood added, and the old name is noted', () => {
    const { rows, renamed } = cleanBars([
      row({ bar_name: 'Kilowatt Brewing', neighborhood: 'Ocean Beach', address: '1875 Cable Street' }),
      row({ bar_name: 'Kilowatt Brewing', neighborhood: 'Kearny Mesa / Linda Vista', address: '7576 Clairemont Mesa Boulevard' }),
    ]);
    assert.deepEqual(names(rows), ['Kilowatt Brewing (Kearny Mesa / Linda Vista)', 'Kilowatt Brewing (Ocean Beach)']);
    assert.equal(renamed.length, 2);
    assert.match(rows[0].notes, /Renamed from "Kilowatt Brewing"/);
  });
  test('same neighborhood -> uses the street address instead', () => {
    const { rows } = cleanBars([
      row({ bar_name: 'Twin', neighborhood: 'North Park', address: '1 A St, San Diego, CA 92104' }),
      row({ bar_name: 'Twin', neighborhood: 'North Park', address: '2 B St, San Diego, CA 92104' }),
    ]);
    assert.deepEqual(names(rows), ['Twin (1 A St)', 'Twin (2 B St)']);
  });
  test('nothing to tell them apart by -> left as is and flagged', () => {
    const { rows, flagged } = cleanBars([row({ bar_name: 'Twin' }), row({ bar_name: 'Twin' })]);
    assert.deepEqual(names(rows), ['Twin', 'Twin']);
    assert.deepEqual(flagged, ['Twin']);
  });
});

describe('the cleaned sheet', () => {
  const messy = () => [
    row({ bar_name: 'Delta Sky Club', latitude: '32.732489', longitude: '-117.204277', address: '3707 North Harbor Drive' }),
    row({ bar_name: 'Deja Vu', address: '2720 Midway Drive' }),
    row({ bar_name: "Winston's Beach Club", address: '1921 Bacon Street', neighborhood: 'Ocean Beach' }),
    row({ bar_name: 'Arizona Cafe', address: '1921 Bacon Street', neighborhood: 'Ocean Beach', notes: 'Address looked up from map location (about 24 m away) — double-check it; Same address as another bar (database allows one per address — keep one or add a suite #): Winston\'s Beach Club' }),
    row({ bar_name: 'Pure Project', neighborhood: 'Hillcrest', address: '2840 5th Avenue' }),
    row({ bar_name: 'Pure Project', neighborhood: 'Sorrento Valley', address: '9040 Kenamar Drive' }),
  ];
  test('has unique names and addresses, and no stale "same address" notes', () => {
    const { rows } = cleanBars(messy());
    assert.equal(new Set(rows.map((r) => r.bar_name.toLowerCase())).size, rows.length);
    assert.equal(new Set(rows.map((r) => r.address.toLowerCase())).size, rows.length);
    assert.ok(rows.every((r) => !/Same (address|name) as another bar/.test(r.notes)));
  });
  test('cleaning twice changes nothing the second time', () => {
    const first = cleanBars(messy()).rows;
    const snapshot = JSON.stringify(first);
    const second = cleanBars(first);
    assert.equal(second.removed.length + second.renamed.length + second.flagged.length, 0);
    assert.equal(JSON.stringify(second.rows), snapshot);
  });

  test('script: writes the sheet, a backup, and removed-bars.csv with reasons; re-run is a no-op', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'searchbar-clean-'));
    const file = path.join(dir, 'bars.csv');
    const original = toCsv(messy(), COLUMNS);
    await writeFile(file, original);
    const run = () => new Promise((resolve) => {
      const c = spawn(process.execPath, [SCRIPT, file], { env: { PATH: process.env.PATH } });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.stderr.on('data', (d) => { out += d; });
      c.on('close', (code) => resolve({ code, out }));
    });

    const first = await run();
    assert.equal(first.code, 0, first.out);
    assert.equal(await readFile(`${file}.bak`, 'utf8'), original);
    const kept = parse(await readFile(file, 'utf8'), { columns: true });
    assert.deepEqual(names(kept), ["Pure Project (Hillcrest)", 'Pure Project (Sorrento Valley)', "Winston's Beach Club"]);
    const removed = parse(await readFile(path.join(dir, 'removed-bars.csv'), 'utf8'), { columns: true });
    assert.deepEqual(names(removed), ['Arizona Cafe', 'Deja Vu', 'Delta Sky Club']);
    assert.ok(removed.every((r) => r.removed_because));

    const before = await readFile(file, 'utf8');
    const second = await run();
    assert.equal(second.code, 0);
    assert.match(second.out, /already follows all the rules/);
    assert.equal(await readFile(file, 'utf8'), before);
    assert.equal(parse(await readFile(path.join(dir, 'removed-bars.csv'), 'utf8'), { columns: true }).length, 3, 'nothing re-added');
  });
  test('script: tells you to run fetch:bars if there is no sheet', async () => {
    const res = await new Promise((resolve) => {
      const c = spawn(process.execPath, [SCRIPT, '/nonexistent/bars.csv'], { env: { PATH: process.env.PATH } });
      let out = '';
      c.stderr.on('data', (d) => { out += d; });
      c.on('close', (code) => resolve({ code, out }));
    });
    assert.equal(res.code, 1);
    assert.match(res.out, /npm run fetch:bars/);
    assert.ok(!existsSync('/nonexistent/bars.csv.bak'));
  });
});
