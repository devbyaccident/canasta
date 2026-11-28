// Pure rule predicates. No state mutation lives here — the engine applies
// results. Every rule below is exercised by tests/engine.test.ts.
//
// Shapes and thresholds come from GameRules so a room's settings decide them.

import { cardValue, isBlackThree, isJoker, isRedThree, isWild } from "../cards.ts";
import type { Card, GameRules, Meld, Rank, Suit } from "../types.ts";
import { DEFAULT_RULES } from "./rules.ts";

export interface MeldDraft {
  /** The natural rank of the meld. */
  rank: Rank;
  cards: Card[];
  /** Existing meld id in the team, or null for a new meld. */
  meldId: string | null;
  /** Set for a run instead of a set. */
  shape?: "set" | "run";
}

/**
 * Meld threshold a team must reach to get on the board, based on its score:
 * the room's three bands (default 60 / 90 / 120).
 */
export function boardThreshold(rules: GameRules, teamScore: number): number {
  const [low, mid, high] = rules.boardThresholds;
  if (teamScore >= 1500) return high;
  if (teamScore >= 1000) return mid;
  return low;
}

/**
 * Maximum wilds in a meld: there must always be more natural cards than
 * wilds (`naturalCount - 1`; a 7-natural canasta can hold at most 6 wilds).
 */
export function maxWilds(naturalCount: number): number {
  return Math.max(0, naturalCount - 1);
}

export function canastaTarget(rules: GameRules, rank: Rank): number {
  return rank === "3" ? 4 : rules.canastaSize;
}

