import type { Card } from "../types.ts";
import { RUN_RANKS, isRunShape, runRankIndex, sortRun } from "./validate.ts";
import type { Meld } from "../types.ts";

/**
 * The rank each card of a run covers, low to high. `sortRun` puts every wild
 * on the square it fills, so the first and last entry are the real ends and any
 * hole a wild left shows up in the middle.
 */
export function runSlotRanks(meld: Meld): number[] {
  if (!isRunShape(meld.shape)) return [];
  return sortRun(meld.cards)
    .map((c) => runRankIndex(c.rank))
    .filter((i) => i >= 0);
}

/**
 * The squares a card could still go on: the run's old ends plus each hole a
 * wild leaves between them (K-Joker-J still wants its Q).
 */
export function runOpenSquares(meld: Meld): number[] {
  const slots = runSlotRanks(meld);
  if (slots.length === 0) return [];
  const low = Math.min(...slots);
  const high = Math.max(...slots);
  const open: number[] = [low - 1];
  for (let at = low + 1; at < high; at++) if (!slots.includes(at)) open.push(at);
  open.push(high + 1);
  // 3 is the lowest rank and the ace the highest (it sits on the king only);
  // a square outside that is not part of a run.
  return open.filter((at) => at >= 0 && at <= RUN_RANKS.indexOf("A"));
}

/** True if `card` would go on this run: at an end, or into a wild's hole. */
export function takesRunCard(meld: Meld, card: Card): boolean {
  if (card.rank === "3") return false;
  const suit = meld.startSuit ?? meld.cards.find((c) => c.rank !== "2" && c.rank !== "JOKER")?.suit;
  if (card.suit !== suit) return false;
  return runOpenSquares(meld).includes(runRankIndex(card.rank));
}