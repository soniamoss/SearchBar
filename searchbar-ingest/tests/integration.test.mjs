// Integration tests: run the real ingestion script against a simulated Supabase
// (Postgres + PostgREST from docker-compose.test.yml, loaded with supabase/schema.sql).
//
//   npm run test:db:up
//   npm run test:integration
//   npm run test:db:down
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { parse } from 'csv-parse/sync';
import { toCsv } from '../scripts/fetch-bars.mjs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts/ingest-bars.mjs');
const VERIFY = path.join(ROOT, 'scripts/verify-bars.mjs');
const fixture = (name) => path.join(ROOT, 'tests/fixtures', name);

const PG_URL = 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const POSTGREST = 'http://127.0.0.1:54330';
const JWT_SECRET = 'test-only-jwt-secret-at-least-32-characters-long';

// Supabase keys are JWTs signed with the project's secret; make our own the same way.
function signJwt(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`;
  return `${body}.${crypto.createHmac('sha256', JWT_SECRET).update(body).digest('base64url')}`;
}
const SERVICE_KEY = signJwt({ role: 'service_role' });
const ANON_KEY = signJwt({ role: 'anon' });

let db;
let gateway; // plays the role of https://<project>.supabase.co
let SUPABASE_URL;
let csvServer; // plays the role of a published Google Sheet
let CSV_URL;
let workDir;

// Run the ingestion script exactly as a teammate would, in its own process.
function runIngest(args, env = {}, script = SCRIPT) {
  return new Promise((resolve) => {
    const fullEnv = {
      PATH: process.env.PATH,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
      ...env,
    };
    for (const k of Object.keys(fullEnv)) if (fullEnv[k] === undefined) delete fullEnv[k];
    const child = spawn(process.execPath, [script, ...args], { cwd: workDir, env: fullEnv });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

const bars = async () => (await db.query(
  'select bar_id, bar_name, neighborhood, address, music_type, vibe, best_days, latitude, longitude, created_at, updated_at from bars order by bar_name',
)).rows;

// node-postgres returns enum arrays as the raw string "{THU,FRI}"; turn into ['THU','FRI'].
const arr = (v) => (Array.isArray(v) ? v : v.replace(/[{}]/g, '').split(',').filter(Boolean));

before(async () => {
  db = new pg.Client(PG_URL);
  await db.connect().catch((e) => {
    throw new Error(`Test database not running — start it with "npm run test:db:up". (${e.message})`);
  });

  // Supabase serves PostgREST under /rest/v1; forward that path to our PostgREST.
  gateway = http.createServer((req, res) => {
    const target = new URL(req.url.replace(/^\/rest\/v1/, ''), POSTGREST);
    const fwd = http.request(target, { method: req.method, headers: { ...req.headers, host: target.host } }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    fwd.on('error', (e) => { res.writeHead(502); res.end(e.message); });
    req.pipe(fwd);
  });
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  SUPABASE_URL = `http://127.0.0.1:${gateway.address().port}`;

  const formCsv = await readFile(fixture('google-form.csv'));
  csvServer = http.createServer((req, res) => {
    if (req.url === '/sheet.csv') { res.writeHead(200, { 'content-type': 'text/csv' }); res.end(formCsv); }
    else { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => csvServer.listen(0, '127.0.0.1', r));
  CSV_URL = `http://127.0.0.1:${csvServer.address().port}`;
});

after(async () => {
  await db?.query(RESET_SCHEMA).catch(() => {});
  await db?.end();
  gateway?.close();
  csvServer?.close();
});

// Put the schema back exactly as supabase/schema.sql made it, even if an earlier
// test (or an earlier run) failed half-way through changing it.
const RESET_SCHEMA = `
  alter table if exists bars_hidden rename to bars;
  truncate bars, reviews, favorites, bar_tips, profiles restart identity cascade;
  delete from auth.users;
  alter table bars enable row level security;
  alter table bars drop constraint if exists bars_best_days_check;
  alter table bars add constraint bars_best_days_check check (cardinality(best_days) >= 1);
`;

beforeEach(async () => {
  await db.query(RESET_SCHEMA);
  workDir = await mkdtemp(path.join(tmpdir(), 'searchbar-ingest-'));
});

describe('ingesting into the bars table', () => {
  test('a clean CSV inserts every bar with correctly typed columns', async () => {
    const { code, out } = await runIngest([fixture('valid.csv')]);
    assert.equal(code, 0, out);
    assert.match(out, /3 bar\(s\) inserted\/updated, 0 failed/);

    const rows = await bars();
    assert.equal(rows.length, 3);
    const [alpha, bravo, charlie] = rows;

    assert.equal(alpha.bar_name, 'Alpha Tavern');
    assert.equal(alpha.music_type, 'TOP_40');
    assert.equal(alpha.vibe, 'COLLEGE_BAR');
    assert.deepEqual(arr(alpha.best_days), ['THU', 'FRI', 'SAT']);
    assert.equal(alpha.latitude, 32.7757);
    assert.equal(alpha.longitude, -117.0719);

    assert.equal(bravo.neighborhood, 'Downtown / Gaslamp'); // derived from ZIP 92101
    assert.equal(bravo.latitude, null);

    assert.equal(charlie.music_type, 'LATIN_MIXED');
    assert.equal(charlie.vibe, null);
    assert.deepEqual(arr(charlie.best_days), ['MON', 'TUE', 'WED', 'THU']); // "Mon-Thu"
  });

  test('re-running the same file does not create duplicates or change IDs', async () => {
    await runIngest([fixture('valid.csv')]);
    const first = await bars();
    const { code } = await runIngest([fixture('valid.csv')]);
    assert.equal(code, 0);
    const second = await bars();

    assert.equal(second.length, 3);
    assert.deepEqual(second.map((b) => b.bar_id), first.map((b) => b.bar_id));
    assert.deepEqual(second.map((b) => b.created_at), first.map((b) => b.created_at), 'created_at must be kept');
    assert.ok(second[0].updated_at > first[0].updated_at, 'updated_at must move forward');
  });

  test('editing a row in the sheet updates that bar in place', async () => {
    await runIngest([fixture('valid.csv')]);
    const before = (await bars())[0];
    const { code } = await runIngest([fixture('valid-updated.csv')]);
    assert.equal(code, 0);

    const rows = await bars();
    assert.equal(rows.length, 3);
    assert.equal(rows[0].bar_id, before.bar_id);
    assert.equal(rows[0].music_type, 'HIP_HOP');
    assert.deepEqual(arr(rows[0].best_days), ['FRI', 'SAT']); // "weekend"
  });

  test('invalid rows are skipped, explained, and saved; valid rows still go in', async () => {
    const { code, out } = await runIngest([fixture('mixed.csv')]);
    assert.equal(code, 1, 'exit code should flag that something needs fixing');
    assert.match(out, /No Days Bar.*best_days needs at least one day/);
    assert.match(out, /Jazz Bar.*"Jazz" is not one of/);

    const rows = await bars();
    assert.deepEqual(rows.map((b) => b.bar_name), ['Good Bar']);

    const rejected = JSON.parse(await readFile(path.join(workDir, 'data/rejected-bars.json'), 'utf8'));
    assert.deepEqual(rejected.map((r) => r.line), [3, 4]);
  });

  test('a bar name already used at another address is reported, and the rest still load', async () => {
    await runIngest([fixture('valid.csv')]);
    const { code, out } = await runIngest([fixture('name-clash.csv')]);
    assert.equal(code, 1);
    assert.match(out, /Alpha Tavern.*another bar already has this name/);
    assert.match(out, /1 bar\(s\) inserted\/updated, 1 failed/);

    const names = (await bars()).map((b) => b.bar_name);
    assert.deepEqual(names, ['Alpha Tavern', 'Bravo Lounge', 'Charlie Cantina', 'Delta Den']);
    const alpha = (await bars()).find((b) => b.bar_name === 'Alpha Tavern');
    assert.equal(alpha.address, '100 Alpha Ave, San Diego, CA 92115', 'original bar must be untouched');
  });

  test('the same address twice in one file -> BOTH refused, nothing silently dropped', async () => {
    const { code, out } = await runIngest([fixture('dup-address.csv')]);
    assert.equal(code, 1);
    assert.match(out, /line 2 \(Echo Old Name\).*same address as line 3 \(Echo New Name\)/);
    assert.match(out, /line 3 \(Echo New Name\).*same address as line 2 \(Echo Old Name\)/);
    assert.match(out, /npm run clean:bars/);
    assert.equal((await bars()).length, 0);
  });

  test('the same name twice in one file (any capitals) -> both refused, the rest load', async () => {
    const { code, out } = await runIngest([fixture('dup-name.csv')]);
    assert.equal(code, 1);
    assert.match(out, /Golf Bar.*same name as line 3 \(golf bar\)/);
    assert.deepEqual((await bars()).map((b) => b.bar_name), ['Fine Bar']);
  });

  test('a DIFFERENT bar at an address already in the database is refused (no silent overwrite)', async () => {
    await runIngest([fixture('valid.csv')]);
    const { code, out } = await runIngest([fixture('rename-at-address.csv')]);
    assert.equal(code, 1);
    assert.match(out, /the database already has "Alpha Tavern" at 100 Alpha Ave.*Loading would replace it/);
    assert.match(out, /--allow-renames/);
    const alpha = (await bars()).find((b) => b.address.startsWith('100 Alpha'));
    assert.equal(alpha.bar_name, 'Alpha Tavern');
    assert.equal(alpha.music_type, 'TOP_40');
  });

  test('--allow-renames: the same bar under a new name updates in place', async () => {
    await runIngest([fixture('valid.csv')]);
    const before = (await bars()).find((b) => b.address.startsWith('100 Alpha'));
    const { code, out } = await runIngest([fixture('rename-at-address.csv'), '--allow-renames']);
    assert.equal(code, 0, out);
    assert.match(out, /renaming "Alpha Tavern" to "Someone Else's Bar"/);
    const after = (await bars()).find((b) => b.address.startsWith('100 Alpha'));
    assert.equal(after.bar_id, before.bar_id);
    assert.equal(after.bar_name, "Someone Else's Bar");
  });

  test('Google Form / Sheet CSV loaded from a URL', async () => {
    const { code, out } = await runIngest([`${CSV_URL}/sheet.csv`]);
    assert.equal(code, 0, out);
    const [fox] = await bars();
    assert.equal(fox.bar_name, 'Foxtrot Club');
    assert.equal(fox.vibe, 'CLUB');
    assert.deepEqual(arr(fox.best_days), ['FRI', 'SAT']);
  });

  test('a broken Sheet URL fails clearly and writes nothing', async () => {
    const { code, out } = await runIngest([`${CSV_URL}/missing.csv`]);
    assert.equal(code, 1);
    assert.match(out, /HTTP 404/);
    assert.equal((await bars()).length, 0);
  });

  test('--dry-run writes nothing to the database', async () => {
    const { code, out } = await runIngest([fixture('valid.csv'), '--dry-run']);
    assert.equal(code, 0);
    assert.match(out, /nothing written/);
    assert.equal((await bars()).length, 0);
  });

  test('missing credentials -> clear error, nothing written', async () => {
    const { code, out } = await runIngest([fixture('valid.csv')], { SUPABASE_SERVICE_ROLE_KEY: '' });
    assert.equal(code, 1);
    assert.match(out, /Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY/);
    assert.equal((await bars()).length, 0);
  });

  test('the publishable/anon key is refused up front with a helpful message', async () => {
    for (const key of [ANON_KEY, 'sb_publishable_abc123']) {
      const { code, out } = await runIngest([fixture('valid.csv')], { SUPABASE_SERVICE_ROLE_KEY: key });
      assert.equal(code, 1);
      assert.match(out, /PUBLISHABLE \(anon\) key/);
    }
    assert.equal((await bars()).length, 0);
  });

  test('credentials can come from a .env file in the current folder', async () => {
    await writeFile(path.join(workDir, '.env'),
      `SUPABASE_URL=${SUPABASE_URL}\nSUPABASE_SERVICE_ROLE_KEY=${SERVICE_KEY}\n`);
    const { code, out } = await runIngest([fixture('valid.csv')], { SUPABASE_URL: undefined, SUPABASE_SERVICE_ROLE_KEY: undefined });
    assert.equal(code, 0, out);
    assert.equal((await bars()).length, 3);
  });

  test('a variable set in the terminal wins over .env', async () => {
    await writeFile(path.join(workDir, '.env'), 'SUPABASE_URL=http://127.0.0.1:1\nSUPABASE_SERVICE_ROLE_KEY=x\n');
    const { code, out } = await runIngest([fixture('valid.csv')]); // real values passed via env
    assert.equal(code, 0, out);
    assert.equal((await bars()).length, 3);
  });

  test('a wrong key is rejected by the API and nothing is written', async () => {
    const { code, out } = await runIngest([fixture('valid.csv')], { SUPABASE_SERVICE_ROLE_KEY: 'not-a-real-key' });
    assert.equal(code, 1);
    assert.match(out, /Supabase rejected the key/);
    assert.match(out, /Nothing was written/);
    assert.equal((await bars()).length, 0);
  });
});

describe('schema rules the app relies on', () => {
  test('public (anon key, what the React app uses) can read bars but not write them', async () => {
    await runIngest([fixture('valid.csv')]);
    const anon = createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false } });

    const { data, error } = await anon.from('bars').select('bar_name').order('bar_name');
    assert.equal(error, null);
    assert.equal(data.length, 3);

    const ins = await anon.from('bars').insert({
      bar_name: 'Sneaky', neighborhood: 'X', address: 'Y', music_type: 'ROCK', best_days: ['MON'],
    });
    assert.ok(ins.error, 'anon insert must be blocked by RLS');
    assert.equal((await bars()).length, 3);
  });

  test('filterBars-style query: by music type and day', async () => {
    await runIngest([fixture('valid.csv')]);
    const anon = createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false } });
    const { data, error } = await anon.from('bars').select('bar_name')
      .contains('best_days', ['FRI']).eq('music_type', 'EDM');
    assert.equal(error, null);
    assert.deepEqual(data.map((b) => b.bar_name), ['Bravo Lounge']);
  });

  test('bar_ratings view averages reviews; ratings outside 1-5 are rejected', async () => {
    await runIngest([fixture('valid.csv')]);
    const { rows: [u] } = await db.query("insert into auth.users (email) values ('a@test.edu') returning id");
    await db.query("insert into profiles (user_id, username) values ($1, 'aztec1')", [u.id]);
    const alphaId = (await bars())[0].bar_id;
    await db.query('insert into reviews (user_id, bar_id, overall_rating, safety_rating) values ($1,$2,5,4),($1,$2,4,2)', [u.id, alphaId]);

    const { rows: [r] } = await db.query('select * from bar_ratings where bar_id = $1', [alphaId]);
    assert.equal(Number(r.avg_overall), 4.5);
    assert.equal(Number(r.avg_safety), 3);
    assert.equal(Number(r.review_count), 2);

    await assert.rejects(
      db.query('insert into reviews (user_id, bar_id, overall_rating, safety_rating) values ($1,$2,6,3)', [u.id, alphaId]),
      /overall_rating_check/,
    );
  });

  test('deleting a bar removes its reviews (no orphan rows)', async () => {
    await runIngest([fixture('valid.csv')]);
    const { rows: [u] } = await db.query("insert into auth.users (email) values ('b@test.edu') returning id");
    await db.query("insert into profiles (user_id, username) values ($1, 'aztec2')", [u.id]);
    const alphaId = (await bars())[0].bar_id;
    await db.query('insert into reviews (user_id, bar_id, overall_rating, safety_rating) values ($1,$2,5,5)', [u.id, alphaId]);
    await db.query('delete from bars where bar_id = $1', [alphaId]);
    const { rows } = await db.query('select count(*)::int as n from reviews');
    assert.equal(rows[0].n, 0);
  });
});


