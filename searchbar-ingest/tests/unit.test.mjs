// Unit tests for the cleaning/validation logic in scripts/ingest-bars.mjs.
// No database needed. Run with:  npm test
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  toEnum, toDays, mapHeaders, buildBar, isPublicKey, MUSIC_TYPES, VIBES,
} from '../scripts/ingest-bars.mjs';

const music = (v) => toEnum(v, MUSIC_TYPES, {
  HIPHOP: 'HIP_HOP', RAP: 'HIP_HOP', ELECTRONIC: 'EDM', TOP40: 'TOP_40', LATIN: 'LATIN_MIXED',
});

// Helper: run buildBar on a plain object whose keys are already the field names.
const STD_COLS = mapHeaders([
  'bar_name', 'neighborhood', 'address', 'music_type', 'vibe', 'best_days', 'latitude', 'longitude',
]);
const row = (overrides = {}) => ({
  bar_name: 'Test Bar',
  neighborhood: 'College Area',
  address: '1 Test St, San Diego, CA 92115',
  music_type: 'TOP_40',
  vibe: 'COLLEGE_BAR',
  best_days: 'THU,FRI',
  latitude: '',
  longitude: '',
  ...overrides,
});

describe('toEnum (music type / vibe)', () => {
  test('accepts exact enum values', () => {
    for (const m of MUSIC_TYPES) assert.equal(music(m), m);
  });
  test('ignores case, spaces and hyphens', () => {
    assert.equal(music('hip hop'), 'HIP_HOP');
    assert.equal(music('Hip-Hop'), 'HIP_HOP');
    assert.equal(music('  top 40 '), 'TOP_40');
    assert.equal(music('Latin Mixed'), 'LATIN_MIXED');
  });
  test('maps friendly aliases', () => {
    assert.equal(music('Top40'), 'TOP_40');
    assert.equal(music('rap'), 'HIP_HOP');
    assert.equal(music('Latin'), 'LATIN_MIXED');
  });
  test('blank -> null (missing), unknown -> undefined (invalid)', () => {
    assert.equal(music(''), null);
    assert.equal(music(undefined), null);
    assert.equal(music('Jazz'), undefined);
  });
});

describe('toDays (best days)', () => {
  test('full names, abbreviations and mixed separators', () => {
    assert.deepEqual(toDays('Thursday, Friday, Saturday').days, ['THU', 'FRI', 'SAT']);
    assert.deepEqual(toDays('Fri/Sat').days, ['FRI', 'SAT']);
    assert.deepEqual(toDays('tue;thu').days, ['TUE', 'THU']);
    assert.deepEqual(toDays('Thurs and Sat').days, ['THU', 'SAT']);
    assert.deepEqual(toDays('Tues & Weds').days, ['TUE', 'WED']);
  });
  test('Google Forms checkbox format ("Monday, Wednesday")', () => {
    assert.deepEqual(toDays('Monday, Wednesday').days, ['MON', 'WED']);
  });
  test('"weekend" expands to Fri + Sat', () => {
    assert.deepEqual(toDays('weekend').days, ['FRI', 'SAT']);
  });
  test('sorted Mon..Sun and de-duplicated', () => {
    assert.deepEqual(toDays('Sun, Mon, sunday, MON').days, ['MON', 'SUN']);
  });
  test('ranges like "Mon-Thu" expand to every day in between', () => {
    assert.deepEqual(toDays('Mon-Thu').days, ['MON', 'TUE', 'WED', 'THU']);
    assert.deepEqual(toDays('Thursday - Saturday').days, ['THU', 'FRI', 'SAT']);
  });
  test('wrap-around range "Fri-Sun"', () => {
    assert.deepEqual(toDays('Fri-Sun').days, ['FRI', 'SAT', 'SUN']);
  });
  test('unknown words are reported, not silently dropped', () => {
    const { days, bad } = toDays('Thu, Funday');
    assert.deepEqual(days, ['THU']);
    assert.deepEqual(bad, ['FUNDAY']);
  });
  test('words that merely start like a day are not days ("Monster" is not Monday)', () => {
    assert.deepEqual(toDays('Monster').bad, ['MONSTER']);
    assert.deepEqual(toDays('Sunset').days, []);
  });
  test('plurals: "Thursdays and Saturdays"', () => {
    assert.deepEqual(toDays('Thursdays and Saturdays').days, ['THU', 'SAT']);
  });
  test('empty input -> no days', () => {
    assert.deepEqual(toDays('').days, []);
    assert.deepEqual(toDays(undefined).days, []);
  });
});

