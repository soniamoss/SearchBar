// Tests for scripts/fill-addresses.mjs, against a fake Nominatim server that answers in
// Nominatim's real response format. No internet needed.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'csv-parse/sync';
import { addressFromResult, distanceM, MAX_DISTANCE_M } from '../scripts/fill-addresses.mjs';
import { toCsv, COLUMNS } from '../scripts/fetch-bars.mjs';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/fill-addresses.mjs');

// A Nominatim /reverse?format=jsonv2&addressdetails=1 answer.
const nominatim = (lat, lon, address) => ({
  place_id: 1, licence: 'Data © OpenStreetMap contributors, ODbL 1.0. http://osm.org/copyright',
  osm_type: 'way', osm_id: 1, lat: String(lat), lon: String(lon), category: 'building', type: 'yes',
  place_rank: 30, addresstype: 'building', name: '', display_name: 'x',
  address: { state: 'California', 'ISO3166-2-lvl4': 'US-CA', country: 'United States', country_code: 'us', ...address },
  boundingbox: ['0', '0', '0', '0'],
});
const FULL = { house_number: '400', road: 'Fifth Avenue', neighbourhood: 'Gaslamp', suburb: 'Downtown', city: 'San Diego', postcode: '92101' };

describe('addressFromResult', () => {
  test('full result near the pin -> address, neighborhood from ZIP, distance', () => {
    const got = addressFromResult(nominatim(32.7134, -117.1604, FULL), 32.7134, -117.1601);
    assert.equal(got.address, '400 Fifth Avenue, San Diego, CA 92101');
    assert.equal(got.neighborhood, 'Downtown / Gaslamp');
    assert.ok(got.distance > 20 && got.distance < 40, String(got.distance));
  });
  test('street but no house number -> refused (a street name is not an address)', () => {
    const { house_number, ...noNumber } = FULL;
    assert.match(addressFromResult(nominatim(32.7134, -117.1601, noNumber), 32.7134, -117.1601).reason, /no house number/);
  });
  test(`more than ${MAX_DISTANCE_M} m from the pin -> refused`, () => {
    const got = addressFromResult(nominatim(32.7180, -117.1601, FULL), 32.7134, -117.1601);
    assert.match(got.reason, /too far to trust/);
  });
  test('"Unable to geocode" -> refused', () => {
    assert.match(addressFromResult({ error: 'Unable to geocode' }, 1, 1).reason, /no address found/);
  });
  test('outside the US -> refused', () => {
    assert.match(addressFromResult(nominatim(32.5, -117.0, { ...FULL, country_code: 'mx' }), 32.5, -117.0).reason, /outside the US/);
  });
  test('other cities keep their name; ZIP decides the city when Nominatim gives none', () => {
    const cv = addressFromResult(nominatim(32.64, -117.08, { house_number: '1', road: 'A St', city: 'Chula Vista', postcode: '91910' }), 32.64, -117.08);
    assert.equal(cv.address, '1 A St, Chula Vista, CA 91910');
    assert.equal(cv.neighborhood, 'Chula Vista');
    const noCity = addressFromResult(nominatim(32.64, -117.08, { house_number: '1', road: 'A St', postcode: '91910' }), 32.64, -117.08);
    assert.equal(noCity.address, '1 A St, Chula Vista, CA 91910');
  });
  test('"123;125" house numbers keep the first', () => {
    const got = addressFromResult(nominatim(32.7134, -117.1601, { ...FULL, house_number: '123;125' }), 32.7134, -117.1601);
    assert.equal(got.address, '123 Fifth Avenue, San Diego, CA 92101');
  });
  test('distanceM is sane (SDSU to Gaslamp ≈ 11 km)', () => {
    const d = distanceM(32.7757, -117.0719, 32.7134, -117.1601);
    assert.ok(d > 10_000 && d < 12_000, String(d));
  });
});

// ---------------------------------------------------------------------------
// Running the real script against a fake Nominatim
// ---------------------------------------------------------------------------
let server;
let serverUrl;
let requests; // { lat, lon, params, ua, at }
let respond;  // (lat) => [status, body]

before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const lat = u.searchParams.get('lat');
    requests.push({ lat, params: Object.fromEntries(u.searchParams), ua: req.headers['user-agent'], at: Date.now() });
    const [status, body] = respond(lat, requests.length);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  serverUrl = `http://127.0.0.1:${server.address().port}/reverse`;
});
after(() => server?.close());

