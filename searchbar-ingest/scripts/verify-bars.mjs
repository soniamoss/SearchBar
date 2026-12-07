#!/usr/bin/env node
/**
 * searchBAR — verify the database after an ingestion (READ-ONLY, safe on the real project)
 *
 * Usage:
 *   node scripts/verify-bars.mjs data/bars.csv     # check the sheet landed correctly + security checks
 *   node scripts/verify-bars.mjs                   # security/health checks only
 *
 * Env vars (or a .env file):
 *   SUPABASE_URL               (or VITE_SUPABASE_URL, as in the React app)
 *   SUPABASE_PUBLISHABLE_KEY   (or SUPABASE_ANON_KEY / VITE_SUPABASE_PUBLISHABLE_KEY / VITE_SUPABASE_ANON_KEY)
 *
 * It ONLY uses the publishable key — the same public key the website uses — and refuses
 * the secret key. That key is not allowed to change data, so this script cannot alter
 * the database. See checkWriteBlocked() for the one write *attempt* it makes, and why
 * that attempt can't leave anything behind.
 */

import { pathToFileURL } from 'node:url';
import { parse } from 'csv-parse/sync';
import { createClient } from '@supabase/supabase-js';
import { loadCsv, mapHeaders, buildBar, isPublicKey, isUnfilled } from './ingest-bars.mjs';

const BAR_COLUMNS = ['bar_id', 'bar_name', 'neighborhood', 'address', 'music_type', 'vibe', 'best_days', 'latitude', 'longitude'];
const COMPARED = ['bar_name', 'neighborhood', 'address', 'music_type', 'vibe', 'best_days', 'latitude', 'longitude'];

// ---------------------------------------------------------------------------
// Result collector
// ---------------------------------------------------------------------------
function makeReport() {
  const results = [];
  return {
    pass: (msg) => results.push({ level: 'pass', msg }),
    warn: (msg, details = []) => results.push({ level: 'warn', msg, details }),
    fail: (msg, details = []) => results.push({ level: 'fail', msg, details }),
    print() {
      const icon = { pass: '✓', warn: '!', fail: '✗' };
      for (const r of results) {
        console.log(`  ${icon[r.level]} ${r.msg}`);
        for (const d of (r.details ?? []).slice(0, 25)) console.log(`      - ${d}`);
        if ((r.details ?? []).length > 25) console.log(`      … and ${r.details.length - 25} more`);
      }
      const n = (l) => results.filter((r) => r.level === l).length;
      console.log(`\n${n('pass')} passed, ${n('warn')} warning(s), ${n('fail')} failed.`);
      return n('fail') === 0;
    },
  };
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

// Read every bar, 1000 at a time (Supabase caps a single response at 1000 rows).
async function fetchAllBars(supabase) {
  const all = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from('bars').select(BAR_COLUMNS.join(',')).order('bar_id').range(from, from + 999);
    if (error) return { error };
    all.push(...data);
    if (data.length < 1000) return { bars: all };
  }
}

const sameValue = (field, a, b) => {
  if (field === 'best_days') return [...(a ?? [])].sort().join() === [...(b ?? [])].sort().join();
  if (field === 'latitude' || field === 'longitude') {
    if (a == null || b == null) return a == null && b == null;
    return Math.abs(Number(a) - Number(b)) < 1e-9;
  }
  return (a ?? null) === (b ?? null);
};
const show = (v) => (Array.isArray(v) ? `[${v.join(',')}]` : v === null || v === undefined ? '(empty)' : JSON.stringify(v));

async function compareWithSheet(report, source, dbBars) {
  const rows = parse(await loadCsv(source), { columns: true, skip_empty_lines: true, trim: true, bom: true });
  const cols = mapHeaders(rows.length ? Object.keys(rows[0]) : []);

  // Same rules as the ingestion: rejected rows were never meant to go in; last duplicate wins.
  const expected = new Map();
  let rejected = 0;
  let unfilled = 0;
  for (const row of rows) {
    if (isUnfilled(row, cols) && !/^example\b/i.test(String(row[cols.bar_name] ?? '').trim())) { unfilled++; continue; }
    const { bar } = buildBar(row, cols);
    if (bar) expected.set(bar.address.toLowerCase(), bar);
    else rejected++;
  }
  if (unfilled) report.warn(`${unfilled} bar(s) in the sheet don't have music_type/best_days filled in yet, so they weren't expected in the database`);
  if (rejected) report.warn(`${rejected} row(s) in the sheet are invalid and were not expected in the database (run the ingest --dry-run to see why)`);

  const dbByAddress = new Map(dbBars.map((b) => [b.address.toLowerCase(), b]));
  const missing = [];
  const mismatched = [];
  for (const [addr, want] of expected) {
    const got = dbByAddress.get(addr);
    if (!got) { missing.push(`${want.bar_name} — ${want.address}`); continue; }
    const diffs = COMPARED.filter((f) => !sameValue(f, want[f], got[f]))
      .map((f) => `${f}: sheet ${show(want[f])} vs database ${show(got[f])}`);
    if (diffs.length) mismatched.push(`${want.bar_name}: ${diffs.join('; ')}`);
  }

  const matched = expected.size - missing.length - mismatched.length;
  if (missing.length) report.fail(`${missing.length} bar(s) from the sheet are missing from the database`, missing);
  if (mismatched.length) report.fail(`${mismatched.length} bar(s) differ between the sheet and the database`, mismatched);
  if (!missing.length && !mismatched.length) report.pass(`All ${expected.size} valid bar(s) in the sheet are in the database with matching values`);
  else if (matched) report.pass(`${matched} bar(s) match the sheet exactly`);

  const extra = dbBars.filter((b) => !expected.has(b.address.toLowerCase()));
  if (extra.length) {
    report.warn(`${extra.length} bar(s) are in the database but not in this sheet (fine if they came from somewhere else)`,
      extra.map((b) => `${b.bar_name} — ${b.address}`));
  }
}

