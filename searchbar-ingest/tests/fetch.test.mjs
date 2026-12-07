// Unit tests for scripts/fetch-bars.mjs — turning OpenStreetMap data into the spreadsheet.
// Uses a saved response in OpenStreetMap's real format (made-up bars). No network needed.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { parse } from 'csv-parse/sync';
import {
  buildQuery, elementToRow, elementsToRows, mergeIntoSheet, toCsv, COLUMNS, SAN_DIEGO_BBOX,
  download, overpassErrorText,
} from '../scripts/fetch-bars.mjs';
import { mapHeaders, buildBar, isUnfilled } from '../scripts/ingest-bars.mjs';

const { elements } = JSON.parse(readFileSync(new URL('./fixtures/overpass-response.json', import.meta.url)));
const { rows, unnamed } = elementsToRows(elements);
const byName = (name) => rows.filter((r) => r.bar_name === name);
const one = (name) => { const r = byName(name); assert.equal(r.length, 1, name); return r[0]; };

describe('buildQuery', () => {
  test('asks for bars, pubs, nightclubs and beer gardens in the San Diego box', () => {
    const q = buildQuery();
    assert.match(q, /\[out:json\]/);
    assert.match(q, /amenity"~"\^\(bar\|pub\|nightclub\|biergarten\)\$"/);
    assert.match(q, new RegExp(SAN_DIEGO_BBOX.join(',').replace(/\./g, '\\.')));
    assert.match(q, /out center tags;/); // "center" gives buildings a map point too
  });
});

describe('elementToRow', () => {
  test('a fully-tagged bar fills name, address, neighborhood and coordinates', () => {
    assert.deepEqual(one('Fixture College Tavern'), {
      bar_name: 'Fixture College Tavern',
      neighborhood: 'College Area',
      address: '5500 Campanile Drive, San Diego, CA 92115',
      music_type: '',
      vibe: '',
      best_days: '',
      latitude: 32.775123,
      longitude: -117.071235,
      osm_id: 'node/1001',
      type: 'bar',
      website: 'https://fixture-tavern.example',
      opening_hours: 'Mo-Su 11:00-02:00',
      notes: '',
    });
  });
  test('music_type, vibe and best_days are always left blank for the team', () => {
    for (const r of rows) assert.deepEqual([r.music_type, r.vibe, r.best_days], ['', '', '']);
  });
  test('buildings (ways) use their center point; other cities keep their own name', () => {
    const pub = one('Fixture Village Pub');
    assert.equal(pub.latitude, 32.7712);
    assert.equal(pub.address, '8000 La Mesa Boulevard, La Mesa, CA 91942');
    assert.equal(pub.neighborhood, 'La Mesa');
    assert.equal(pub.osm_id, 'way/2002');
  });
  test('missing city defaults to San Diego', () => {
    assert.equal(one('Fixture Beach Bar').address, '700 Garnet Avenue, San Diego, CA 92109');
  });
  test('OpenStreetMap\'s own neighborhood (addr:suburb) wins over the ZIP guess', () => {
    assert.equal(one('Fixture "Hops, Malt & Co" Garden').neighborhood, 'University Heights');
  });
  test('no street address -> blank address with a note, still in the sheet', () => {
    const club = one('Fixture Gaslamp Club');
    assert.equal(club.address, '');
    assert.match(club.notes, /No street address/);
    assert.equal(club.type, 'nightclub');
  });
  test('unknown ZIP -> blank neighborhood with a note', () => {
    const r = one('Fixture Unmapped Zip Bar');
    assert.equal(r.neighborhood, '');
    assert.match(r.notes, /Neighborhood unknown/);
  });
  test('unnamed places are skipped', () => {
    assert.equal(elementToRow({ type: 'node', id: 1, lat: 1, lon: 1, tags: { amenity: 'bar' } }), null);
    assert.equal(unnamed, 1);
  });
});

describe('city and ZIP checks (cases found in the real download)', () => {
  const bar = (tags, lat = 32.64, lon = -117.08) => elementToRow({ type: 'node', id: 9, lat, lon, tags: { amenity: 'bar', name: 'T', ...tags } });

  test('no city but a Chula Vista ZIP -> city comes from the ZIP, not "San Diego"', () => {
    const r = bar({ 'addr:housenumber': '317', 'addr:street': '3rd Avenue', 'addr:postcode': '91910' });
    assert.equal(r.address, '317 3rd Avenue, Chula Vista, CA 91910');
    assert.equal(r.neighborhood, 'Chula Vista');
    assert.equal(r.notes, '');
  });
  test('no city and a San Diego ZIP -> still San Diego', () => {
    const r = bar({ 'addr:housenumber': '1', 'addr:street': 'A St', 'addr:postcode': '92115' });
    assert.equal(r.address, '1 A St, San Diego, CA 92115');
  });
  test('city far outside the area (OpenStreetMap mistake) -> flagged, and not used as the neighborhood', () => {
    const r = bar({ 'addr:housenumber': '8555', 'addr:street': 'Station Village Lane', 'addr:city': 'Carlsbad', 'addr:postcode': '92018' }, 32.774, -117.142);
    assert.match(r.notes, /Address says "Carlsbad", which is outside San Diego/);
    assert.equal(r.neighborhood, '');
  });
  test('city that contradicts a known ZIP -> flagged', () => {
    const r = bar({ 'addr:housenumber': '1', 'addr:street': 'A St', 'addr:city': 'San Diego', 'addr:postcode': '91910' });
    assert.match(r.notes, /City "San Diego" doesn't match ZIP 91910 \(that's Chula Vista\)/);
  });
  test('correct addresses are NOT flagged', () => {
    const cases = [
      { 'addr:city': 'Chula Vista', 'addr:postcode': '91910' },
      { 'addr:city': 'San Diego', 'addr:postcode': '92101' },
      { 'addr:city': 'La Jolla', 'addr:postcode': '92037' }, // La Jolla is part of San Diego
      { 'addr:city': 'Bonita', 'addr:postcode': '91902' },
      { 'addr:city': 'El Cajon', 'addr:postcode': '92022' }, // ZIP we don't know: no guessing
    ];
    for (const c of cases) {
      const r = bar({ 'addr:housenumber': '1', 'addr:street': 'A St', ...c });
      assert.doesNotMatch(r.notes, /check the address/, JSON.stringify(c));
    }
  });
});