// A sheet like fetch:bars makes, with one of each situation.
const row = (o) => ({ ...Object.fromEntries(COLUMNS.map((c) => [c, ''])), ...o });
const SHEET = [
  row({ bar_name: 'Has Address', address: '1 Known St, San Diego, CA 92115', neighborhood: 'College Area', latitude: '32.1', longitude: '-117.1' }),
  row({ bar_name: 'Good Lookup', latitude: '32.7134', longitude: '-117.1601', notes: 'No street address in OpenStreetMap — please add it; Neighborhood unknown — please add it' }),
  row({ bar_name: 'Street Only', latitude: '32.7200', longitude: '-117.1600', notes: 'No street address in OpenStreetMap — please add it' }),
  row({ bar_name: 'Too Far', latitude: '32.7300', longitude: '-117.1600', notes: 'No street address in OpenStreetMap — please add it' }),
  row({ bar_name: 'Team Filled', latitude: '32.7400', longitude: '-117.1600', music_type: 'Top 40', best_days: 'Fri', neighborhood: 'Our Name For It', notes: 'No street address in OpenStreetMap — please add it' }),
  row({ bar_name: 'No Pin', notes: 'No street address in OpenStreetMap — please add it' }),
  row({ bar_name: 'Nothing There', latitude: '32.7500', longitude: '-117.1600', notes: 'No street address in OpenStreetMap — please add it' }),
  row({ bar_name: 'Same Building', latitude: '32.7600', longitude: '-117.1600', notes: 'No street address in OpenStreetMap — please add it' }),
];
const ANSWERS = {
  32.7134: [200, nominatim(32.7135, -117.1601, FULL)],
  '32.72': [200, nominatim(32.72, -117.16, { road: 'Market Street', city: 'San Diego', postcode: '92101' })],
  32.73: [200, nominatim(32.7400, -117.1600, FULL)], // ~1.1 km away
  32.74: [200, nominatim(32.7400, -117.1601, { house_number: '10', road: 'B St', city: 'San Diego', postcode: '92104' })],
  32.75: [200, { error: 'Unable to geocode' }],
  32.76: [200, nominatim(32.7600, -117.1601, { house_number: '1', road: 'Known St', city: 'San Diego', postcode: '92115' })],
};
const normalAnswers = (lat) => ANSWERS[String(Number(lat))] ?? [200, { error: 'Unable to geocode' }];

let dir;
let file;
beforeEach(async () => {
  requests = [];
  respond = normalAnswers;
  dir = await mkdtemp(path.join(tmpdir(), 'searchbar-fill-'));
  file = path.join(dir, 'bars.csv');
  await writeFile(file, toCsv(SHEET, COLUMNS));
});

function runFill(env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, file], {
      cwd: dir,
      env: { PATH: process.env.PATH, NOMINATIM_URL: serverUrl, NOMINATIM_DELAY_MS: '40', NOMINATIM_RETRY_MS: '5', ...env },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}
const sheet = async () => Object.fromEntries(parse(await readFile(file, 'utf8'), { columns: true }).map((r) => [r.bar_name, r]));