/**
 * Prove the public key can't add bars, without risking a real write:
 * the probe row has an EMPTY best_days list, which our schema's check constraint forbids.
 *  - Security rules on  -> Postgres refuses it with an RLS error (42501).     PASS
 *  - Security rules off -> the check constraint still refuses it (23514).    FAIL, but nothing written
 *  - Neither            -> it went in: we delete it again by its unique name. FAIL
 */
async function checkWriteBlocked(report, supabase) {
  const marker = `__searchbar_verify_probe_${Date.now()}_${Math.random().toString(36).slice(2)}__`;
  const { error } = await supabase.from('bars').insert({
    bar_name: marker, address: marker, neighborhood: marker, music_type: 'ROCK', best_days: [],
  });

  if (error?.code === '42501') {
    report.pass('Publishable key is blocked from adding bars (security rules are on)');
  } else if (error?.code === '23514' || error?.code === '23502') {
    report.fail('SECURITY: the publishable key got past the security rules — only a column rule stopped this test row. Anyone visiting the site could edit bars. Run: alter table bars enable row level security;');
  } else if (error) {
    report.warn(`Could not confirm write protection (unexpected error ${error.code ?? ''}: ${error.message})`);
  } else {
    const { error: delErr } = await supabase.from('bars').delete().eq('bar_name', marker);
    report.fail(`SECURITY: the publishable key was able to ADD a bar. Anyone visiting the site can change data. Turn on row level security for "bars". ${delErr ? `The test row "${marker}" could NOT be removed — delete it in the Table Editor.` : 'The test row was removed again.'}`);
  }
}

async function checkRatingsView(report, supabase, barCount) {
  const { count, error } = await supabase.from('bar_ratings').select('bar_id', { count: 'exact', head: true });
  if (error) { report.fail(`bar_ratings view is not readable: ${error.message}`); return; }
  if (count !== barCount) report.fail(`bar_ratings has ${count} row(s) but bars has ${barCount} — the view should have one row per bar`);
  else report.pass('bar_ratings view works (one row per bar)');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
export async function main(args = process.argv.slice(2)) {
  try { process.loadEnvFile('.env'); } catch { /* no .env — fine */ }
  const env = process.env;
  const url = env.SUPABASE_URL || env.VITE_SUPABASE_URL;
  const key = env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY
    || env.VITE_SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_ANON_KEY;

  if (!url || !key) {
    console.error('Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY (the public key from the website code). See README.md.');
    return 1;
  }
  if (!isPublicKey(key)) {
    console.error('verify only accepts the PUBLISHABLE key (sb_publishable_... or the anon key).');
    console.error('That keeps it read-only. Do not give it the secret key.');
    return 1;
  }

  const source = args.find((a) => !a.startsWith('--'));
  const supabase = createClient(url, key, { auth: { persistSession: false } });
  const report = makeReport();
  console.log(`\nVerifying ${url} (read-only)${source ? ` against ${source}` : ''} ...\n`);

  const { bars, error } = await fetchAllBars(supabase);
  if (error) {
    report.fail(`Could not read the bars table: ${error.message}`,
      ['Does the table exist with the columns from supabase/schema.sql?', 'Is there a "public read bars" policy?']);
    report.print();
    return 1;
  }
  report.pass(`bars table is publicly readable with the expected columns (${bars.length} bar(s))`);

  if (source) await compareWithSheet(report, source, bars);
  await checkWriteBlocked(report, supabase);
  await checkRatingsView(report, supabase, bars.length);

  return report.print() ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }).catch((err) => { console.error(err); process.exit(1); });
}
