import type { Card, CardSuit, Color, Rank, Suit } from "./types.ts";

export const RANKS: Rank[] = [
  "A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K",
];

export const SUITS: Suit[] = ["S", "H", "D", "C"];

/** Suits that are red (used to colour the red 3s). */
export const RED_SUITS: Suit[] = ["H", "D"];

export const WILD_RANKS: Rank[] = ["2", "JOKER"];

export function isWild(card: Card): boolean {
  return card.rank === "2" || card.rank === "JOKER";
}

export function isJoker(card: Card): boolean {
  return card.rank === "JOKER";
}

export function isRedThree(card: Card): boolean {
  return card.rank === "3" && (card.suit === "H" || card.suit === "D");
}

export function isBlackThree(card: Card): boolean {
  return card.rank === "3" && (card.suit === "S" || card.suit === "C");
}

export function color(card: Card): Color {
  if (card.rank === "JOKER") return "joker";
  if (card.suit === "H" || card.suit === "D") return "red";
  return "black";
}

/**
 * Point value. A house variation on classic Canasta: 4–10 are worth their
 * number (so an 8 is 8), face cards 10, aces and 2s 20, red 3s 100, black 3s 3.
 */
export function cardValue(card: Card): number {
  if (card.rank === "JOKER") return 50;
  if (card.rank === "2") return 20;
  if (card.rank === "A") return 20;
  if (card.rank === "3") return isRedThree(card) ? 100 : 3;
  if (card.rank === "K" || card.rank === "Q" || card.rank === "J") return 10;
  // 10 down to 4
  return Number(card.rank);
}

/** Base value of a meld excluding wilds (used for minimums). */
export function meldNaturalValue(cards: Card[]): number {
  return cards.reduce((sum, c) => (isWild(c) ? sum : sum + cardValue(c)), 0);
}

export function handValue(cards: Card[]): number {
  return cards.reduce((sum, c) => sum + cardValue(c), 0);
}

/** A card's legal "meld rank": wilds have none. */
export function meldRank(card: Card): Rank | null {
  return isWild(card) ? null : card.rank;
}

export function makeId(rank: Rank, suit: CardSuit, deck: 0 | 1): string {
  return `${rank}${suit}#${deck}`;
}

/**
 * Build `count` standard decks, two jokers each. The first deck keeps the
 * short historic ids ("KH", "JOKER1") so old saves still load; later copies
 * carry "#2", "#3"… to stay unique.
 */
export function buildDeck(count = 2): Card[] {
  const cards: Card[] = [];
  for (let deck = 0; deck < Math.max(1, Math.floor(count)); deck++) {
    for (const suit of SUITS) {
      for (const rank of RANKS) {
        cards.push({
          id: deck === 0 && (suit === "H" || suit === "D") ? `${rank}${suit}` : `${rank}${suit}#${deck + 1}`,
          rank,
          suit,
          deck,
        });
      }
    }
    for (const n of [0, 1]) {
      cards.push({
        id: n === 0 ? `JOKER${deck + 1}` : `JOKER${deck + 1}b`,
        rank: "JOKER",
        suit: "J",
        deck,
      });
    }
  }
  return cards;
}

/** Mulberry32 seeded PRNG — deterministic for tests. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(items: T[], random: () => number = Math.random): T[] {
  const a = items.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const tmp = a[i]!;
    a[i] = a[j]!;
    a[j] = tmp;
  }
  return a;
}

export function sortHand(cards: Card[]): Card[] {
  return cards.slice().sort(compareCards);
}

const RANK_ORDER: Record<Rank, number> = {
  A: 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7,
  "8": 8, "9": 9, "10": 10, J: 11, Q: 12, K: 13, JOKER: 14,
};
const SUIT_ORDER: Record<CardSuit, number> = { S: 0, H: 1, C: 2, D: 3, J: 4 };

export function compareCards(a: Card, b: Card): number {
  if (a.rank !== b.rank) return RANK_ORDER[a.rank] - RANK_ORDER[b.rank];
  if (a.suit !== b.suit) return SUIT_ORDER[a.suit] - SUIT_ORDER[b.suit];
  return a.deck - b.deck;
}

export function rankLabel(rank: Rank): string {
  return rank === "JOKER" ? "Joker" : rank;
}

const RANK_WORD: Record<string, string> = {
  A: "ace", K: "king", Q: "queen", J: "jack",
};

/** "ace", "aces", "queen", "queens": a rank in prose, for messages. */
export function rankPlural(rank: Rank): string {
  const word = RANK_WORD[rank] ?? rankLabel(rank).toLowerCase();
  // ("six" would want "sixes", but numbers the table never uses: ranks 4–10
  // are digits, so this only ever adds an s to a word.)
  return word.endsWith("s") ? word : `${word}s`;
}

export function cardLabel(card: Card): string {
  if (card.rank === "JOKER") return "Joker";
  const suit = { S: "♠", H: "♥", D: "♦", C: "♣" }[card.suit as Suit];
  return `${card.rank}${suit}`;
}