describe('fill-addresses script', () => {
  test('fills what it can, explains what it can\'t, and never touches existing data', async () => {
    const { code, out } = await runFill();
    assert.equal(code, 0, out);
    const s = await sheet();

    assert.equal(s['Good Lookup'].address, '400 Fifth Avenue, San Diego, CA 92101');
    assert.equal(s['Good Lookup'].neighborhood, 'Downtown / Gaslamp');
    assert.match(s['Good Lookup'].notes, /^Address looked up from map location \(about 11 m away\) — double-check it$/);

    assert.equal(s['Street Only'].address, '');
    assert.match(s['Street Only'].notes, /Address lookup: no house number found near the map pin/);
    assert.equal(s['Too Far'].address, '');
    assert.match(s['Too Far'].notes, /too far to trust/);
    assert.equal(s['Nothing There'].address, '');
    assert.match(s['Nothing There'].notes, /no address found near the map pin/);

    // The team's own values survive.
    assert.equal(s['Team Filled'].address, '10 B St, San Diego, CA 92104');
    assert.equal(s['Team Filled'].music_type, 'Top 40');
    assert.equal(s['Team Filled'].best_days, 'Fri');
    assert.equal(s['Team Filled'].neighborhood, 'Our Name For It');

    // Existing address untouched, and never looked up.
    assert.equal(s['Has Address'].address, '1 Known St, San Diego, CA 92115');
    assert.ok(!requests.some((r) => r.lat === '32.1'));
    assert.equal(s['No Pin'].address, '');

    assert.match(out, /Filled in 3 address\(es\)\. 3 couldn't be found automatically/);
    assert.match(out, /1 bar\(s\) have no map location/);
  });

  test('two bars resolving to the same building are both flagged', async () => {
    await runFill();
    const s = await sheet();
    assert.equal(s['Same Building'].address, '1 Known St, San Diego, CA 92115');
    assert.match(s['Same Building'].notes, /Same address as another bar.*Has Address/);
    assert.match(s['Has Address'].notes, /Same address as another bar.*Same Building/);
  });

  test('asks the way Nominatim requires: address layer, JSON, identified app (no personal info)', async () => {
    await runFill();
    assert.equal(requests.length, 6);
    for (const r of requests) {
      assert.equal(r.params.format, 'jsonv2');
      assert.equal(r.params.layer, 'address');
      assert.equal(r.params.addressdetails, '1');
      assert.match(r.ua, /^searchBAR student project/);
      assert.doesNotMatch(r.ua, /@/);
    }
  });

  test('keeps to the rate limit (waits between lookups)', async () => {
    await runFill({ NOMINATIM_DELAY_MS: '120' });
    const gaps = requests.slice(1).map((r, i) => r.at - requests[i].at);
    assert.ok(Math.min(...gaps) >= 110, `gaps: ${gaps}`);
  });

  test('re-running does no new lookups (already-tried rows are skipped)', async () => {
    await runFill();
    const before = await readFile(file, 'utf8');
    requests = [];
    const { code, out } = await runFill();
    assert.equal(code, 0);
    assert.match(out, /Nothing to look up/);
    assert.equal(requests.length, 0);
    assert.equal(await readFile(file, 'utf8'), before);
  });

  test('"busy" (429) is waited out and retried', async () => {
    respond = (lat, n) => (n === 1 ? [429, { error: 'Too Many Requests' }] : normalAnswers(lat));
    const { code, out } = await runFill();
    assert.equal(code, 0, out);
    assert.match(out, /lookup service busy — waiting/);
    assert.equal((await sheet())['Good Lookup'].address, '400 Fifth Avenue, San Diego, CA 92101');
  });

  test('if the service dies half-way: progress is saved, and a re-run continues where it stopped', async () => {
    respond = (lat, n) => (n <= 2 ? normalAnswers(lat) : [500, { error: 'down' }]);
    const first = await runFill();
    assert.equal(first.code, 1);
    assert.match(first.out, /Stopped: the lookup service failed \(HTTP 500\)/);
    assert.match(first.out, /Run "npm run fill:addresses" again later/);
    let s = await sheet();
    assert.equal(s['Good Lookup'].address, '400 Fifth Avenue, San Diego, CA 92101', 'work before the failure is saved');

    respond = normalAnswers;
    requests = [];
    const second = await runFill();
    assert.equal(second.code, 0, second.out);
    assert.ok(!requests.some((r) => r.lat === '32.7134' || r.lat === '32.72'), 'finished rows are not looked up again');
    s = await sheet();
    assert.equal(s['Team Filled'].address, '10 B St, San Diego, CA 92104');
  });

  test('a backup of the sheet is made before changing it', async () => {
    const original = await readFile(file, 'utf8');
    await runFill();
    assert.equal(await readFile(`${file}.bak`, 'utf8'), original);
  });

  test('missing sheet -> tells you to run fetch:bars first', async () => {
    const child = await new Promise((resolve) => {
      const c = spawn(process.execPath, [SCRIPT, path.join(dir, 'nope.csv')], { env: { PATH: process.env.PATH } });
      let out = '';
      c.stderr.on('data', (d) => { out += d; });
      c.on('close', (code) => resolve({ code, out }));
    });
    assert.equal(child.code, 1);
    assert.match(child.out, /Run "npm run fetch:bars" first/);
  });
});
