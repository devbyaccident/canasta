// Saved rule preferences for the host's own rooms. Lives in localStorage so a
// custom setup (target 4000, 10-card hands, say) is one tap away next time;
// anything missing or unreadable falls back to the house rules.

import { DEFAULT_RULES, normalizeRules } from "../shared/rules/rules.js";

const KEY = "canasta.rules";

export function loadRules() {
  try {
    const raw = localStorage.getItem(KEY);
    return normalizeRules(raw ? JSON.parse(raw) : undefined).rules;
  } catch {
    return { ...DEFAULT_RULES, boardThresholds: [...DEFAULT_RULES.boardThresholds] };
  }
}

export function saveRules(rules) {
  try {
    localStorage.setItem(KEY, JSON.stringify(normalizeRules(rules).rules));
  } catch {
    // Private mode: preferences simply do not persist.
  }
}

// Player preferences that are not part of the room's rules: they change this
// browser only (the best-move hint, for instance), never the table.
const PREFS_KEY = "canasta.prefs";

/** The suit colour palettes a player can pick from. */
export const CARD_COLOURS = [
  { key: "classic", label: "Classic", hint: "Red and black, like a paper deck." },
  { key: "four", label: "Four-colour", hint: "Black spades, red hearts, blue diamonds, green clubs." },
  { key: "contrast", label: "High contrast", hint: "Deeper reds, blues and greens for low-light play." },
];
const COLOUR_KEYS = CARD_COLOURS.map((c) => c.key);

export function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    const colours = COLOUR_KEYS.includes(raw?.cardColours) ? raw.cardColours : "classic";
    return { bestMove: raw?.bestMove === true, cardColours: colours };
  } catch {
    return { bestMove: false, cardColours: "classic" };
  }
}

export function savePrefs(prefs) {
  try {
    const colours = COLOUR_KEYS.includes(prefs?.cardColours) ? prefs.cardColours : "classic";
    localStorage.setItem(PREFS_KEY, JSON.stringify({ bestMove: prefs?.bestMove === true, cardColours: colours }));
  } catch {
    // Private mode: the switch simply does not persist.
  }
}

/**
 * Put the saved suit palette on <html> as a class, so every card on the page
 * follows it. Called before the first render on both the lobby and the table.
 */
export function applyCardColours(key = loadPrefs().cardColours) {
  const root = document.documentElement;
  for (const cls of [...root.classList]) if (cls.startsWith("suit-colours-")) root.classList.remove(cls);
  root.classList.add(`suit-colours-${COLOUR_KEYS.includes(key) ? key : "classic"}`);
}

export function sameRules(a, b) {
  return JSON.stringify(normalizeRules(a).rules) === JSON.stringify(normalizeRules(b).rules);
}

export { DEFAULT_RULES };