describe('elementsToRows', () => {
  test('a bar mapped twice (point + building) becomes one row', () => {
    assert.equal(byName('Fixture Beach Bar').length, 1);
  });
  test('11 named places -> 10 rows (one duplicate merged, one unnamed skipped)', () => {
    assert.equal(rows.length, 10);
  });
  test('two bars at one address are both kept, and flagged', () => {
    assert.match(one('Fixture Upstairs Lounge').notes, /Same address as another bar.*Fixture Downstairs Dive/);
    assert.match(one('Fixture Downstairs Dive').notes, /Same address as another bar.*Fixture Upstairs Lounge/);
  });
  test('two different bars with the same name are both kept, and flagged', () => {
    const twins = byName('Fixture Twin Pub');
    assert.equal(twins.length, 2);
    for (const t of twins) assert.match(t.notes, /Same name as another bar/);
  });
  test('sorted by neighborhood, bars with no neighborhood last', () => {
    const hoods = rows.map((r) => r.neighborhood);
    assert.equal(hoods.at(-1), '');
    const named = hoods.filter(Boolean);
    assert.deepEqual(named, [...named].sort((a, b) => a.localeCompare(b)));
  });
});

describe('mergeIntoSheet (re-running never loses the team\'s work)', () => {
  const filled = { ...one('Fixture College Tavern'), music_type: 'TOP_40', best_days: 'Thu, Fri', vibe: 'COLLEGE_BAR' };
  const handAdded = { bar_name: 'A Bar We Added By Hand', address: '1 Hand St, San Diego, CA 92115', music_type: 'ROCK', best_days: 'Sat' };

  test('existing rows are kept exactly as they were', () => {
    const { rows: merged } = mergeIntoSheet([filled, handAdded], rows);
    assert.deepEqual(merged[0], filled);
    assert.deepEqual(merged[1], handAdded);
  });
  test('only bars not already in the sheet are added', () => {
    const { rows: merged, added, kept } = mergeIntoSheet([filled, handAdded], rows);
    assert.equal(kept, 2);
    assert.equal(added, rows.length - 1);
    assert.equal(merged.filter((r) => r.bar_name === 'Fixture College Tavern').length, 1);
  });
  test('matches by OpenStreetMap ID even if the team renamed the bar', () => {
    // Name AND address changed, so the osm_id is the only thing that can match.
    const renamed = { ...filled, bar_name: 'College Tavern (renamed by us)', address: '5500 Campanile Dr' };
    const { rows: merged } = mergeIntoSheet([renamed], rows);
    assert.equal(merged.filter((r) => r.osm_id === 'node/1001').length, 1);
  });
  test('matches by address, and by name, for rows without an osm_id', () => {
    const byAddr = { bar_name: 'Different Name', address: '700 garnet avenue, san diego, ca 92109' };
    const byNameRow = { bar_name: 'fixture village pub', address: '' };
    const { rows: merged } = mergeIntoSheet([byAddr, byNameRow], rows);
    assert.equal(merged.filter((r) => /garnet/i.test(r.address)).length, 1);
    assert.equal(merged.filter((r) => /village pub/i.test(r.bar_name)).length, 1);
  });
  test('example rows left over from the template are removed', () => {
    const { rows: merged, removedExamples } = mergeIntoSheet([{ bar_name: 'Example College Bar' }, filled], rows);
    assert.equal(removedExamples, 1);
    assert.ok(!merged.some((r) => /^example/i.test(r.bar_name)));
  });
  test('running it twice in a row adds nothing the second time', () => {
    const first = mergeIntoSheet([], rows).rows;
    const second = mergeIntoSheet(first, rows);
    assert.equal(second.added, 0);
    assert.deepEqual(second.rows, first);
  });
});

