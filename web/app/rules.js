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

export function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    return { bestMove: raw?.bestMove === true };
  } catch {
    return { bestMove: false };
  }
}

export function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ bestMove: prefs?.bestMove === true }));
  } catch {
    // Private mode: the switch simply does not persist.
  }
}

export function sameRules(a, b) {
  return JSON.stringify(normalizeRules(a).rules) === JSON.stringify(normalizeRules(b).rules);
}

export { DEFAULT_RULES };