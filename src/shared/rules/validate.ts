// Pure rule predicates. No state mutation lives here — the engine applies
// results. Every rule below is exercised by tests/engine.test.ts.

import { cardValue, isBlackThree, isJoker, isRedThree, isWild } from "../cards.ts";
import type { Card, Meld, Rank } from "../types.ts";

export interface MeldDraft {
  /** The natural rank of the meld. */
  rank: Rank;
  cards: Card[];
  /** Existing meld id in the team, or null for a new meld. */
  meldId: string | null;
}

/**
 * Meld threshold a team must reach to get on the board, based on its score.
 * Under 1000 → 60, 1000–1499 → 90, 1500+ → 120.
 */
export function boardThreshold(teamScore: number): number {
  if (teamScore >= 1500) return 120;
  if (teamScore >= 1000) return 90;
  return 60;
}

/** Natural cards required at the bottom of a meld. */
export const MIN_NATURAL_PER_MELD = 3;

/**
 * Maximum wilds in a meld: there must always be more natural cards than
 * wilds (`naturalCount - 1`; a 7-natural canasta can hold at most 6 wilds).
 */
export function maxWilds(naturalCount: number): number {
  return Math.max(0, naturalCount - 1);
}

export function canastaTarget(rank: Rank): number {
  return rank === "3" ? 4 : 7;
}

export function isCanasta(meld: { cards: Card[] }): boolean {
  const naturals = meld.cards.filter((c) => !isWild(c));
  const rank = naturals[0]?.rank;
  if (!rank) return false;
  return meld.cards.length >= canastaTarget(rank);
}

/** Cards that may never be melded. */
export function isUnmeldable(card: Card): boolean {
  return card.rank === "3" || isJoker(card) ? false : isRedThree(card) || isBlackThree(card);
}

export function validateMeldShape(rank: Rank, cards: Card[]): string | null {
  const naturals = cards.filter((c) => !isWild(c));
  const wilds = cards.filter((c) => isWild(c));

  for (const c of naturals) {
    if (c.rank !== rank) return `A ${rank} meld can only contain ${rank}s.`;
    if (c.rank === "3") return "Threes cannot be melded.";
    if (c.rank === "JOKER") return "Jokers are wild and cannot be a meld's rank.";
  }

  if (rank === "3") return "Threes cannot be melded.";

  if (naturals.length < MIN_NATURAL_PER_MELD) {
    return `A new meld needs at least ${MIN_NATURAL_PER_MELD} natural cards.`;
  }
  if (naturals.length + wilds.length > 12) {
    return "A meld cannot grow beyond 12 cards.";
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
 * the first meld needs three naturals.
 */
export function validateOpeningMeld(
  teamMeldValue: number,
  cards: Card[],
  teamScore: number,
): string | null {
  const total = teamMeldValue + cards.reduce((acc, c) => acc + cardValue(c), 0);
  const need = boardThreshold(teamScore);
  if (total < need) {
    return `Your team needs ${need} points on the table to get on the board (that would be ${total}). Try melding more cards at once.`;
  }
  return null;
}

export function validateAddToMeld(meld: Meld, cards: Card[]): string | null {
  if (meld.cards.length === 0) return "That meld is empty.";
  const rank = meld.rank;
  const combined = [...meld.cards, ...cards];
  const naturals = combined.filter((c) => !isWild(c));
  const wilds = combined.filter((c) => isWild(c));
  for (const c of naturals) {
    if (c.rank !== rank) return `This meld is ${rank}s only.`;
  }
  if (combined.length > 12) return "A meld cannot grow beyond 12 cards.";
  if (wilds.length > maxWilds(naturals.length)) {
    return `Too many wild cards for ${naturals.length} naturals (max ${maxWilds(naturals.length)}).`;
  }
  return null;
}