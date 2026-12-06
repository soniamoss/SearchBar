# searchBAR — bar ingestion

Loads bars from a spreadsheet (CSV file or Google Sheet) into the Supabase `bars` table.
Bad rows are rejected with a reason instead of going in half-broken, and re-running it
updates bars instead of duplicating them.

**What's here**

| Path | What it is |
|---|---|
| `scripts/ingest-bars.mjs` | The ingestion script |
| `scripts/verify-bars.mjs` | Read-only check that the data landed correctly (safe on the real project) |
| `supabase/schema.sql` | Creates all tables from our UML (bars, reviews, favorites, bar_tips, profiles) |
| `data/bars.sample.csv` | Template for the bar spreadsheet |
| `.env.example` | Template for the Supabase URL + secret key |
| `tests/` | 60 automated tests (see [Tests](#tests)) |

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

### Step 5 — Fill in the spreadsheet
Copy `data/bars.sample.csv` to `data/bars.csv`, delete the example rows, add real bars
(Excel, Numbers or Google Sheets → export as CSV). See [Spreadsheet format](#spreadsheet-format).

### Step 6 — Dry run (checks everything, writes nothing)
```bash
npm run ingest:bars -- data/bars.csv --dry-run
```
Fix anything it rejects (reasons are printed and saved to `data/rejected-bars.json`),
then run it again until it's clean.

### Step 7 — Load it for real
```bash
npm run ingest:bars -- data/bars.csv
```
Check the result in Dashboard → **Table Editor → bars**.

Safe to re-run any time: bars are matched by **address**, so editing a row in the sheet
and re-running updates that bar. (Write each address the same way every time —
`100 Alpha Ave` and `100 alpha ave.` count as different addresses.)

### Step 8 — Verify it (read-only)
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

Normal spellings work: `Top 40`, `hip hop`, `Latin`, `college bar`, `Thursday`,
`Thurs`, `Fri/Sat`, `Mon-Thu`, `Thursday to Saturday`, `weekend`.
Google Form headers like `Bar Name` or `Best Days to Go` are recognized too.

---

## Tests

**Unit tests** — no setup, about a second:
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

The `verify` script has its own tests, including: it changes nothing in the database,
it spots edited and missing bars, and — with the security rules deliberately switched
off — it reports the problem and leaves no test row behind.

---

## Notes on the schema (differences from the UML)
- `ED` in the MusicType enum is stored as `EDM` (looked cut off in the diagram).
- Users: Supabase Auth stores email + password hash itself, so there's no `passwordHash`
  column; usernames live in `profiles`, linked to the Supabase user ID (a UUID, not an int).
- `bars` has optional `latitude`/`longitude` (not in the UML) so Leaflet can place pins.
