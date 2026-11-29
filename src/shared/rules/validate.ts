// Pure rule predicates. No state mutation lives here — the engine applies
// results. Every rule below is exercised by tests/engine.test.ts.
//
// Shapes and thresholds come from GameRules so a room's settings decide them.

import { cardValue, isBlackThree, isJoker, isRedThree, isWild, rankPlural } from "../cards.ts";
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
 * The run's ranks from low to high: 3 through king, then the ace on top. The
 * ace sits only above the king (10-J-Q-K-A): below the 3 it would be next to
 * the 2, which is a wild, and A-2-3-4-5 could be read either way.
 */
export const RUN_RANKS: Rank[] = ["3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];

/** The highest rank of a run, and the index of the ace above it. */
const RUN_TOP = RUN_RANKS.indexOf("K");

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
 * Every natural must share `suit` if one is given. When `wildSlots` names the
 * rank each wild fills, that is used and the run must be unbroken around it.
 * Otherwise wilds fill the holes inside the run first; any wild beyond that
 * fills the ends (below the low end, then above the high end), so 2 naturals +
 * 1 wild reads as J + Joker(Q) below it or Joker(Q) + K above it. Returns null
 * when no reading is legal — callers turn that into a message, since "which
 * hole" depends on the attempt.
 */
export function runSpan(cards: Card[], suit?: Suit, wildSlots?: Record<string, Rank>): RunSpan | null {
  const naturals = cards.filter((c) => !isWild(c));
  const wilds = cards.filter(isWild);
  if (naturals.length === 0) return null;
  if (naturals.some((c) => isJoker(c) || (suit !== undefined && c.suit !== suit))) return null;
  const idx = naturals.map((c) => runRankIndex(c.rank));
  if (idx.some((i) => i < 0)) return null;
  if (new Set(idx).size !== idx.length) return null; // one rank twice
  const unique = new Set(idx);
  let low = Math.min(...idx);
  let high = Math.max(...idx);
  const slots: number[] = [];
  // Wilds the player has already placed keep the rank they were told. One
  // left unplaced may fill any hole, but the ace only ever plays on top of the
  // king, so a run holding the ace must have the king under it — a natural, or
  // a wild playing it, chosen by the player or left for the run to decide.
  const statedRanks = new Set((wildSlots ? wilds.map((w) => wildSlots[w.id]) : []).filter((r): r is Rank => r !== undefined));
  const ace = unique.has(RUN_TOP + 1);
  const kingNatural = unique.has(RUN_TOP);
  const kingOpen = !kingNatural && !statedRanks.has("K") && wilds.length > statedRanks.size;
  if (ace && !kingNatural && !statedRanks.has("K") && !kingOpen) return null;
  for (const rank of statedRanks) {
    const at = rank === undefined ? -1 : runRankIndex(rank);
    if (at < 0 || at > RUN_TOP) return null;
    if (unique.has(at)) return null;
  }
  // Every rank between the lowest and highest card of the run is filled by a
  // natural, a stated wild, or an unplaced wild in the hole it belongs to.
  const ring = [...wilds.map((w) => (wildSlots ? wildSlots[w.id] : undefined)).filter((r): r is Rank => r !== undefined).map((r) => runRankIndex(r)), ...unique];
  low = Math.min(...ring);
  high = Math.max(...ring);
  // The free wild goes on the king, so the ace is not left hanging.
  if (ace && kingOpen) slots.push(RUN_TOP);
  const holes: number[] = [];
  // Spots already taken: a natural, a stated wild, or the king the free wild
  // was just put on.
  const taken = new Set<number>([...unique, ...slots, ...[...statedRanks].map((r) => runRankIndex(r))]);
  for (let i = low + 1; i < high; i++) {
    if (taken.has(i)) continue;
    holes.push(i);
  }
  if (holes.length > wilds.length - statedRanks.size - slots.length) return null;
  slots.push(...holes);
  // Extra wilds extend the run at the ends. A wild cannot go below the 3 or
  // above the king: a wild there would be the 2 or the ace, which is not in a
  // run, so an over-long wild list has no legal reading.
  let spare = wilds.length - statedRanks.size - slots.length;
  while (spare > 0 && low > 0) {
    low--;
    slots.push(low);
    spare--;
  }
  while (spare > 0 && high < RUN_TOP) {
    high++;
    slots.push(high);
    spare--;
  }
  if (spare > 0) return null;
  slots.sort((a, b) => a - b);
  return {
    low: RUN_RANKS[low]!,
    high: RUN_RANKS[high]!,
    naturals: RUN_RANKS.filter((_, i) => unique.has(i)),
    wildRanks: slots.map((i) => RUN_RANKS[i]!),
  };
}

/** Just the span, no legality — for a meld already on the table. */
export function runBounds(cards: Card[]): { low: Rank; high: Rank } | null {
  const naturals = cards.filter((c) => !isWild(c));
  const idx = naturals.map((c) => runRankIndex(c.rank)).filter((i) => i >= 0);
  if (idx.length === 0) return null;
  return { low: RUN_RANKS[Math.min(...idx)]!, high: RUN_RANKS[Math.max(...idx)]! };
}

/** Order a run's cards low to high, each wild where it fills a hole. */
export function sortRun(cards: Card[], wildSlots?: Record<string, Rank>): Card[] {
  const span = runSpan(cards, undefined, wildSlots);
  if (!span) {
    const naturals = cards.filter((c) => !isWild(c)).sort(compareRun);
    return [...naturals, ...cards.filter(isWild).sort(compareRun)];
  }
  const naturals = new Map(cards.filter((c) => !isWild(c)).map((c) => [c.rank, c]));
  const wilds = cards.filter(isWild).slice();
  const out: Card[] = [];
  // The span already covers end wilds, so every slot is either a natural or
  // one wild's landing spot. A stated wild goes to the rank it names.
  for (let i = runRankIndex(span.low); i <= runRankIndex(span.high); i++) {
    const rank = RUN_RANKS[i]!;
    const natural = naturals.get(rank);
    if (natural) {
      out.push(natural);
      continue;
    }
    const namedAt = wildSlots ? wilds.findIndex((w) => wildSlots[w.id] === rank) : -1;
    const pick = namedAt >= 0 ? wilds.splice(namedAt, 1)[0]! : wilds.shift()!;
    out.push(pick);
  }
  out.push(...wilds);
  return out;
}

function compareRun(a: Card, b: Card): number {
  return runRankIndex(a.rank) - runRankIndex(b.rank) || (a.suit < b.suit ? -1 : a.suit > b.suit ? 1 : 0);
}

/**
 * A run: 3 or more cards of one suit in order. Wilds may sit anywhere — a gap
 * in the middle or either end — and the only rule that ties a lay to its
 * wilds is the same one sets use: more naturals than wilds. When `wildSlots`
 * names the rank each wild fills, those ranks are checked instead of being
 * worked out.
 */
export function validateRunShape(
  rules: GameRules,
  cards: Card[],
  startSuit?: Suit,
  wildSlots?: Record<string, Rank>,
): string | null {
  const naturals = cards.filter((c) => !isWild(c));
  const wilds = cards.filter((c) => isWild(c));
  if (cards.some(isUnmeldable)) return "Threes never join a set or a run: a red 3 is played on its own, and a black 3 is only discarded.";
  if (naturals.length === 0) return "A run needs at least one natural card.";
  if (cards.length < 3) return "A run needs at least three cards.";
  if (cards.length > rules.maxMeldSize) {
    return `A play cannot grow beyond ${rules.maxMeldSize} cards.`;
  }
  const suit = startSuit ?? (naturals[0]!.suit as Suit);
  if (naturals.some((c) => c.suit !== suit)) return "A run is all one suit.";
  if (naturals.some((c) => runRankIndex(c.rank) < 0)) return "That card cannot be in a run.";
  const idx = naturals.map((c) => runRankIndex(c.rank));
  if (new Set(idx).size !== idx.length) return "A run cannot hold the same card twice.";
  // The ace sits on the king only — a real king, or a wild playing one, either
  // chosen by the player or left for the run to put there.
  const kingUnderAce =
    idx.includes(RUN_TOP) ||
    wilds.some((w) => wildSlots?.[w.id] === "K") ||
    wilds.some((w) => wildSlots?.[w.id] === undefined);
  if (idx.includes(RUN_TOP + 1) && !kingUnderAce) {
    return "An ace only joins a run on top of the king (J-Q-K-A).";
  }
  if (wilds.length >= naturals.length) {
    const w = wilds.length === 1 ? "1 wild" : `${wilds.length} wilds`;
    return `A play needs more natural cards than wilds (${naturals.length} natural${naturals.length === 1 ? "" : "s"}, ${w}).`;
  }
  // The wilds must have somewhere to sit: every rank they did not cover,
  // from the 3 up to the king.
  const room = RUN_RANKS.length - naturals.length;
  if (wilds.length > room) {
    return "Those wilds do not fit in the run: there is no gap left for them.";
  }
  return checkWildSlots(naturals, wilds, wildSlots) ?? checkStatedSpan(naturals, wilds, wildSlots);
}

/**
 * A stated run must be unbroken from its lowest to its highest card: wilds
 * cannot leave a gap between them, and only the ends may be open.
 */
function checkStatedSpan(naturals: Card[], wilds: Card[], wildSlots?: Record<string, Rank>): string | null {
  if (!wildSlots || wilds.length === 0) return null;
  const taken = [
    ...naturals.map((c) => runRankIndex(c.rank)),
    ...wilds.map((w) => runRankIndex(wildSlots[w.id]!)),
  ].filter((i) => i >= 0);
  if (taken.length === 0) return null;
  const low = Math.min(...taken);
  const high = Math.max(...taken);
  if (high - low + 1 !== taken.length) {
    return "A run cannot skip a card: move the wild to fill the gap, or put it at an end.";
  }
  return null;
}

/**
 * When a run's wilds name the rank each one fills, every wild must name one
 * and no two cards may claim the same rank. The named ranks come from the run
 * itself, so a wild cannot stand in for the 2 or the ace. Without the map the
 * span decides, as `runSpan` does.
 */
export function checkWildSlots(
  naturals: Card[],
  wilds: Card[],
  wildSlots?: Record<string, Rank>,
): string | null {
  if (!wildSlots) return null;
  const named = wilds.filter((w) => wildSlots[w.id] !== undefined);
  if (named.length !== wilds.length) {
    return "Tell the game which card each wild stands for.";
  }
  const claimed = new Map<number, string>();
  for (const c of naturals) claimed.set(runRankIndex(c.rank), c.id);
  for (const w of wilds) {
    const at = runRankIndex(wildSlots[w.id]!);
    if (at > RUN_TOP) return "A wild cannot be the ace: the ace sits above the king on its own.";
    if (at < 0) return "A wild cannot stand in for the 2 or the ace in a run.";
    const taken = claimed.get(at);
    if (taken !== undefined) return "Two cards cannot fill the same place in a run.";
    claimed.set(at, w.id);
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
  run?: { startSuit?: Suit; wildSlots?: Record<string, Rank> },
): string | null {
  if (run) {
    return validateRunShape(rules, cards, run.startSuit, run.wildSlots);
  }
  const naturals = cards.filter((c) => !isWild(c));
  const wilds = cards.filter((c) => isWild(c));

  for (const c of naturals) {
    if (c.rank !== rank) return `A play of ${rankPlural(rank)} can only hold ${rankPlural(rank)} and wilds.`;
    if (c.rank === "3") return "Threes never join a set or a run: a red 3 is played on its own, and a black 3 is only discarded.";
    if (c.rank === "JOKER") return "Jokers are wild and cannot be a play's rank.";
  }

  if (rank === "3") return "Threes never join a set or a run: a red 3 is played on its own, and a black 3 is only discarded.";

  // A lay is three or more cards; with wilds in it the naturals may be as few
  // as two, so long as they still outnumber the wilds below.
  if (cards.length < 3) return "A play needs at least three cards.";
  if (naturals.length + wilds.length > rules.maxMeldSize) {
    return `A play cannot grow beyond ${rules.maxMeldSize} cards.`;
  }
  if (wilds.length >= naturals.length) {
    return `A play needs more natural cards than wilds (${naturals.length} natural${naturals.length === 1 ? "" : "s"}, ${wilds.length} wild${wilds.length === 1 ? "" : "s"}).`;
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
  const band = teamScore >= 1500 ? "from 1500 points" : teamScore >= 1000 ? "from 1000 points" : "under 1000 points";
  if (total < need) {
    return `Your team needs ${need} points on the table to get on the board, the minimum ${band} (that turn would reach ${total}). Try playing more cards at once.`;
  }
  return null;
}

export function validateAddToMeld(
  rules: GameRules,
  meld: Meld,
  cards: Card[],
  wildSlots?: Record<string, Rank>,
): string | null {
  if (meld.cards.length === 0) return "That play is empty.";
  if (isRunShape(meld.shape)) {
    const combined = [...meld.cards, ...cards];
    const allSlots = { ...(meld.wildSlots ?? {}), ...(wildSlots ?? {}) };
    const hasSlots = Object.keys(allSlots).length > 0;
    const wilds = combined.filter(isWild).length;
    const naturals = combined.length - wilds;
    if (combined.length > rules.maxMeldSize) {
      return `A play cannot grow beyond ${rules.maxMeldSize} cards.`;
    }
    const suit = meld.startSuit ?? meld.cards.find((c) => !isWild(c))?.suit;
    // Every wild in the finished run must have a place. A wild that names its
    // rank is checked against that rank; one that does not needs a hole.
    if (hasSlots) {
      const slotErr = checkWildSlots(combined.filter((c) => !isWild(c)), combined.filter(isWild), allSlots);
      if (slotErr) return slotErr;
    } else {
      const span = runSpan(combined);
      if (wilds > 0 && span && wilds > span.wildRanks.length) {
        return "A wild may only fill a gap in the run.";
      }
    }
    for (const card of cards) {
      if (card.rank === "3" && !isWild(card)) return "Threes never join a set or a run: a red 3 is played on its own, and a black 3 is only discarded.";
      if (isWild(card)) continue;
      if (card.suit !== suit) return "A run is all one suit.";
    }
    // Every natural is checked against the run as it stands now. A card can go
    // straight on at either end, or fill a hole a wild left inside the run
    // (K-Joker-J still wants its Q).
    const naturalRanks = [...meld.cards, ...cards].filter((c) => !isWild(c)).map((c) => runRankIndex(c.rank));
    if (new Set(naturalRanks).size !== naturalRanks.length) return "A run cannot hold one rank twice.";
    // Each natural must land on a square the run does not already cover: the
    // next one at either end, or a hole a wild left inside. The cards below the
    // run's low read from the bottom up (9 then 10 under a J–K run), the cards
    // above its high from the top down.
    const before = runSpan(meld.cards, undefined, meld.wildSlots);
    if (!before) return "A run only grows at either end.";
    const low0 = runRankIndex(before.low);
    const high0 = runRankIndex(before.high);
    const added = cards.filter((c) => !isWild(c)).map((c) => runRankIndex(c.rank));
    // From the run's low downwards first (10 then 9 under a J–K run), then
    // from its high upwards.
    const below = added.filter((r) => r < low0).sort((a, b) => b - a);
    const above = added.filter((r) => r >= low0).sort((a, b) => a - b);
    let low = low0;
    let high = high0;
    for (const at of [...below, ...above]) {
      const inside = at > low && at < high;
      if (inside) continue;
      if (at === low - 1) low = at;
      else if (at === high + 1) high = at;
      else return "A run only grows at either end.";
    }
    if (wilds >= naturals) {
      return `A play needs more natural cards than wilds (${naturals} natural${naturals === 1 ? "" : "s"}, ${wilds} wilds).`;
    }
    return null;
  }
  const rank = meld.rank;
  const combined = [...meld.cards, ...cards];
  const naturals = combined.filter((c) => !isWild(c));
  const wilds = combined.filter((c) => isWild(c));
  for (const c of naturals) {
    if (c.rank !== rank) return `This play is ${rank}s only.`;
  }
  if (combined.length > rules.maxMeldSize) {
    return `A play cannot grow beyond ${rules.maxMeldSize} cards.`;
  }
  if (wilds.length >= naturals.length) {
    return `A play needs more natural cards than wilds (${naturals.length} natural${naturals.length === 1 ? "" : "s"}, ${wilds.length} wild${wilds.length === 1 ? "" : "s"}).`;
  }
  return null;
}

/** Convenience for tests and one-off checks that want the house rules. */
export function defaultRules(): GameRules {
  return { ...DEFAULT_RULES, boardThresholds: [...DEFAULT_RULES.boardThresholds] };
}