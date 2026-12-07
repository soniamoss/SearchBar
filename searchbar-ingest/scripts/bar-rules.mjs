/**
 * searchBAR — which bars to leave out. EDIT THIS FILE to change the rules.
 *
 * Used by scripts/clean-bars.mjs (npm run clean:bars). Bars matching these rules are
 * removed from the sheet and listed in data/removed-bars.csv with the reason, so
 * nothing disappears without a record.
 */

// Areas students can't get into. A bar whose map pin is inside one of these boxes is removed.
// Box = [south, west, north, east] in latitude/longitude.
export const EXCLUDED_AREAS = [
  {
    name: 'San Diego International Airport (terminals)',
    // North Harbor Drive to just north of the terminals, Terminal 2 west to Terminal 1 east.
    // Deliberately tight: Harbor Island (south of N Harbor Dr, e.g. Quinn's Ale House) and
    // Liberty Station (north-west) are outside it and stay in.
    box: [32.7295, -117.2150, 32.7355, -117.1850],
  },
];

// Bar names to leave out (exact name, ignoring capitals). Add a line to exclude another.
export const EXCLUDED_NAMES = [
  { name: 'Deja Vu', reason: 'likely not a student bar (strip club chain)' },
];
