// Pure rule predicates. No state mutation lives here — the engine applies
// results. Every rule below is exercised by tests/engine.test.ts.
//
// Shapes and thresholds come from GameRules so a room's settings decide them.

import { cardValue, isBlackThree, isJoker, isRedThree, isWild } from "../cards.ts";
import type { Card, GameRules, Meld, Rank } from "../types.ts";
import { DEFAULT_RULES } from "./rules.ts";

export interface MeldDraft {
  /** The natural rank of the meld. */
  rank: Rank;
  cards: Card[];
  /** Existing meld id in the team, or null for a new meld. */
  meldId: string | null;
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

export function isCanasta(rules: GameRules, meld: { cards: Card[] }): boolean {
  const naturals = meld.cards.filter((c) => !isWild(c));
  const rank = naturals[0]?.rank;
  if (!rank) return false;
  return meld.cards.length >= canastaTarget(rules, rank);
}

/** Cards that may never be melded. */
export function isUnmeldable(card: Card): boolean {
  return card.rank === "3" || isJoker(card) ? false : isRedThree(card) || isBlackThree(card);
}

export function validateMeldShape(rules: GameRules, rank: Rank, cards: Card[]): string | null {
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