describe('mapHeaders', () => {
  test('our own CSV headers', () => {
    assert.deepEqual(Object.keys(STD_COLS).sort(), [
      'address', 'bar_name', 'best_days', 'latitude', 'longitude', 'music_type', 'neighborhood', 'vibe',
    ]);
  });
  test('Google Form response headers (Title Case, extra Timestamp column)', () => {
    const cols = mapHeaders(['Timestamp', 'Bar Name', 'Address', 'Neighborhood', 'Music Type', 'Vibe', 'Best Days to Go']);
    assert.equal(cols.bar_name, 'Bar Name');
    assert.equal(cols.music_type, 'Music Type');
    assert.equal(cols.best_days, 'Best Days to Go');
    assert.equal(cols.timestamp, undefined);
  });
  test('missing columns are simply absent', () => {
    const cols = mapHeaders(['name', 'address']);
    assert.equal(cols.bar_name, 'name');
    assert.equal(cols.music_type, undefined);
  });
});

describe('buildBar', () => {
  test('valid row -> record with exactly the bars table columns', () => {
    const { bar, errors } = buildBar(row(), STD_COLS);
    assert.equal(errors, undefined);
    const { updated_at, ...rest } = bar;
    assert.ok(!Number.isNaN(Date.parse(updated_at)));
    assert.deepEqual(rest, {
      bar_name: 'Test Bar',
      neighborhood: 'College Area',
      address: '1 Test St, San Diego, CA 92115',
      music_type: 'TOP_40',
      vibe: 'COLLEGE_BAR',
      best_days: ['THU', 'FRI'],
      latitude: null,
      longitude: null,
    });
  });
  test('collapses extra whitespace', () => {
    const { bar } = buildBar(row({ bar_name: '  The   Test  Bar ', address: ' 1  Test St,  San Diego ' }), STD_COLS);
    assert.equal(bar.bar_name, 'The Test Bar');
    assert.equal(bar.address, '1 Test St, San Diego');
  });
  test('vibe is optional', () => {
    const { bar } = buildBar(row({ vibe: '' }), STD_COLS);
    assert.equal(bar.vibe, null);
  });
  test('neighborhood is derived from the ZIP when blank', () => {
    const { bar } = buildBar(row({ neighborhood: '', address: '5 Beach Ln, San Diego, CA 92109' }), STD_COLS);
    assert.equal(bar.neighborhood, 'Pacific Beach');
  });
  test('blank neighborhood + unknown ZIP -> error', () => {
    const { errors } = buildBar(row({ neighborhood: '', address: '5 Nowhere Rd' }), STD_COLS);
    assert.match(errors.join(), /neighborhood is required/);
  });
  test('every required field is checked, and all errors are reported at once', () => {
    const { errors } = buildBar(row({ bar_name: '', address: '', neighborhood: '', music_type: '', best_days: '' }), STD_COLS);
    assert.equal(errors.length, 5);
  });
  test('invalid enum values are rejected with a helpful message', () => {
    assert.match(buildBar(row({ music_type: 'Jazz' }), STD_COLS).errors[0], /"Jazz" is not one of HIP_HOP/);
    assert.match(buildBar(row({ vibe: 'Rooftop' }), STD_COLS).errors[0], /"Rooftop" is not one of COLLEGE_BAR/);
  });
  test('coordinates are parsed as numbers', () => {
    const { bar } = buildBar(row({ latitude: '32.7757', longitude: '-117.0719' }), STD_COLS);
    assert.equal(bar.latitude, 32.7757);
    assert.equal(bar.longitude, -117.0719);
  });
  test('bad coordinates are rejected', () => {
    assert.ok(buildBar(row({ latitude: 'abc', longitude: '1' }), STD_COLS).errors);
    assert.ok(buildBar(row({ latitude: '95', longitude: '1' }), STD_COLS).errors);
  });
  test('only one of latitude/longitude is rejected (map pin needs both)', () => {
    assert.ok(buildBar(row({ latitude: '32.7', longitude: '' }), STD_COLS).errors);
  });
});

describe('isPublicKey (stops people using the website key by mistake)', () => {
  const jwt = (payload) => `x.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;
  test('new-style keys', () => {
    assert.equal(isPublicKey('sb_publishable_abc'), true);
    assert.equal(isPublicKey('sb_secret_abc'), false);
  });
  test('legacy JWT keys', () => {
    assert.equal(isPublicKey(jwt({ role: 'anon' })), true);
    assert.equal(isPublicKey(jwt({ role: 'service_role' })), false);
  });
  test('garbage is not treated as public (the API will reject it instead)', () => {
    assert.equal(isPublicKey('not-a-key'), false);
  });
});