// ---------------------------------------------------------------------------
// verify-bars.mjs — the read-only check meant for the REAL project
// ---------------------------------------------------------------------------
const runVerify = (args, env = {}) => runIngest(args, {
  SUPABASE_SERVICE_ROLE_KEY: undefined, // verify must work with only the public key
  SUPABASE_PUBLISHABLE_KEY: ANON_KEY,
  ...env,
}, VERIFY);

// Everything in every table, to prove verify changed nothing.
const snapshot = async () => {
  const out = {};
  for (const t of ['bars', 'reviews', 'favorites', 'bar_tips', 'profiles']) {
    out[t] = (await db.query(`select * from ${t} order by 1`)).rows;
  }
  return JSON.stringify(out);
};

describe('verify (read-only check for the real database)', () => {
  test('after a good ingest, everything passes', async () => {
    await runIngest([fixture('valid.csv')]);
    const { code, out } = await runVerify([fixture('valid.csv')]);
    assert.equal(code, 0, out);
    assert.match(out, /All 3 valid bar\(s\) in the sheet are in the database with matching values/);
    assert.match(out, /Publishable key is blocked from adding bars/);
    assert.match(out, /bar_ratings view works/);
    assert.match(out, /0 failed/);
  });

  test('changes NOTHING in the database', async () => {
    await runIngest([fixture('valid.csv')]);
    const before = await snapshot();
    await runVerify([fixture('valid.csv')]);
    await runVerify([fixture('mixed.csv')]);
    await runVerify([]);
    assert.equal(await snapshot(), before);
  });

  test('a bar edited in the database (not the sheet) is reported with the exact difference', async () => {
    await runIngest([fixture('valid.csv')]);
    await db.query("update bars set music_type = 'COUNTRY', best_days = '{MON}' where bar_name = 'Alpha Tavern'");
    const { code, out } = await runVerify([fixture('valid.csv')]);
    assert.equal(code, 1);
    assert.match(out, /1 bar\(s\) differ/);
    assert.match(out, /Alpha Tavern: music_type: sheet "TOP_40" vs database "COUNTRY"; best_days: sheet \[THU,FRI,SAT\] vs database \[MON\]/);
    assert.match(out, /2 bar\(s\) match the sheet exactly/);
  });

  test('a bar that never made it in is reported as missing', async () => {
    await runIngest([fixture('valid.csv')]);
    await db.query("delete from bars where bar_name = 'Bravo Lounge'");
    const { code, out } = await runVerify([fixture('valid.csv')]);
    assert.equal(code, 1);
    assert.match(out, /1 bar\(s\) from the sheet are missing/);
    assert.match(out, /Bravo Lounge — 200 Bravo St/);
  });

  test('invalid sheet rows are not counted as missing (they were never meant to go in)', async () => {
    await runIngest([fixture('mixed.csv')]);
    const { code, out } = await runVerify([fixture('mixed.csv')]);
    assert.equal(code, 0, out);
    assert.match(out, /2 row\(s\) in the sheet are invalid/);
    assert.match(out, /All 1 valid bar\(s\)/);
  });

  test('extra bars in the database are a warning, not a failure', async () => {
    await runIngest([fixture('valid.csv')]);
    await runIngest([fixture('google-form.csv')]);
    const { code, out } = await runVerify([fixture('valid.csv')]);
    assert.equal(code, 0, out);
    assert.match(out, /1 bar\(s\) are in the database but not in this sheet/);
    assert.match(out, /Foxtrot Club/);
  });

  test('works without a sheet (security/health checks only)', async () => {
    await runIngest([fixture('valid.csv')]);
    const { code, out } = await runVerify([]);
    assert.equal(code, 0, out);
    assert.match(out, /3 bar\(s\)/);
    assert.doesNotMatch(out, /sheet/);
  });

  test('accepts the React app\'s VITE_ variable names', async () => {
    await runIngest([fixture('valid.csv')]);
    const { code, out } = await runVerify([], {
      SUPABASE_URL: undefined, SUPABASE_PUBLISHABLE_KEY: undefined,
      VITE_SUPABASE_URL: SUPABASE_URL, VITE_SUPABASE_ANON_KEY: ANON_KEY,
    });
    assert.equal(code, 0, out);
  });

  test('refuses the secret key (so it stays read-only)', async () => {
    const { code, out } = await runVerify([], { SUPABASE_PUBLISHABLE_KEY: SERVICE_KEY });
    assert.equal(code, 1);
    assert.match(out, /only accepts the PUBLISHABLE key/);
  });

  test('if security rules are OFF: reports it, and the probe row is NOT left behind', async () => {
    await runIngest([fixture('valid.csv')]);
    await db.query('alter table bars disable row level security');
    try {
      const before = await snapshot();
      const { code, out } = await runVerify([]);
      assert.equal(code, 1);
      assert.match(out, /SECURITY: the publishable key got past the security rules/);
      assert.equal(await snapshot(), before, 'nothing may be written');
    } finally {
      await db.query(RESET_SCHEMA);
    }
  });

  test('worst case — rules OFF and the check constraint missing: probe row is cleaned up', async () => {
    await runIngest([fixture('valid.csv')]);
    await db.query('alter table bars disable row level security');
    await db.query('alter table bars drop constraint bars_best_days_check');
    try {
      const before = await snapshot();
      const { code, out } = await runVerify([]);
      assert.equal(code, 1);
      assert.match(out, /SECURITY: the publishable key was able to ADD a bar/);
      assert.match(out, /test row was removed again/);
      assert.equal(await snapshot(), before, 'probe row must be gone');
    } finally {
      await db.query(RESET_SCHEMA);
    }
  });

  test('a missing table gives a clear message instead of a crash', async () => {
    await db.query('alter table bars rename to bars_hidden');
    try {
      const { code, out } = await runVerify([]);
      assert.equal(code, 1);
      assert.match(out, /Could not read the bars table/);
    } finally {
      await db.query(RESET_SCHEMA);
    }
  });
});

