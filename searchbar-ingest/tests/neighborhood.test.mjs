// Tests for scripts/fill-neighborhoods.mjs (no network, no database).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { guessNeighborhood, fillNeighborhoods } from '../scripts/fill-neighborhoods.mjs';

// ~0.001° latitude ≈ 111 m.
const at = (neighborhood, lat, lon = -117.25) => ({ neighborhood, lat, lon });
const OB = [at('Ocean Beach', 32.7450), at('Ocean Beach', 32.7455), at('Ocean Beach', 32.7460), at('Ocean Beach', 32.7465)];
const PB = [at('Pacific Beach', 32.7950), at('Pacific Beach', 32.7955), at('Pacific Beach', 32.7960)];

describe('guessNeighborhood', () => {
  test('uses the neighborhood most nearby bars share', () => {
    assert.deepEqual(guessNeighborhood(32.7452, -117.25, [...OB, ...PB]), { neighborhood: 'Ocean Beach', agree: 4, of: 4 });
  });
  test('majority wins over a single closer bar', () => {
    const labeled = [at('Point Loma', 32.7451), at('Ocean Beach', 32.7455), at('Ocean Beach', 32.7456), at('Ocean Beach', 32.7457)];
    assert.equal(guessNeighborhood(32.7450, -117.25, labeled).neighborhood, 'Ocean Beach');
  });
  test('a tie goes to the neighborhood of the closer bars', () => {
    const labeled = [at('Ocean Beach', 32.7451), at('Point Loma', 32.7452), at('Point Loma', 32.7460), at('Ocean Beach', 32.7461)];
    assert.equal(guessNeighborhood(32.7450, -117.25, labeled).neighborhood, 'Ocean Beach');
  });
  test('uses at most 5 neighbors', () => {
    const many = Array.from({ length: 9 }, (_, i) => at('Ocean Beach', 32.7450 + i * 0.0001));
    assert.equal(guessNeighborhood(32.7450, -117.25, many).of, 5);
  });
  test('nothing within 1.5 km -> no guess', () => {
    assert.match(guessNeighborhood(32.90, -117.25, [...OB, ...PB]).reason, /no other bar within 1.5 km/);
  });
  test('no map location -> no guess', () => {
    assert.match(guessNeighborhood(NaN, NaN, OB).reason, /no map location/);
  });
});

describe('fillNeighborhoods', () => {
  const row = (o) => ({ bar_name: 'x', neighborhood: '', latitude: '', longitude: '', notes: '', ...o });

  test('fills only blanks, marks every guess, and replaces the "unknown" note', () => {
    const rows = [
      ...OB.map((b, i) => row({ bar_name: `ob${i}`, neighborhood: b.neighborhood, latitude: String(b.lat), longitude: '-117.25' })),
      row({ bar_name: 'blank', latitude: '32.7452', longitude: '-117.25', notes: 'Address looked up from map location (about 5 m away) — double-check it; Neighborhood unknown — please add it' }),
      row({ bar_name: 'team set', neighborhood: 'Our Pick', latitude: '32.9000', longitude: '-117.25' }), // far away, so it isn't a neighbor
    ];
    fillNeighborhoods(rows);
    const blank = rows.find((r) => r.bar_name === 'blank');
    assert.equal(blank.neighborhood, 'Ocean Beach');
    assert.equal(blank.notes, 'Address looked up from map location (about 5 m away) — double-check it; Neighborhood guessed from nearby bars (4 of 4 are in Ocean Beach) — check it');
    assert.equal(rows.find((r) => r.bar_name === 'team set').neighborhood, 'Our Pick');
  });
  test('a neighborhood the team typed is never changed, even when every bar around it disagrees', () => {
    const rows = [
      ...OB.map((b) => row({ neighborhood: b.neighborhood, latitude: String(b.lat), longitude: '-117.25' })),
      row({ bar_name: 'ours', neighborhood: 'Sunset Cliffs', latitude: '32.7452', longitude: '-117.25', notes: 'team note' }),
    ];
    const results = fillNeighborhoods(rows);
    const ours = rows.find((r) => r.bar_name === 'ours');
    assert.equal(ours.neighborhood, 'Sunset Cliffs');
    assert.equal(ours.notes, 'team note');
    assert.equal(results.length, 0, 'nothing was blank, so nothing should be guessed');
  });
  test('guesses from fewer than 3 bars, or without a clear majority, are marked WEAK', () => {
    const rows = [
      row({ bar_name: 'a', neighborhood: 'Mission Valley', latitude: '32.7700', longitude: '-117.15' }),
      row({ bar_name: 'b', neighborhood: 'Normal Heights', latitude: '32.7710', longitude: '-117.15' }),
      row({ bar_name: 'blank', latitude: '32.7701', longitude: '-117.15' }),
    ];
    fillNeighborhoods(rows);
    assert.match(rows[2].notes, /\(1 of 2 are in Mission Valley\) — WEAK guess, please check/);
  });
  test('an isolated bar stays blank, with the reason in notes', () => {
    const rows = [...OB.map((b) => row({ neighborhood: b.neighborhood, latitude: String(b.lat), longitude: '-117.25' })), row({ bar_name: 'far', latitude: '32.95', longitude: '-117.25' })];
    fillNeighborhoods(rows);
    assert.equal(rows.at(-1).neighborhood, '');
    assert.match(rows.at(-1).notes, /Neighborhood unknown \(no other bar within 1\.5 km\)/);
  });
  test('bars whose neighborhood was itself guessed are not used to guess others', () => {
    // Order matters: if "first" were filled and then used, "second" (only near "first") would be filled too.
    const rows = [
      ...OB.map((b) => row({ neighborhood: b.neighborhood, latitude: String(b.lat), longitude: '-117.25' })),
      row({ bar_name: 'first', latitude: '32.7550', longitude: '-117.25' }),  // ~1 km from OB: guessed
      row({ bar_name: 'second', latitude: '32.7650', longitude: '-117.25' }), // ~2 km from OB, ~1 km from "first"
    ];
    fillNeighborhoods(rows);
    assert.equal(rows.find((r) => r.bar_name === 'first').neighborhood, 'Ocean Beach');
    assert.equal(rows.find((r) => r.bar_name === 'second').neighborhood, '');
  });
});