export function isCanasta(rules: GameRules, meld: { cards: Card[]; shape?: string }): boolean {
  // Ranks are unique inside a run (a gap is filled by a wild), so a run's
  // canasta size is decided by the room, never by the threes exception.
  if (meld.shape === "run") return meld.cards.length >= rules.canastaSize;
  const naturals = meld.cards.filter((c) => !isWild(c));
  const rank = naturals[0]?.rank;
  if (!rank) return false;
  return meld.cards.length >= canastaTarget(rules, rank);
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

/**
 * The run's ranks from low to high: 3 through king. Aces are left out because
 * an ace can sit either side of the two, which would make A-2-3-4-5 ambiguous
 * once wilds fill holes — and wilds are 2s.
 */
export const RUN_RANKS: Rank[] = ["3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];

/** Position of a rank inside a run, or -1 when the card cannot be in one. */
export function runRankIndex(rank: Rank): number {
  return RUN_RANKS.indexOf(rank);
}

export function isRunShape(shape: string | undefined): boolean {
  return shape === "run";
}

export interface RunSpan {
  /** Rank of the first card in the run (the lowest natural). */
  low: Rank;
  /** Rank of the last card. */
  high: Rank;
  /** Natural ranks present, for gap checks. */
  naturals: Rank[];
  /** Rank each wild fills, in the order the wilds are stored. */
  wildRanks: Rank[];
}

/**
 * Work out where the naturals of run `cards` sit and what each wild fills.
 * Wilds must land in a hole between two naturals (never below the lowest or
 * above the highest), and every natural must share `suit` if one is given.
 * Returns null when no reading of the wilds is legal — callers turn that into
 * a message, since "which hole" depends on the attempt.
 */
export function runSpan(cards: Card[], suit?: Suit): RunSpan | null {
  const naturals = cards.filter((c) => !isWild(c));
  const wilds = cards.filter(isWild);
  if (naturals.length === 0) return null;
  if (naturals.some((c) => isJoker(c) || (suit !== undefined && c.suit !== suit))) return null;
  const idx = naturals.map((c) => runRankIndex(c.rank));
  if (idx.some((i) => i < 0)) return null;
  if (new Set(idx).size !== idx.length) return null; // one rank twice
  const unique = new Set(idx);
  const low = Math.min(...idx);
  const high = Math.max(...idx);
  // Every wild fills an interior hole, so there must be exactly that many.
  const holes: number[] = [];
  for (let i = low + 1; i < high; i++) {
    if (!unique.has(i)) holes.push(i);
  }
  if (holes.length !== wilds.length) return null;
  return {
    low: RUN_RANKS[low]!,
    high: RUN_RANKS[high]!,
    naturals: RUN_RANKS.filter((_, i) => unique.has(i)),
    wildRanks: holes.map((i) => RUN_RANKS[i]!),
  };
}

/** Just the span, no legality — for a meld already on the table. */
export function runBounds(cards: Card[]): { low: Rank; high: Rank } | null {
  const naturals = cards.filter((c) => !isWild(c));
  const idx = naturals.map((c) => runRankIndex(c.rank)).filter((i) => i >= 0);
  if (idx.length === 0) return null;
  return { low: RUN_RANKS[Math.min(...idx)]!, high: RUN_RANKS[Math.max(...idx)]! };
}

/** Order a run's cards low to high with each wild in the hole it fills. */
export function sortRun(cards: Card[]): Card[] {
  const span = runSpan(cards);
  if (!span) {
    const naturals = cards.filter((c) => !isWild(c)).sort(compareRun);
    return [...naturals, ...cards.filter(isWild).sort(compareRun)];
  }
  const naturals = new Map(cards.filter((c) => !isWild(c)).map((c) => [c.rank, c]));
  const wilds = cards.filter(isWild).slice();
  const out: Card[] = [];
  for (let i = runRankIndex(span.low); i <= runRankIndex(span.high); i++) {
    const rank = RUN_RANKS[i]!;
    const natural = naturals.get(rank);
    if (natural) out.push(natural);
    else out.push(wilds.shift()!);
  }
  out.push(...wilds);
  return out;
}

function compareRun(a: Card, b: Card): number {
  return runRankIndex(a.rank) - runRankIndex(b.rank) || (a.suit < b.suit ? -1 : a.suit > b.suit ? 1 : 0);
}

/** Same-suit, hole-free sequence with wilds only in the middle. */
export function validateRunShape(
  rules: GameRules,
  cards: Card[],
  startSuit?: Suit,
): string | null {
  const naturals = cards.filter((c) => !isWild(c));
  const wilds = cards.filter((c) => isWild(c));
  if (cards.some(isUnmeldable)) return "Threes cannot be melded.";
  if (naturals.length < Math.max(3, rules.minNaturals)) {
    return `A run needs at least ${Math.max(3, rules.minNaturals)} natural cards.`;
  }
  if (cards.length > rules.maxMeldSize) {
    return `A meld cannot grow beyond ${rules.maxMeldSize} cards.`;
  }
  const suit = startSuit ?? (naturals[0]!.suit as Suit);
  if (naturals.some((c) => c.suit !== suit)) return "A run is all one suit.";
  if (naturals.some((c) => runRankIndex(c.rank) < 0)) return "That card cannot be in a run.";
  // The run is the ladder of naturals; every wild must fill a hole *between*
  // two of them, so a wild at either end is refused however many are held.
  const idx = naturals.map((c) => runRankIndex(c.rank));
  if (new Set(idx).size !== idx.length) return "A run cannot hold the same card twice.";
  const low = Math.min(...idx);
  const high = Math.max(...idx);
  const holes: number[] = [];
  for (let i = low + 1; i < high; i++) if (!idx.includes(i)) holes.push(i);
  if (wilds.length > holes.length) {
    return holes.length === 0
      ? "A run must be an unbroken sequence of one suit."
      : "A wild may only fill a gap inside the run, not extend its end.";
  }
  if (holes.length > wilds.length) return "A gap in the run needs a wild to fill it.";
  if (wilds.length > maxWilds(naturals.length)) {
    return `Too many wild cards for ${naturals.length} naturals (max ${maxWilds(naturals.length)}).`;
  }
  return null;
}

/** Cards that may never be melded. */
export function isUnmeldable(card: Card): boolean {
  return card.rank === "3" || isJoker(card) ? false : isRedThree(card) || isBlackThree(card);
}

export function validateMeldShape(
  rules: GameRules,
  rank: Rank,
  cards: Card[],
  run?: { startSuit?: Suit },
): string | null {
  if (run) {
    if (rules.runsAllowed !== true) return "Runs are not allowed in this room.";
    return validateRunShape(rules, cards, run.startSuit);
  }
  const naturals = cards.filter((c) => !isWild(c));
  const wilds = cards.filter((c) => isWild(c));

  for (const c of naturals) {
    if (c.rank !== rank) return `A ${rank} meld can only contain ${rank}s.`;
    if (c.rank === "3") return "Threes cannot be melded.";
    if (c.rank === "JOKER") return "Jokers are wild and cannot be a meld's rank.";
  }

  if (rank === "3") return "Threes cannot be melded.";

  if (naturals.length < rules.minNaturals) {
    return `A new meld needs at least ${rules.minNaturals} natural cards.`;
  }
  if (naturals.length + wilds.length > rules.maxMeldSize) {
    return `A meld cannot grow beyond ${rules.maxMeldSize} cards.`;
  }
  if (wilds.length > maxWilds(naturals.length)) {
    return `Too many wild cards for ${naturals.length} naturals (max ${maxWilds(naturals.length)}).`;
  }
  return null;
}

/**
 * Opening total: before a team is on the board, the combined value of every
 * card it has laid (new melds and additions, wilds included) must reach the
 * board threshold for its score. `validateMeldShape` enforces the other part:
 * the first meld needs the room's minimum naturals.
 */
export function validateOpeningMeld(
  rules: GameRules,
  teamMeldValue: number,
  cards: Card[],
  teamScore: number,
): string | null {
  const total = teamMeldValue + cards.reduce((acc, c) => acc + cardValue(c), 0);
  const need = boardThreshold(rules, teamScore);
  if (total < need) {
    return `Your team needs ${need} points on the table to get on the board (that would be ${total}). Try melding more cards at once.`;
  }
  return null;
}

export function validateAddToMeld(
  rules: GameRules,
  meld: Meld,
  cards: Card[],
): string | null {
  if (meld.cards.length === 0) return "That meld is empty.";
  if (isRunShape(meld.shape)) {
    if (rules.runsAllowed !== true) return "Runs are not allowed in this room.";
    const combined = [...meld.cards, ...cards];
    const wilds = combined.filter(isWild).length;
    const naturals = combined.length - wilds;
    if (combined.length > rules.maxMeldSize) {
      return `A meld cannot grow beyond ${rules.maxMeldSize} cards.`;
    }
    // Only the run's two ends may be extended; an interior rank is a gap,
    // which only a wild fills (and a wild's hole is already taken).
    for (const card of cards) {
      if (isWild(card)) {
        return "A wild may only fill a gap inside a run; the ends take naturals.";
      }
      if (card.rank === "3" || card.rank === "JOKER") return "Threes cannot be melded.";
      const suit = meld.startSuit ?? meld.cards.find((c) => !isWild(c))?.suit;
      if (card.suit !== suit) return "A run is all one suit.";
      const bounds = runBounds(meld.cards);
      if (bounds) {
        const i = runRankIndex(card.rank);
        const low = runRankIndex(bounds.low);
        const high = runRankIndex(bounds.high);
        if (i !== low - 1 && i !== high + 1) {
          return "A run only grows at either end.";
        }
      }
    }
    if (wilds > maxWilds(naturals)) {
      return `Too many wild cards for ${naturals} naturals (max ${maxWilds(naturals)}).`;
    }
    return null;
  }
  const rank = meld.rank;
  const combined = [...meld.cards, ...cards];
  const naturals = combined.filter((c) => !isWild(c));
  const wilds = combined.filter((c) => isWild(c));
  for (const c of naturals) {
    if (c.rank !== rank) return `This meld is ${rank}s only.`;
  }
  if (combined.length > rules.maxMeldSize) {
    return `A meld cannot grow beyond ${rules.maxMeldSize} cards.`;
  }
  if (wilds.length > maxWilds(naturals.length)) {
    return `Too many wild cards for ${naturals.length} naturals (max ${maxWilds(naturals.length)}).`;
  }
  return null;
}

/** Convenience for tests and one-off checks that want the house rules. */
export function defaultRules(): GameRules {
  return { ...DEFAULT_RULES, boardThresholds: [...DEFAULT_RULES.boardThresholds] };
}