// ---------------------------------------------------------------------------
// The whole workflow: download real bars -> team fills in -> load -> re-download -> verify
// (OpenStreetMap is replaced by a local server returning a saved response in its real format.)
// ---------------------------------------------------------------------------
const FETCH = path.join(ROOT, 'scripts/fetch-bars.mjs');

describe('fetch -> fill in -> ingest -> verify (end to end)', () => {
  let overpass;
  let overpassUrl;
  let overpassMode = 'ok';
  const overpassJson = readFileSync(fixture('overpass-response.json'));

  before(async () => {
    overpass = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        if (overpassMode === 'busy') { res.writeHead(504); res.end('Gateway Timeout'); return; }
        // Make sure the script actually sent an Overpass query.
        if (!new URLSearchParams(body).get('data')?.includes('amenity')) { res.writeHead(400); res.end(); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(overpassJson);
      });
    });
    await new Promise((r) => overpass.listen(0, '127.0.0.1', r));
    overpassUrl = `http://127.0.0.1:${overpass.address().port}/api/interpreter`;
  });
  after(() => overpass?.close());
  beforeEach(() => { overpassMode = 'ok'; });

  const runFetch = (args = []) => runIngest(args, { OVERPASS_URL: overpassUrl, OVERPASS_RETRY_DELAY_MS: '10' }, FETCH);
  const sheetPath = () => path.join(workDir, 'data/bars.csv');
  const readSheet = async () => parse(await readFile(sheetPath(), 'utf8'), { columns: true, skip_empty_lines: true });
  const writeSheet = async (rows) => writeFile(sheetPath(), toCsv(rows, Object.keys(rows[0])));
  // What a teammate does in Excel/Sheets: fill in music_type + best_days for some bars.
  const fillIn = async (fills) => {
    const rows = await readSheet();
    for (const r of rows) if (fills[r.bar_name]) Object.assign(r, fills[r.bar_name]);
    await writeSheet(rows);
  };

  test('download creates data/bars.csv with real-looking rows and blank music/days', async () => {
    const { code, out } = await runFetch();
    assert.equal(code, 0, out);
    assert.match(out, /Found 10 bar\(s\)/);
    const rows = await readSheet();
    assert.equal(rows.length, 10);
    const tavern = rows.find((r) => r.bar_name === 'Fixture College Tavern');
    assert.equal(tavern.address, '5500 Campanile Drive, San Diego, CA 92115');
    assert.equal(tavern.neighborhood, 'College Area');
    assert.equal(tavern.music_type, '');
  });

  test('loading a sheet nobody has filled in yet: nothing loaded, no errors', async () => {
    await runFetch();
    const { code, out } = await runIngest([sheetPath()]);
    assert.equal(code, 0, out);
    assert.match(out, /0 valid, 0 rejected, 10 skipped \(music_type and best_days not filled in yet\)/);
    assert.equal((await bars()).length, 0);
  });

  test('fill in 3 bars -> exactly those 3 load, with downloaded addresses and coordinates', async () => {
    await runFetch();
    await fillIn({
      'Fixture College Tavern': { music_type: 'Top 40', best_days: 'Thu-Sat', vibe: 'College Bar' },
      'Fixture Beach Bar': { music_type: 'hip hop', best_days: 'weekend' },
      'Fixture Village Pub': { music_type: 'Rock', best_days: 'Wednesday' },
    });
    const { code, out } = await runIngest([sheetPath()]);
    assert.equal(code, 0, out);
    assert.match(out, /3 valid, 0 rejected, 7 skipped/);

    const rows = await bars();
    assert.deepEqual(rows.map((b) => b.bar_name), ['Fixture Beach Bar', 'Fixture College Tavern', 'Fixture Village Pub']);
    const tavern = rows.find((b) => b.bar_name === 'Fixture College Tavern');
    assert.equal(tavern.music_type, 'TOP_40');
    assert.deepEqual(arr(tavern.best_days), ['THU', 'FRI', 'SAT']);
    assert.equal(tavern.latitude, 32.775123);
    assert.equal(rows.find((b) => b.bar_name === 'Fixture Village Pub').neighborhood, 'La Mesa');
  });

  test('half-filled row (music but no days) is a real error, so it isn\'t missed', async () => {
    await runFetch();
    await fillIn({ 'Fixture College Tavern': { music_type: 'Top 40' } });
    const { code, out } = await runIngest([sheetPath()]);
    assert.equal(code, 1);
    assert.match(out, /Fixture College Tavern.*best_days needs at least one day/);
  });

  test('re-downloading keeps everything the team filled in', async () => {
    await runFetch();
    await fillIn({ 'Fixture College Tavern': { music_type: 'Top 40', best_days: 'Thu-Sat' } });
    const before = await readSheet();
    const { code, out } = await runFetch();
    assert.equal(code, 0, out);
    assert.match(out, /Kept all 10 row\(s\)/);
    assert.match(out, /Added 0 new bar\(s\)/);
    assert.deepEqual(await readSheet(), before);
    assert.ok((await readFile(`${sheetPath()}.bak`, 'utf8')).includes('Fixture College Tavern'));
  });

  test('example rows from the template are cleaned out of the sheet on download', async () => {
    await mkdir(path.join(workDir, 'data'), { recursive: true });
    await writeFile(sheetPath(), await readFile(path.join(ROOT, 'data/bars.sample.csv')));
    const { code, out } = await runFetch();
    assert.equal(code, 0, out);
    assert.match(out, /Removed 5 example row\(s\)/);
    const rows = await readSheet();
    assert.equal(rows.length, 10);
    assert.ok(!rows.some((r) => /^example/i.test(r.bar_name)));
  });

  test('the example sheet itself can no longer be loaded into the database', async () => {
    const { code, out } = await runIngest([path.join(ROOT, 'data/bars.sample.csv')]);
    assert.equal(code, 1);
    assert.match(out, /example row from the template/);
    assert.equal((await bars()).length, 0);
  });

  test('if OpenStreetMap is busy: clear message, exit 1, existing sheet untouched', async () => {
    await runFetch();
    await fillIn({ 'Fixture College Tavern': { music_type: 'Top 40', best_days: 'Fri' } });
    const before = await readFile(sheetPath(), 'utf8');
    overpassMode = 'busy';
    const { code, out } = await runFetch();
    assert.equal(code, 1);
    assert.match(out, /HTTP 504: Gateway Timeout/);
    assert.match(out, /trying again \(attempt 3 of 3\)/);
    assert.match(out, /Wait a few minutes and run it again/);
    assert.equal(await readFile(sheetPath(), 'utf8'), before);
  });

  test('a bar with NO address in OpenStreetMap: address looked up, then it loads', async () => {
    // Fake Nominatim: the Gaslamp Club's map pin (32.7134, -117.1601) is at 400 Fifth Avenue.
    const nominatim = http.createServer((req, res) => {
      const lat = new URL(req.url, 'http://x').searchParams.get('lat');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(lat === '32.7134'
        ? { lat: '32.71345', lon: '-117.16015', address: { house_number: '400', road: 'Fifth Avenue', city: 'San Diego', postcode: '92101', country_code: 'us' } }
        : { error: 'Unable to geocode' }));
    });
    await new Promise((r) => nominatim.listen(0, '127.0.0.1', r));
    try {
      await runFetch();
      assert.equal((await readSheet()).find((r) => r.bar_name === 'Fixture Gaslamp Club').address, '');

      const fill = await runIngest([sheetPath()], {
        NOMINATIM_URL: `http://127.0.0.1:${nominatim.address().port}/reverse`, NOMINATIM_DELAY_MS: '5',
      }, path.join(ROOT, 'scripts/fill-addresses.mjs'));
      assert.equal(fill.code, 0, fill.out);
      const club = (await readSheet()).find((r) => r.bar_name === 'Fixture Gaslamp Club');
      assert.equal(club.address, '400 Fifth Avenue, San Diego, CA 92101');
      assert.equal(club.neighborhood, 'Downtown / Gaslamp');

      await fillIn({ 'Fixture Gaslamp Club': { music_type: 'EDM', best_days: 'Fri, Sat', vibe: 'Club' } });
      const load = await runIngest([sheetPath()]);
      assert.equal(load.code, 0, load.out);
      const [row] = (await bars()).filter((b) => b.bar_name === 'Fixture Gaslamp Club');
      assert.equal(row.address, '400 Fifth Avenue, San Diego, CA 92101');
      assert.equal(row.music_type, 'EDM');
      assert.equal(row.vibe, 'CLUB');
    } finally {
      nominatim.close();
    }
  });

  test('verify after a partial load: passes, and reports how many bars are still unfilled', async () => {
    await runFetch();
    await fillIn({
      'Fixture College Tavern': { music_type: 'Top 40', best_days: 'Thu-Sat' },
      'Fixture Beach Bar': { music_type: 'hip hop', best_days: 'weekend' },
    });
    await runIngest([sheetPath()]);
    const { code, out } = await runVerify([sheetPath()]);
    assert.equal(code, 0, out);
    assert.match(out, /All 2 valid bar\(s\) in the sheet are in the database with matching values/);
    assert.match(out, /8 bar\(s\) in the sheet don't have music_type\/best_days filled in yet/);
  });
});