describe('the downloaded sheet works with the ingestion', () => {
  const csv = toCsv(rows, COLUMNS);
  const parsed = parse(csv, { columns: true, skip_empty_lines: true });
  const cols = mapHeaders(Object.keys(parsed[0]));

  test('CSV round-trips, including names with commas and quotes', () => {
    assert.equal(parsed.length, rows.length);
    assert.ok(parsed.some((r) => r.bar_name === 'Fixture "Hops, Malt & Co" Garden'));
  });
  test('ingestion finds the right columns and ignores the helper ones', () => {
    assert.equal(cols.bar_name, 'bar_name');
    assert.equal(cols.music_type, 'music_type');
    assert.equal(cols.type, undefined);
  });
  test('untouched rows count as "not filled in yet", not errors', () => {
    assert.ok(parsed.every((r) => isUnfilled(r, cols)));
  });
  test('once music_type and best_days are filled in, a row is valid', () => {
    const r = { ...parsed.find((x) => x.bar_name === 'Fixture College Tavern'), music_type: 'Top 40', best_days: 'Thu-Sat' };
    const { bar, errors } = buildBar(r, cols);
    assert.equal(errors, undefined);
    assert.equal(bar.neighborhood, 'College Area');
    assert.deepEqual(bar.best_days, ['THU', 'FRI', 'SAT']);
    assert.equal(bar.latitude, 32.775123);
  });
  test('a filled-in row with no address is still rejected (address is required)', () => {
    const r = { ...parsed.find((x) => x.bar_name === 'Fixture Gaslamp Club'), music_type: 'EDM', best_days: 'Sat' };
    assert.match(buildBar(r, cols).errors.join(), /address is required/);
  });
});

// ---------------------------------------------------------------------------
// download(): retries and error messages, against fake servers that misbehave
// the way the real OpenStreetMap servers did (HTTP 502, XML error pages).
// ---------------------------------------------------------------------------
// The exact error page format Overpass sends.
const overpassErrorPage = (text) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en" lang="en"><head>
  <meta http-equiv="content-type" content="text/html; charset=utf-8" lang="en"/>
  <title>OSM3S Response</title>
