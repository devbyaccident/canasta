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

export function sameRules(a, b) {
  return JSON.stringify(normalizeRules(a).rules) === JSON.stringify(normalizeRules(b).rules);
}

export { DEFAULT_RULES };