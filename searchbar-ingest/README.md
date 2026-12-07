# searchBAR — bar ingestion

Gets **real San Diego bars** into the Supabase `bars` table, in three steps:

1. **Download** every bar, pub and nightclub in San Diego from OpenStreetMap into a
   spreadsheet, with name, address, neighborhood and map location filled in.
2. **Fill in** music type and best days (OpenStreetMap doesn't have those — that's the
   student part).
3. **Load** the filled-in bars into Supabase, and **verify** they landed correctly.

Bad rows are rejected with a reason instead of going in half-broken, and every step is
safe to re-run.

**What's here**

| Path | What it is |
|---|---|
| `scripts/fetch-bars.mjs` | Downloads real San Diego bars from OpenStreetMap into `data/bars.csv` |
| `scripts/fill-addresses.mjs` | Looks up missing street addresses from each bar's map location |
| `scripts/fill-neighborhoods.mjs` | Fills blank neighborhoods from the closest bars (no internet needed) |
| `scripts/clean-bars.mjs` | Applies the rules: removes airport/excluded bars, one bar per address, unique names |
| `scripts/bar-rules.mjs` | **The rules to edit**: excluded areas (airport) and excluded bar names |
| `scripts/ingest-bars.mjs` | Loads the filled-in bars into Supabase |
| `scripts/verify-bars.mjs` | Read-only check that the data landed correctly (safe on the real project) |
| `supabase/schema.sql` | Creates all tables from our UML (bars, reviews, favorites, bar_tips, profiles) |
| `data/bars.sample.csv` | Shows the spreadsheet format (example rows only — they're refused if you try to load them) |
| `.env.example` | Template for the Supabase URL + secret key |
| `tests/` | 153 automated tests (see [Tests](#tests)) |

---

## Running it on the real Supabase project

You need **Node.js 20.12+** and **access to our Supabase dashboard** (ask the project
owner to invite you: Organization → Team → Invite).

### Step 1 — Check what's already in the database
Supabase Dashboard → **SQL Editor** → run:
```sql
select table_name from information_schema.tables where table_schema = 'public';
```
- **No tables yet** → go to Step 2.
- **A `bars` table already exists** → **don't run `schema.sql`** (it would fail, and we
  don't want two versions of the truth). Compare its columns with `supabase/schema.sql`
  and tell the team; the script may need its column names adjusted to match.

### Step 2 — Create the tables (once only)
SQL Editor → paste all of `supabase/schema.sql` → **Run**.
It creates the tables, the `bar_ratings` view, and the security rules (anyone can read
bars/reviews; users can only edit their own reviews/favorites).

### Step 3 — Install
In a terminal, in this folder:
```bash
npm install
```

### Step 4 — Add the keys
Copy `.env.example` to a new file called `.env` and fill in both values from
**Project Settings → API Keys**:
- `SUPABASE_URL` — the project URL
- `SUPABASE_SERVICE_ROLE_KEY` — the **secret** key (`sb_secret_...`)

> ⚠️ The **publishable** key that's in the website code will **not** work — it's not
> allowed to add bars (on purpose). The script will tell you if you use it by mistake.
>
> ⚠️ **Never commit `.env` or paste the secret key in a group chat.** It bypasses all
> security. `.env` is already in `.gitignore`.

### Steps 5–5d in one go
```bash
npm run prepare:bars
```
runs download → look up addresses → fill neighborhoods → clean, in that order. Or run
them one at a time as described below.

### Step 5 — Download the real bars
```bash
npm run fetch:bars
```
Creates `data/bars.csv` with every bar, pub, nightclub and beer garden in the San Diego
area from OpenStreetMap (free, no key needed). Each row has `bar_name`, `address`,
`neighborhood`, `latitude` and `longitude` filled in, plus helper columns
(`type`, `website`, `opening_hours`, `notes`) that the loading step ignores.

**Safe to re-run:** rows already in the sheet are kept exactly as they are, including
anything your team filled in. Only bars not in the sheet yet get added. The old file is
backed up to `data/bars.csv.bak` first.

If it says the server is busy, wait a minute and run it again.

### Step 5b — Look up missing addresses
Many bars in OpenStreetMap have a map location but no street address (about half, in our
first download). Bars without an address can't be loaded, so look them up:
```bash
npm run fill:addresses
```
For each bar with a blank address, it asks OpenStreetMap's free address service
(Nominatim) for the street address at the bar's map pin. It's strict:

- it only uses a **full address with a house number** (a bare street name isn't enough);
- the address must be **within 150 m** of the bar's pin, or it's probably another building;
- every address it fills in is **marked in `notes`** ("Address looked up from map
  location (about 20 m away) — double-check it"), so give those a quick look;
- it **only fills blank cells**, never changing an address or anything your team typed.

It takes about 1 second per bar (Nominatim's rule), so ~4 minutes for 200. Progress is
saved as it goes. If it stops, run it again and it continues. Bars it can't find are
marked `Address lookup: ...` in `notes`; add those by hand if you want them on the site.

### Step 5c — Fill in blank neighborhoods
```bash
npm run fill:neighborhoods
```
For each bar with no neighborhood (usually an address with no ZIP), it looks at the 5
closest bars that have one and uses the neighborhood most of them share. Bars with no
other bar within 1.5 km are left blank. Each guess is marked in `notes`; guesses based
on fewer than 3 bars, or without a clear majority, are marked **WEAK guess**: check those.
Only blank neighborhoods are filled.

### Step 5d — Clean the sheet (apply the rules)
```bash
npm run clean:bars
```
Makes the sheet fit the database's rules, so nothing gets lost when loading:

1. **Removes bars students can't get into**: anything inside the airport terminals.
2. **Removes bars on the "leave out" list** (e.g. Deja Vu).
3. **One bar per address.** When several bars share an address, it keeps one: a bar your
   team already filled in first, then one whose address came from OpenStreetMap, then the
   one whose looked-up address was closest to its pin. If **two filled-in** bars share an
   address, it removes neither and flags them for you.
4. **Unique names.** Different locations of a chain get their neighborhood added:
   "Kilowatt Brewing (Ocean Beach)".

Every removed bar is listed in `data/removed-bars.csv` with the reason, so you can paste
one back if you want it (fix its address first). Safe to re-run.

**To change the rules**, edit `scripts/bar-rules.mjs`: add a bar name to
`EXCLUDED_NAMES` to leave it out, or an area to `EXCLUDED_AREAS`.

### Step 6 — Fill in music type and best days
Open `data/bars.csv` in Google Sheets, Excel or Numbers. For each bar you want on the site,
fill in **`music_type`** and **`best_days`** (and `vibe` if you like). See
[Spreadsheet format](#spreadsheet-format) for allowed values. Save as **CSV**.

- You don't have to do them all at once. Rows with music type and best days both blank
  are just **skipped** when loading, so load what you have and come back later.
- Read the **`notes`** column. It flags bars still missing a street address (add one, or
  the bar can't be loaded), addresses looked up automatically (double-check them), unknown neighborhoods, and two bars sharing a name or address
  (the database allows only one of each).
- Delete rows for places you don't want, e.g. a hotel lobby bar or a place that has closed.

### Step 7 — Dry run (checks everything, writes nothing)
```bash
npm run ingest:bars -- data/bars.csv --dry-run
```
It says how many bars are ready, how many are skipped because they aren't filled in yet,
and which rows have mistakes (reasons are printed and saved to `data/rejected-bars.json`).
Fix the mistakes, then run it again until it's clean.

### Step 8 — Load it for real
```bash
npm run ingest:bars -- data/bars.csv
```
Check the result in Dashboard → **Table Editor → bars**.

The loader refuses, rather than silently dropping, two filled-in rows with the same
address or name, and refuses to **overwrite a different bar** already in the database at
the same address. If a bar really was renamed, add `--allow-renames`.

Safe to re-run any time, e.g. after filling in more bars: bars are matched by **address**, so editing a row in the sheet
and re-running updates that bar. (Write each address the same way every time —
`100 Alpha Ave` and `100 alpha ave.` count as different addresses.)

### Step 9 — Verify it (read-only)
```bash
npm run verify -- data/bars.csv
```
This **only reads** — it uses the publishable key (the public one from the website code)
and refuses the secret key, so it can't change anything. Anyone on the team can run it,
no dashboard access needed. It checks:

- every valid bar in the sheet is in the database, with the same values
  (it prints the exact difference if not, e.g. `music_type: sheet "TOP_40" vs database "COUNTRY"`)
- bars in the database that aren't in the sheet (a warning, not an error)
- the website's public key **can't add bars** — i.e. the security rules are on
- the `bar_ratings` view works

All ✓ = good. Any ✗ = something to fix (the message says what). Run it without a file
(`npm run verify`) to do just the security/health checks.

> How it checks write protection without writing: it tries to add a test bar that
> breaks one of our own rules (no best days). With security on, it's refused for
> security reasons → pass. With security off, the rule still refuses it → fail, nothing
> written. If even that rule is missing, it deletes its test bar again and tells you.

### Got the example bars into the database by mistake?
An earlier version would load the template's example rows. Remove them in the SQL Editor:
```sql
delete from bars where bar_name like 'Example %';
```
(The loader now refuses them.)

### Loading straight from Google Sheets
In the sheet: **File → Share → Publish to web** → pick the tab → **CSV** → copy the link:
```bash
npm run ingest:bars -- "https://docs.google.com/spreadsheets/d/e/.../pub?output=csv" --dry-run
```

---

## Spreadsheet format

| Column | Required | Allowed values |
|---|---|---|
| `bar_name` | yes, unique | any text |
| `address` | yes, unique | full street address **including ZIP** |
| `neighborhood` | yes* | any text — *filled in from the ZIP if blank (92115 → College Area, 92109 → Pacific Beach, …) |
| `music_type` | yes | `HIP_HOP`, `EDM`, `TOP_40`, `ROCK`, `COUNTRY`, `LATIN_MIXED` |
| `vibe` | no | `COLLEGE_BAR`, `UPSCALE`, `SPEAKEASY`, `RESTAURANT_BAR`, `CLUB` |
| `best_days` | yes | one or more days |
| `latitude`, `longitude` | no (both or neither) | numbers, for map pins — right-click a spot in Google Maps to copy them |

`fetch:bars` fills in everything except `music_type`, `vibe` and `best_days`.

Normal spellings work: `Top 40`, `hip hop`, `Latin`, `college bar`, `Thursday`,
`Thurs`, `Fri/Sat`, `Mon-Thu`, `Thursday to Saturday`, `weekend`.
Google Form headers like `Bar Name` or `Best Days to Go` are recognized too.

---

## Tests

**Unit tests** — no setup, no internet, about a second. They include turning a saved
OpenStreetMap response (made-up bars, real format) into the spreadsheet:
```bash
npm test
```

**Everything** — needs [Docker Desktop](https://www.docker.com/products/docker-desktop/) running:
```bash
npm run test:all
```
This starts a local copy of Supabase's database + API (Postgres + PostgREST — the same
software Supabase runs) loaded with `supabase/schema.sql`, runs the real script against it,
checks what's in the tables, then shuts it down.

Covered: correct types going in, re-running without duplicates, edits updating in place,
bad rows rejected with reasons, bar-name clashes, duplicate addresses in one file, loading
from a Google Sheet URL, `--dry-run`, `.env` loading, missing/wrong/publishable keys, the
website's publishable key being read-only, a `filterBars`-style query, the ratings view,
and the 1–5 rating check.

The whole workflow is tested end to end with fake OpenStreetMap servers: download →
look up missing addresses → fill in some bars → load (unfilled ones skipped) →
re-download (the team's work is kept) → verify. The address lookup has its own tests:
it refuses street-only and far-away results, never overwrites existing data, keeps to
Nominatim's rate limit, and picks up where it left off after a failure. Also: OpenStreetMap being busy leaves the sheet untouched, and the example rows
can't be loaded.

The `verify` script has its own tests, including: it changes nothing in the database,
it spots edited and missing bars, and — with the security rules deliberately switched
off — it reports the problem and leaves no test row behind.

---

## Notes on the schema (differences from the UML)
- `ED` in the MusicType enum is stored as `EDM` (looked cut off in the diagram).
- Users: Supabase Auth stores email + password hash itself, so there's no `passwordHash`
  column; usernames live in `profiles`, linked to the Supabase user ID (a UUID, not an int).
- `bars` has optional `latitude`/`longitude` (not in the UML) so Leaflet can place pins.

## Data credit
Bar names, addresses and locations come from **OpenStreetMap** (© OpenStreetMap
contributors, ODbL license). The license requires a visible credit — the Leaflet map's
"© OpenStreetMap contributors" line covers it. Keep it there.
