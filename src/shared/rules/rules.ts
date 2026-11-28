// Per-room rule settings. A host can override any of these when creating a
// room; everything defaults to the house rules, so an untouched room behaves
// exactly like the game always has.
//
// Card values and the black-3 pile block are deliberately NOT here: they
// define the game rather than flavour it.

import type { GameRules } from "../types.ts";

export type { GameRules };

/** Every numeric setting; the boolean switches are handled by hand below. */
export type NumericKnob =
  | "targetScore"
  | "handSize"
  | "boardThresholds"
  | "cleanCanasta"
  | "closingCanasta"
  | "mixedCanasta"
  | "redThreeBonus"
  | "goingOutBonus"
  | "minNaturals"
  | "maxMeldSize"
  | "canastaSize"
  | "decks";

/** Compile-time check that the list above stays in step with GameRules. */
const NUMERIC_ONLY: Record<Exclude<keyof GameRules, "redThreeDoubled" | "hideNames">, true> = {
  targetScore: true,
  handSize: true,
  boardThresholds: true,
  cleanCanasta: true,
  closingCanasta: true,
  mixedCanasta: true,
  redThreeBonus: true,
  goingOutBonus: true,
  minNaturals: true,
  maxMeldSize: true,
  canastaSize: true,
  decks: true,
};
void NUMERIC_ONLY;

export const DEFAULT_RULES: GameRules = {
  targetScore: 2000,
  handSize: 11,
  boardThresholds: [60, 90, 120],
  // A clean first canasta is 200 + 100 = 300, which is the classic total.
  cleanCanasta: 100,
  closingCanasta: 200,
  mixedCanasta: 100,
  redThreeBonus: 100,
  redThreeDoubled: false,
  goingOutBonus: 100,
  minNaturals: 3,
  maxMeldSize: 12,
  canastaSize: 7,
  decks: 2,
  hideNames: false,
};

/** Score bands: under 1000 uses [0], 1000–1499 uses [1], 1500+ uses [2]. */
export const THRESHOLD_BANDS: Array<{ min: number; index: 0 | 1 | 2 }> = [
  { min: 0, index: 0 },
  { min: 1000, index: 1 },
  { min: 1500, index: 2 },
];

interface Knob {
  key: Exclude<NumericKnob, "boardThresholds">;
  label: string;
  min: number;
  max: number;
}

/** Integer knobs and their accepted ranges, shared by the UI and the server. */
export const RULE_KNOBS: Knob[] = [
  { key: "targetScore", label: "Game target", min: 500, max: 10000 },
  { key: "handSize", label: "Cards per hand", min: 7, max: 15 },
  { key: "cleanCanasta", label: "Clean canasta", min: 0, max: 1000 },
  { key: "closingCanasta", label: "First canasta", min: 0, max: 1000 },
  { key: "mixedCanasta", label: "Further canasta", min: 0, max: 1000 },
  { key: "redThreeBonus", label: "Red three", min: 0, max: 500 },
  { key: "goingOutBonus", label: "Going out", min: 0, max: 500 },
  { key: "minNaturals", label: "Naturals per meld", min: 2, max: 5 },
  { key: "maxMeldSize", label: "Meld size cap", min: 7, max: 15 },
  { key: "canastaSize", label: "Canasta size", min: 5, max: 9 },
  { key: "decks", label: "Decks", min: 2, max: 4 },
];

export const THRESHOLD_LIMITS: Array<{ label: string; min: number; max: number }> = [
  { label: "Opens at (under 1000)", min: 10, max: 200 },
  { label: "Opens at (1000–1499)", min: 30, max: 300 },
  { label: "Opens at (1500+)", min: 50, max: 400 },
];

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampThresholds(input: unknown, notes: string[]): [number, number, number] {
  const raw = Array.isArray(input) ? input : [];
  const out = THRESHOLD_LIMITS.map((limit, i) =>
    clampInt(raw[i], DEFAULT_RULES.boardThresholds[i]!, limit.min, limit.max),
  );
  // Each band must be at least as hard as the one below it.
  for (let i = 1; i < out.length; i++) {
    if (out[i]! < out[i - 1]!) {
      notes.push(`${THRESHOLD_LIMITS[i]!.label} raised to ${out[i - 1]} so the bands stay in order.`);
      out[i] = out[i - 1]!;
    }
  }
  return [out[0]!, out[1]!, out[2]!];
}

/**
 * Coerce anything (localStorage JSON, a socket message, an old save) into a
 * usable GameRules. Never throws: out-of-range values are clamped and the
 * caller gets a human-readable note per fix.
 */
export function normalizeRules(input: unknown): { rules: GameRules; notes: string[] } {
  const notes: string[] = [];
  const src = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const rules: GameRules = { ...DEFAULT_RULES, boardThresholds: [...DEFAULT_RULES.boardThresholds] };
  const mutable = rules as unknown as Record<string, number>;
  const fallbackOf = DEFAULT_RULES as unknown as Record<string, number>;
  for (const knob of RULE_KNOBS) {
    const raw = src[knob.key];
    const cleaned = clampInt(raw, fallbackOf[knob.key]!, knob.min, knob.max);
    if (raw !== undefined && raw !== null && raw !== "" && cleaned !== raw) {
      notes.push(`${knob.label} set to ${cleaned} (allowed ${knob.min}–${knob.max}).`);
    }
    mutable[knob.key] = cleaned;
  }
  rules.boardThresholds = clampThresholds(src.boardThresholds, notes);
  rules.redThreeDoubled = src.redThreeDoubled === true;
  rules.hideNames = src.hideNames === true;
  return { rules, notes };
}