</head>
<body>
<p>The data included in this document is from www.openstreetmap.org. The data is made available under ODbL.</p>
<p><strong style="color:#FF0000">Error</strong>: ${text} </p>
</body>
</html>`;

// Start a fake server that gives each request the next response in the list.
async function fakeServer(responses) {
  let i = 0;
  const server = http.createServer((req, res) => {
    const [status, body] = responses[Math.min(i++, responses.length - 1)];
    res.writeHead(status, { 'content-type': body.startsWith('{') ? 'application/json' : 'text/html' });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/api/interpreter`, requests: () => i, close: () => server.close() };
}
const ok = JSON.stringify({ elements: [{ type: 'node', id: 1, lat: 32.7, lon: -117.1, tags: { amenity: 'bar', name: 'X' } }] });
const quiet = { delayMs: 1, log: () => {} };

describe('download (retries and real error messages)', () => {
  test('pulls the reason out of an Overpass error page', () => {
    assert.equal(
      overpassErrorText(overpassErrorPage('runtime error: Query timed out in "query" at line 2 after 121 seconds.')),
      'runtime error: Query timed out in "query" at line 2 after 121 seconds.',
    );
  });

  test('HTTP 502 twice, then success -> waits and retries, and gets the data', async () => {
    const s = await fakeServer([[502, '<html>Bad Gateway</html>'], [502, '<html>Bad Gateway</html>'], [200, ok]]);
    try {
      const elements = await download('q', [s.url], quiet);
      assert.equal(elements.length, 1);
      assert.equal(s.requests(), 3);
    } finally { s.close(); }
  });

  test('error page with status 200 (what the backup servers sent) is shown, not "invalid JSON"', async () => {
    const page = overpassErrorPage('runtime error: open64: 0 Success /osm3s_osm_base Dispatcher_Client::request_read_and_idx::rate_limited. Please check /api/status for the quota of your IP address.');
    const s = await fakeServer([[200, page]]);
    const lines = [];
    try {
      await assert.rejects(download('q', [s.url], { ...quiet, log: (l) => lines.push(l) }), /rate_limited/);
      assert.ok(!lines.join('\n').includes('not valid JSON'));
      assert.equal(s.requests(), 3, 'rate limiting is "busy", so it is retried');
    } finally { s.close(); }
  });

  test('a non-busy error (bad query) is not retried on the same server', async () => {
    const s = await fakeServer([[400, overpassErrorPage('line 1: parse error: Unknown type "nodez"')]]);
    try {
      await assert.rejects(download('q', [s.url], quiet), /HTTP 400: line 1: parse error/);
      assert.equal(s.requests(), 1);
    } finally { s.close(); }
  });

  test('first server down for good -> moves on to the next server', async () => {
    const bad = await fakeServer([[502, 'Bad Gateway']]);
    const good = await fakeServer([[200, ok]]);
    try {
      const elements = await download('q', [bad.url, good.url], quiet);
      assert.equal(elements.length, 1);
      assert.equal(bad.requests(), 3);
      assert.equal(good.requests(), 1);
    } finally { bad.close(); good.close(); }
  });

  test('a timeout "remark" inside a normal-looking JSON reply counts as busy', async () => {
    const remark = JSON.stringify({ elements: [], remark: 'runtime error: Query timed out in "query" at line 2 after 120 seconds.' });
    const s = await fakeServer([[200, remark], [200, ok]]);
    try {
      assert.equal((await download('q', [s.url], quiet)).length, 1);
      assert.equal(s.requests(), 2);
    } finally { s.close(); }
  });

  test('everything down -> one clear message listing each server\'s reason', async () => {
    const a = await fakeServer([[502, 'Bad Gateway']]);
    const b = await fakeServer([[200, overpassErrorPage('runtime error: Query run out of memory')]]);
    try {
      await assert.rejects(download('q', [a.url, b.url], quiet), (err) => {
        assert.match(err.message, /all servers are busy or down/);
        assert.match(err.message, /HTTP 502: Bad Gateway/);
        assert.match(err.message, /error page: runtime error: Query run out of memory/);
        return true;
      });
    } finally { a.close(); b.close(); }
  });
});
