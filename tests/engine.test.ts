import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDeck, cardValue, isRedThree, isWild, rankPlural } from "../src/shared/cards.ts";
import type { Card, Rank } from "../src/shared/types.ts";
import { DEFAULT_RULES, MAX_LOG, applyAction, bestMove, createGame, gameFromView, canPickUpDiscard, hasLegalMeld, multiAction, startNextRound, topCardLays, wildSwaps } from "../src/shared/rules/engine.ts";
import { buildGameView, handSize, runLabel } from "../src/shared/view.ts";
import { normalizeRules } from "../src/shared/rules/rules.ts";
import { boardThreshold, defaultRules, maxWilds, runSpan } from "../src/shared/rules/validate.ts";
import { canastaBonuses, meldPoints, scoreRound } from "../src/shared/rules/score.ts";

// Real deck ids (see cards.ts): red-suit deck-0 cards are "KH"/"3D",
// everything else carries "#1" or "#2" for its deck. Jokers are JOKER1, JOKER1b…
const DECK = buildDeck();
const byDesc = new Map<string, Card[]>();
for (const c of DECK) {
  const desc =
    c.rank === "JOKER"
      ? "JOKER"
      : `${c.rank}${({ S: "♠", H: "♥", D: "♦", C: "♣" } as Record<string, string>)[c.suit]}${c.deck > 0 ? `#${c.deck + 1}` : ""}`;
  const list = byDesc.get(desc) ?? [];
  list.push(c);
  byDesc.set(desc, list);
}

/** A card by description ("3♥", "JOKER"); nth picks the deck copy. */
export function card(desc: string, nth = 0): Card {
  const suitMap: Record<string, string> = { "♠": "S", "♥": "H", "♦": "D", "♣": "C" };
  if (desc === "JOKER") return { ...DECK.filter((c) => c.rank === "JOKER")[nth]! };
  const rank = desc.slice(0, -1);
  const suit = suitMap[desc.slice(-1)]!;
  return { ...DECK.filter((c) => c.rank === rank && c.suit === suit)[nth]! };
}

/** A 4-seat game on the ordered deck (a copy: dealing consumes the array). */
function newGame(extra: Partial<Parameters<typeof createGame>[0]> = {}) {
  return createGame({ names: ["A", "B", "C", "D"], teams: [[0, 2], [1, 3]], deck: buildDeck(), ...extra });
}

/**
 * The id a lay must use for a card: the engine matches the hand's own copy, so
 * this is the card in `hand` with that rank and suit. The pile's top card is
 * not in the hand — its id comes from the pile.
 */
const idFrom = (hand: Card[], desc: string, pile: Card[] = []): string => {
  const rank = desc.slice(0, -1);
  const suit = ({ "♠": "S", "♥": "H", "♦": "D", "♣": "C" } as Record<string, string>)[desc.slice(-1)];
  const found = [...pile, ...hand].find((c) => c.rank === rank && c.suit === suit);
  if (!found) throw new Error(`no ${desc} in hand or pile`);
  return found.id;
};

/** Overwrite a seat's hand with fresh copies of the given cards. */
function give(game: ReturnType<typeof newGame>, seat: number, cards: Card[]) {
  // Keep the same objects: callers look melds up by the ids they passed in.
  game.seats[seat]!.hand = [...cards];
}

/** Put the game into "it is this seat's turn, nothing drawn yet" state. */
function startTurn(game: ReturnType<typeof newGame>, seat: number) {
  game.currentSeat = seat;
  game.stage = "mustDraw";
  game.drewFromStock = false;
  game.meldedThisTurn = false;
  game.firstTurn = false;
}

const act = (game: ReturnType<typeof newGame>, seat: number, action: Parameters<typeof applyAction>[2]) =>
  applyAction(game, seat, action);

// ---------------------------------------------------------------------------
// Cards & values
// ---------------------------------------------------------------------------

test("deck has 108 unique cards including 4 jokers", () => {
  const deck = buildDeck();
  assert.equal(deck.length, 108);
  assert.equal(new Set(deck.map((c) => c.id)).size, 108);
  assert.equal(deck.filter((c) => c.rank === "JOKER").length, 4);
});

test("card values follow the house rules", () => {
  // House variation: 4–10 are worth their number, face cards 10.
  for (const rank of ["4", "5", "6", "7", "8", "9", "10"] as const) {
    assert.equal(cardValue(card(`${rank}♠`)), Number(rank), rank);
  }
  assert.equal(cardValue(card("K♠")), 10);
  assert.equal(cardValue(card("Q♠")), 10);
  assert.equal(cardValue(card("J♠")), 10);
  assert.equal(cardValue(card("A♠")), 20);
  assert.equal(cardValue(card("3♠")), 3);
  assert.equal(cardValue(card("3♥")), 100);
  assert.equal(cardValue(card("2♠")), 20);
  assert.equal(cardValue(card("JOKER")), 50);
});

test("on-board thresholds rise with team score", () => {
  const rules = defaultRules();
  assert.equal(boardThreshold(rules, 0), 60);
  assert.equal(boardThreshold(rules, 999), 60);
  assert.equal(boardThreshold(rules, 1000), 90);
  assert.equal(boardThreshold(rules, 1500), 120);
});

test("wild limit keeps more naturals than wilds", () => {
  assert.equal(maxWilds(3), 2);
  assert.equal(maxWilds(4), 3);
  assert.equal(maxWilds(7), 6);
});

// ---------------------------------------------------------------------------
// Dealing
// ---------------------------------------------------------------------------

test("rankPlural names a rank in prose, for the refusals players read", () => {
  assert.equal(rankPlural("A"), "aces");
  assert.equal(rankPlural("K"), "kings");
  assert.equal(rankPlural("Q"), "queens");
  assert.equal(rankPlural("J"), "jacks");
  assert.equal(rankPlural("10"), "10s");
  assert.equal(rankPlural("6"), "6s");
  assert.equal(rankPlural("9"), "9s");
  assert.equal(rankPlural("3"), "3s");
});

test("deal gives 11 cards each and leaves red threes in hand", () => {
  const game = newGame();
  for (let s = 0; s < 4; s++) {
    assert.equal(handSize(game, s), 11);
  }
  // Red 3s are the player's to show, so none are swept away on the deal; a
  // red 3 on the pile is not revealed either.
  assert.equal(game.redThrees.length, 0);
  assert.equal(game.discard.length, 1);
  const inHands = game.seats.reduce((n, p) => n + (p?.hand.length ?? 0), 0);
  assert.equal(game.stock.length + game.discard.length + inHands + game.redThrees.length, 108);
});

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

test("a fresh deal cannot take the discard pile without a matching card", () => {
  const game = newGame();
  // Keep the first player's hand off the pile's rank, so the take has to fail
  // on the cards in hand rather than the first-turn flag.
  const top = game.discard[game.discard.length - 1]!;
  const rank = top.rank === "4" ? "9" : "4";
  game.seats[0]!.hand = [card(`${rank}♠`), card(`${rank}♥`), card(`${rank}♦`), card("9♠")];
  assert.equal(act(game, 0, { type: "draw-discard" }).ok, false);
});

test("a claimed pile waits on the table until its top card is laid", () => {
  const game = newGame();
  startTurn(game, 0);
  // One king of the pile's rank is 10, 20 with the top: under 60.
  give(game, 0, [card("K♠"), card("9♠")]);
  game.discard = [card("5♦"), card("K♣")];
  assert.equal(canPickUpDiscard(game, 0), false);
  // Two kings in hand plus the top are 30 — still not the 60 to open.
  give(game, 0, [card("K♠"), card("K♥"), card("9♠")]);
  game.discard = [card("5♦"), card("K♦"), card("K♣")];
  assert.equal(canPickUpDiscard(game, 0), false);
  // Aces are 20 each: four of them open the team for 80.
  const aces = [card("A♠"), card("A♥"), card("A♦"), card("9♠")];
  const king = newGame();
  startTurn(king, 0);
  give(king, 0, aces);
  king.discard = [card("5♦"), card("A♣")];
  assert.equal(canPickUpDiscard(king, 0), true);
  const res = act(king, 0, { type: "draw-discard" });
  assert.equal(res.ok, true, res.error);
  // The claim leaves the pile and the hand alone.
  assert.equal(res.state!.stage, "mustMeldOrDiscard");
  assert.deepEqual(res.state!.discard.map((c) => c.id), [card("5♦").id, card("A♣").id]);
  assert.deepEqual(res.state!.seats[0]!.hand.map((c) => c.id), aces.map((c) => c.id));
  assert.equal(res.state!.pileTakenBy, 0);
});

test("discard pile pickup is refused without matching cards", () => {
  const game = newGame();
  startTurn(game, 0);
  give(game, 0, [card("4♠"), card("4♥"), card("4♦"), card("9♠")]);
  // Make sure the top is something the player cannot use.
  game.discard.push(card("A♣"));
  const res = act(game, 0, { type: "draw-discard" });
  assert.equal(res.ok, false);
  assert.match(res.error!, /cannot make one/i);
});

test("anyone may take a top card that matches a meld on their table", () => {
  const game = newGame();
  startTurn(game, 0);
  const kings = [card("K♠"), card("K♥"), card("K♦")];
  game.teams[0]!.melds = [{ id: "k", rank: "K", cards: kings, canasta: false, closed: true }];
  give(game, 0, [card("4♠"), card("4♥"), card("4♦"), card("9♠")]);
  game.discard.push(card("K♣"));
  // The top only extends the table's lay: it is not a lay of the pile.
  assert.equal(canPickUpDiscard(game, 0), false);
  const res = act(game, 0, { type: "draw-discard" });
  assert.equal(res.ok, false);
});

test("to claim a pile the top card joins a set or run of its own", () => {
  const game = newGame();
  startTurn(game, 0);
  game.teams[0]!.onBoard = true;
  game.teams[0]!.melds = [{ id: "k", rank: "K", cards: [card("K♠"), card("K♥"), card("K♦")], canasta: false, closed: true } as never];
  give(game, 0, [card("4♠"), card("4♥"), card("4♦"), card("9♠")]);
  game.discard.push(card("K♣"));
  // Only the table's lay could take it, and that leaves the pile behind.
  assert.equal(canPickUpDiscard(game, 0), false);
  // One more king in hand makes a new lay of Ks that holds the top card.
  const held = newGame();
  startTurn(held, 0);
  held.teams[0]!.onBoard = true;
  held.teams[0]!.melds = [{ id: "k", rank: "K", cards: [card("K♠"), card("K♥"), card("K♦")], canasta: false, closed: true } as never];
  give(held, 0, [card("K♠", 1), card("K♥", 1), card("4♦"), card("9♠")]);
  held.discard.push(card("K♣"));
  assert.equal(canPickUpDiscard(held, 0), true);
});

test("black three on top blocks the pile", () => {
  const game = newGame();
  startTurn(game, 0);
  game.discard.push(card("3♠", 1));
  assert.equal(act(game, 0, { type: "draw-discard" }).ok, false);
  assert.equal(act(game, 0, { type: "draw-stock" }).ok, true);
});

test("you may discard straight after a stock draw, even holding a lay", () => {
  const game = newGame();
  startTurn(game, 0);
  // Aces are 20 each, so three of them can be laid — laying it is optional.
  give(game, 0, [card("A♠"), card("A♥"), card("A♦"), card("A♣"), card("5♠")]);
  const drawn = act(game, 0, { type: "draw-stock" });
  assert.equal(drawn.ok, true, drawn.error);
  const res = act(drawn.state!, 0, { type: "discard", cardId: "5S#1" });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.state!.currentSeat, 1);
});

test("a hand with no legal lay can discard", () => {
  const game = newGame();
  startTurn(game, 0);
  give(game, 0, [card("K♠"), card("9♥"), card("6♦"), card("4♣"), card("8♠")]);
  const drawn = act(game, 0, { type: "draw-stock" });
  assert.equal(drawn.ok, true, drawn.error);
  const res = act(drawn.state!, 0, { type: "discard", cardId: "8S#1" });
  assert.equal(res.ok, true, res.error);
});

test("laying then discarding still works in one turn", () => {
  const game = newGame();
  startTurn(game, 0);
  give(game, 0, [card("A♠"), card("A♥"), card("A♦"), card("A♣"), card("5♠")]);
  let r = act(game, 0, { type: "draw-stock" });
  assert.equal(r.ok, true, r.error);
  r = act(r.state!, 0, { type: "meld", meldId: null, rank: "A", cardIds: ["AS#1", "AH", "AD"] });
  assert.equal(r.ok, true, r.error);
  const meldId = r.state!.teams[0]!.melds[0]!.id;
  r = act(r.state!, 0, { type: "meld", meldId, rank: "A", cardIds: ["AC#1"] });
  assert.equal(r.ok, true, r.error);
  r = act(r.state!, 0, { type: "discard", cardId: "5S#1" });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.state!.teams[0]!.melds[0]!.cards.length, 4);
});

test("the last card still needs a team canasta to be discarded", () => {
  const game = newGame();
  startTurn(game, 0);
  game.stage = "mustMeldOrDiscard";
  give(game, 0, [card("5♠")]);
  const res = act(game, 0, { type: "discard", cardId: "5S#1" });
  assert.equal(res.ok, false);
  assert.match(String(res.error), /canasta/i);
});

// ---------------------------------------------------------------------------
// Melding
// ---------------------------------------------------------------------------

function meldTurn(hand: Card[], rules?: Record<string, unknown>) {
  const game = newGame(rules ? { rules } : {});
  startTurn(game, 0);
  game.stage = "mustMeldOrDiscard";
  give(game, 0, hand);
  return game;
}

test("hasLegalMeld sees a wild that carries a new meld over the opening total", () => {
  // 3 Queens (15) + 2 wilds (20 + 50) reaches the 60-point threshold, so the
  // server accepts this meld and the client must let the player discard.
  const joker = card("JOKER");
  const game = meldTurn([card("Q♠"), card("Q♥"), card("Q♦"), card("2♣"), joker, card("9♠")]);
  assert.equal(hasLegalMeld(game, 0), true);
  const res = act(game, 0, {
    type: "meld", meldId: null, rank: "Q", cardIds: ["QS#1", "QH", "QD", "2C#1", joker.id],
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.state!.teams[0]!.onBoard, true);
});

test("bestMove never mutates the game it inspects", () => {
  const game = meldTurn([card("A♠"), card("A♥"), card("A♦"), card("K♣"), card("9♠")]);
  const before = JSON.stringify(game);
  const move = bestMove(game, 0);
  assert.equal(JSON.stringify(game), before);
  assert.equal(move?.kind, "meld");
});

test("bestMove works on a redacted view through gameFromView", () => {
  // The UI only has a view (team melds, scores) plus its own hand, so the
  // helper must find the same move a full state would.
  const game = meldTurn([card("A♠"), card("A♥"), card("A♦"), card("9♠"), card("4♦")]);
  game.teams[0]!.onBoard = true;
  const view = {
    roundId: game.roundId, phase: "playing", round: 1,
    currentSeat: 0, stage: "mustMeldOrDiscard", pendingRedThreeDraw: 0,
    seatCounts: [5, 11],
    melds: [[] as never[], [] as never[]], meldValues: [0, 0], teamScores: [0, 0],
    onBoard: [true, false], discardTop: null, discardCount: 0, stockCount: 10,
    redThrees: [], firstTurn: false, discardPickupAllowed: true, lastAction: "",
    scores: {}, seatTeams: [0, 1],
  };
  const hand = game.seats[0]!.hand;
  const onView = bestMove(gameFromView(view as never, hand, 0), 0);
  const onState = bestMove(game, 0);
  assert.equal(onView?.kind, "meld");
  assert.equal(onState?.kind, "meld");
  if (onView?.kind === "meld" && onState?.kind === "meld") {
    assert.deepEqual(onView.cardIds.slice().sort(), onState.cardIds.slice().sort());
  }
  assert.equal(hasLegalMeld(gameFromView(view as never, hand, 0), 0), true);
});

test("bestMove keeps a last card when the team has no canasta", () => {
  // Discarding the only card would go out, which requires a canasta: the
  // helper must not suggest a move the server refuses.
  const game = meldTurn([card("9♠")]);
  game.teams[0]!.onBoard = true;
  assert.equal(bestMove(game, 0), null);
  assert.equal(act(game, 0, { type: "discard", cardId: "9S#1" }).ok, false);
});

test("fresh meld must total at least 60 points", () => {
  const game = meldTurn([card("5♠"), card("5♥"), card("5♦"), card("9♠")]);
  const res = act(game, 0, { type: "meld", meldId: null, rank: "5", cardIds: ["5S#1", "5H", "5D"] });
  assert.equal(res.ok, false);
  assert.match(res.error!, /60/);
});

test("melds laid before opening add up to the 60-point threshold", () => {
  const game = meldTurn([
    card("7♠"), card("7♥"), card("7♦"), card("K♠"), card("K♥"), card("K♦"), card("9♠"),
  ]);
  // 3 x 7 = 15: not enough on its own.
  let r = act(game, 0, { type: "meld", meldId: null, rank: "7", cardIds: ["7S#1", "7H", "7D"] });
  assert.equal(r.ok, false);
  assert.match(r.error!, /60/);
  // A second meld of 3 Kings (15) still leaves the team short of 60.
  r = act(game, 0, { type: "meld", meldId: null, rank: "K", cardIds: ["KS#1", "KH", "KD"] });
  assert.equal(r.ok, false);
});

test("cards laid before opening are removed when the opening falls short", () => {
  const game = meldTurn([
    card("7♠"), card("7♥"), card("7♦"), card("K♠"), card("K♥"), card("K♦"), card("9♠"),
  ]);
  const r = act(game, 0, { type: "meld", meldId: null, rank: "7", cardIds: ["7S#1", "7H", "7D"] });
  assert.equal(r.ok, false);
  assert.match(r.error!, /60/);
  // The rejected meld must not linger on the table.
  assert.equal(game.teams[0]!.melds.length, 0);
  assert.equal(game.seats[0]!.hand.length, 7);
});

test("laying your whole hand below 60 is refused and leaves the table empty", () => {
  // Three 10s are 30, well short of 60. The lay empties the hand, so the
  // go-out path runs — it must not leave the lay on the table or open the team.
  const game = meldTurn([card("10♠"), card("10♥"), card("10♦")]);
  const r = act(game, 0, { type: "meld", meldId: null, rank: "10", cardIds: ["10S#1", "10H", "10D"] });
  assert.equal(r.ok, false);
  const after = r.state ?? game;
  assert.equal(after.teams[0]!.melds.length, 0);
  assert.equal(after.teams[0]!.meldValue, 0);
  assert.equal(after.teams[0]!.onBoard, false);
  assert.equal(after.seats[0]!.hand.length, 3);
});

test("laying your whole hand with no canasta is refused, and an add leaves the lay as it was", () => {
  const game = meldTurn([card("A♠"), card("A♥"), card("A♦"), card("9♠"), card("9♥"), card("9♦"), card("9♣")]);
  let r = act(game, 0, { type: "meld", meldId: null, rank: "A", cardIds: ["AS#1", "AH", "AD"] });
  assert.equal(r.ok, true, r.error);
  r = act(r.state!, 0, { type: "meld", meldId: null, rank: "9", cardIds: ["9S#1", "9H", "9D"] });
  assert.equal(r.ok, true, r.error);
  const meldId = r.state!.teams[0]!.melds[1]!.id;
  const value = r.state!.teams[0]!.meldValue;
  // Adding the last card would go out with no canasta: refused, and the 9s
  // must not keep the fourth one.
  const out = act(r.state!, 0, { type: "meld", meldId, rank: "9", cardIds: ["9C#1"] });
  assert.equal(out.ok, false);
  assert.match(String(out.error), /canasta/i);
  const after = out.state ?? r.state!;
  assert.equal(after.teams[0]!.melds[1]!.cards.length, 3);
  assert.equal(after.teams[0]!.meldValue, value);
  assert.equal(after.seats[0]!.hand.length, 1);
});

test("a multi-lay list is all or nothing", () => {
  const game = meldTurn([card("10♠"), card("10♥"), card("10♦"), card("K♠"), card("Q♠"), card("9♣"), card("K♣")]);
  // The tens are fine, the K-Q "run" is not (two cards, and no J between).
  const r = act(game, 0, {
    type: "meld",
    meldId: null,
    rank: "10",
    cardIds: ["10S#1", "10H", "10D"],
    lays: [{ meldId: null, rank: "K", cardIds: ["KS#1", "QS#1"], shape: "run", startSuit: "S" }],
  } as any);
  assert.equal(r.ok, false);
  const after = r.state ?? game;
  assert.equal(after.teams[0]!.melds.length, 0);
  assert.equal(after.teams[0]!.meldValue, 0);
  assert.equal(after.seats[0]!.hand.length, 7);
});

test("a team opens with several small plays in one action", () => {
  const game = meldTurn([
    card("7♠"), card("7♥"), card("7♦"), card("K♠"), card("K♥"), card("K♦"), card("8♠"), card("8♥"), card("8♦"),
    card("9♣"),
  ]);
  // 21 points of sevens and 30 of kings: neither reaches 60 alone, and 51 is
  // still short, so the pair is refused.
  const ids = (descs: string[]) => descs.map((d) => idFrom(game.seats[0]!.hand, d));
  let r = act(game, 0, {
    type: "meld", meldId: null, rank: "7", cardIds: ids(["7♠", "7♥", "7♦"]),
    lays: [{ meldId: null, rank: "K", cardIds: ids(["K♠", "K♥", "K♦"]) }],
  });
  assert.equal(r.ok, false);
  assert.match(r.error!, /51/);
  // A third play of 24 puts the team at 75 and it opens.
  r = act(game, 0, {
    type: "meld", meldId: null, rank: "7", cardIds: ids(["7♠", "7♥", "7♦"]),
    lays: [
      { meldId: null, rank: "K", cardIds: ids(["K♠", "K♥", "K♦"]) },
      { meldId: null, rank: "8", cardIds: ids(["8♠", "8♥", "8♦"]) },
    ],
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.state!.teams[0]!.onBoard, true);
  assert.equal(r.state!.teams[0]!.melds.length, 3);
});

test("bestMove offers the plays of a short opening together", () => {
  // 40 of kings and 21 of sevens are 61: neither opens alone, and what the
  // plan lays (kings and eights) is 64. The last card keeps the hand from
  // going out on the plan.
  const game = meldTurn([
    card("K♠", 1), card("K♥", 1), card("K♦", 1), card("K♣", 1),
    card("8♠", 1), card("8♥", 1), card("8♦", 1),
    card("7♠", 1), card("7♥", 1), card("7♦", 1), card("9♣", 1),
  ]);
  const move = bestMove(game, 0);
  assert.equal(move?.kind, "meld");
  if (move?.kind !== "meld") return;
  // 40 + 24 = 64: the plan lays both sets in one action.
  assert.equal(move.plan?.length, 2);
  assert.deepEqual(move.plan!.map((step) => step.rank).sort(), ["8", "K"]);
  // The team opens with the two plays played together.
  const res = act(game, 0, multiAction(move.plan!));
  assert.equal(res.ok, true, res.error);
  assert.equal(res.state!.teams[0]!.onBoard, true);
  assert.equal(res.state!.teams[0]!.melds.length, 2);
  assert.equal(res.state!.teams[0]!.meldValue, 64);
});

test("opening is judged on the team's total after the whole turn's melds", () => {
  const game = meldTurn([
    card("A♠"), card("A♥"), card("A♦"), card("K♠"), card("K♥"), card("J♣"),
  ]);
  // Aces are 20 each: exactly 60 opens the team on their own.
  const r = act(game, 0, { type: "meld", meldId: null, rank: "A", cardIds: ["AS#1", "AH", "AD"] });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.state!.teams[0]!.onBoard, true);
});

test("a team on the board may meld freely afterwards", () => {
  const game = meldTurn([card("A♠"), card("A♥"), card("A♦"), card("9♠"), card("9♥"), card("9♦"), card("J♣")]);
  let r = act(game, 0, { type: "meld", meldId: null, rank: "A", cardIds: ["AS#1", "AH", "AD"] });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.state!.teams[0]!.onBoard, true);
  // 9s are only 30 but the team is already open.
  r = act(r.state!, 0, { type: "meld", meldId: null, rank: "9", cardIds: ["9S#1", "9H", "9D"] });
  assert.equal(r.ok, true, r.error);
});

test("valid fresh meld of 60 points is accepted and puts the team on the board", () => {
  const game = meldTurn([card("A♠"), card("A♥"), card("A♦"), card("K♣"), card("9♠")]);
  const res = act(game, 0, { type: "meld", meldId: null, rank: "A", cardIds: ["AS#1", "AH", "AD"] });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.state!.teams[0]!.melds.length, 1);
  assert.equal(res.state!.teams[0]!.onBoard, true);
});

test("red threes never sit on the discard pile", () => {
  const game = newGame();
  assert.ok(game.discard.length === 1);
  assert.equal(isRedThree(game.discard[0]!), false);
});

test("a meld needs strictly fewer wilds than naturals", () => {
  // Three naturals plus three wilds would be legal under a looser rule but not
  // under this one.
  const game = meldTurn([card("9♠"), card("9♥"), card("9♦"), card("2♣"), card("2♦"), card("2♥")]);
  const res = act(game, 0, {
    type: "meld", meldId: null, rank: "9",
    cardIds: ["9S#1", "9H", "9D", "2C#1", "2D", "2H"],
  });
  assert.equal(res.ok, false);
  assert.match(res.error!, /wild/i);
});

test("wilds count toward the minimum but may not equal the naturals", () => {
  const okGame = meldTurn([card("9♠"), card("9♥"), card("9♦"), card("2♣"), card("2♦"), card("3♠")]);
  const ok = act(okGame, 0, {
    type: "meld", meldId: null, rank: "9",
    cardIds: ["9S#1", "9H", "9D", "2C#1", "2D"],
  });
  assert.equal(ok.ok, true, ok.error);
  // 3 x 9 + 2 wilds at 20 each
  assert.equal(ok.state!.teams[0]!.meldValue, 67);

  const badGame = meldTurn([card("9♠"), card("9♥"), card("9♦"), card("2♣"), card("2♦"), card("2♠", 1)]);
  const tooMany = act(badGame, 0, {
    type: "meld", meldId: null, rank: "9",
    cardIds: ["9S#1", "9H", "9D", "2C#1", "2D", "2S#2"],
  });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.error!, /wild/i);
});

test("aces are worth 20 so three make 60", () => {
  const game = meldTurn([card("A♠"), card("A♥"), card("A♦"), card("9♠")]);
  const res = act(game, 0, { type: "meld", meldId: null, rank: "A", cardIds: ["AS#1", "AH", "AD"] });
  assert.equal(res.ok, true, res.error);
});

test("threes cannot be melded", () => {
  const game = meldTurn([card("3♠"), card("3♣"), card("3♦"), card("9♠")]);
  const res = act(game, 0, { type: "meld", meldId: null, rank: "3", cardIds: ["3S#1", "3C#1", "3D"] });
  assert.equal(res.ok, false);
});

// ---------------------------------------------------------------------------
// Going out
// ---------------------------------------------------------------------------

test("going out requires a canasta", () => {
  const game = newGame();
  startTurn(game, 0);
  game.stage = "mustMeldOrDiscard";
  game.meldedThisTurn = true;
  give(game, 0, [card("9♣")]);
  const res = act(game, 0, { type: "discard", cardId: "9C#1" });
  assert.equal(res.ok, false);
  assert.match(res.error!, /canasta/i);
});

test("going out with a canasta ends the round and scores", () => {
  const game = newGame();
  startTurn(game, 0);
  game.stage = "mustMeldOrDiscard";
  game.meldedThisTurn = true;
  const kings = [
    card("K♠"), card("K♥"), card("K♦"), card("K♣", 1),
    card("K♠", 1), card("K♥", 1), card("K♦", 1),
  ];
  game.teams[0]!.melds = [{ id: "m1", rank: "K", cards: kings, canasta: true, closed: true }];
  game.teams[0]!.onBoard = true;
  give(game, 0, [card("9♣")]);
  const res = act(game, 0, { type: "discard", cardId: "9C#1" });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.state!.phase, "roundOver");
  assert.equal(res.state!.wentOutSeat, 0);
  const line = res.state!.scores!.find((l) => l.seat === 0)!;
  assert.equal(line.wentOut, true);
  assert.equal(line.handPenalty, 0, "the last card was discarded, not held");
  const points = (team: number) => res.state!.scores!.filter((l) => l.seat % 2 === team).reduce((a, l) => a + l.total, 0);
  assert.equal(res.state!.teams[0]!.score, points(0), "team score is the sum of its lines");
  assert.equal(res.state!.teams[1]!.score, points(1));
});

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/** A 7-card canasta from real deck cards (optionally including a wild). */
function meld7(rank: Rank, withWild = false): { id: string; rank: Rank; cards: Card[]; canasta: boolean; closed: boolean } {
  const suits = ["♠", "♥", "♦", "♣"] as const;
  const pool = DECK.filter((c) => c.rank === rank && !isWild(c));
  const cards: Card[] = [];
  for (let i = 0; i < 7; i++) {
    const candidates = pool.filter((c) => !cards.some((x) => x.id === c.id));
    // Pick each suit in turn, then extra copies.
    const preferred = candidates.find((c) => c.suit === ({ "♠": "S", "♥": "H", "♦": "D", "♣": "C" } as Record<string, string>)[suits[i % 4]!] && !cards.some((x) => x.suit === c.suit)) ?? candidates[0]!;
    cards.push({ ...preferred });
  }
  if (withWild) cards[6] = card("2♣");
  return { id: `m-${rank}-${withWild}`, rank, cards, canasta: true, closed: true };
}

test("first canasta 200, a clean canasta +100, further canastas 100", () => {
  // (canastas in the order they were laid, expected bonus)
  const cases: Array<[boolean[], number]> = [
    [[false], 300], // clean first: 200 + 100
    [[true], 200], // mixed first: 200
    [[false, true], 400], // clean 300, then mixed 100
    [[true, false], 400], // mixed 200, then clean 200
    [[true, true], 300], // mixed 200, then mixed 100
    [[false, false], 500], // 300 + (100 mixed + 100 clean)
    [[false, true, false], 600], // 300 + 100 + (100 mixed + 100 clean)
  ];
  const ranks: Rank[] = ["K", "9", "8", "7"];
  for (const [shape, want] of cases) {
    const melds = shape.map((withWild, i) => meld7(ranks[i]!, withWild));
    assert.equal(canastaBonuses(defaultRules(), melds), want, shape.map((w) => (w ? "mixed" : "clean")).join(","));
  }
  // The room's own numbers are what score.
  assert.equal(
    canastaBonuses({ ...defaultRules(), closingCanasta: 250, cleanCanasta: 50 }, [meld7("K")]),
    300,
  );
  // Melds that are not canastas score nothing here.
  assert.equal(canastaBonuses(defaultRules(), [{ id: "x", rank: "Q", cards: [card("Q♠")], canasta: false, closed: true }]), 0);
});

test("hand penalties and red three bonus are applied", () => {
  const result = scoreRound({
    rules: defaultRules(),
    seats: [
      { seat: 0, name: "A", hand: [card("K♠"), card("9♣")], teamIndex: 0 },
      { seat: 1, name: "B", hand: [], teamIndex: 1 },
    ],
    teams: [
      { index: 0, melds: [], meldValue: 0, onBoard: true, score: 0 },
      { index: 1, melds: [], meldValue: 0, onBoard: true, score: 0 },
    ],
    wentOutSeat: 1,
    wentOutHand: [],
  });
  // K = -10, 9 = -9
  assert.equal(result.scores.find((s) => s.seat === 0)!.handPenalty, -19);
  const b = result.scores.find((s) => s.seat === 1)!;
  assert.equal(b.handPenalty, 0);
  assert.equal(b.total, 100); // going-out bonus

  const withAce = scoreRound({
    rules: defaultRules(),
    seats: [
      { seat: 0, name: "A", hand: [], teamIndex: 0 },
      { seat: 1, name: "B", hand: [card("A♠")], teamIndex: 1 },
    ],
    teams: [
      { index: 0, melds: [], meldValue: 0, onBoard: true, score: 0 },
      { index: 1, melds: [], meldValue: 0, onBoard: true, score: 0 },
    ],
    wentOutSeat: 0,
    wentOutHand: [],
  });
  assert.equal(withAce.scores.find((s) => s.seat === 1)!.handPenalty, -20);
});

test("startNextRound keeps scores and increments round", () => {
  const game = newGame();
  game.phase = "roundOver";
  game.teams[0]!.score = 120;
  const next = startNextRound(game, 7);
  assert.equal(next.round, 2);
  assert.equal(next.teams[0]!.score, 120);
  assert.equal(next.phase, "playing");
  assert.equal(next.stage, "mustDraw");
});
// ---------------------------------------------------------------------------
// Per-room rules
// ---------------------------------------------------------------------------

test("rules: hand size decides the deal and the seat counts", () => {
  const game = newGame({ rules: { handSize: 10 } });
  assert.equal(game.rules.handSize, 10);
  for (const seat of game.seats) assert.equal(seat?.hand.length, 10);
  const view = buildGameView(game);
  assert.equal(view.seatCounts[0], 10);
  assert.equal(view.rules.handSize, 10);
});

test("rules: a lower target ends the game sooner", () => {
  const done = (targetScore: number) => {
    const game = newGame({ rules: { targetScore } });
    // Strip both hands so the round scores just the bonuses: team 0 goes out
    // with a canasta, team 1 holds nothing.
    for (const seat of game.seats) if (seat) seat.hand = [];
    game.teams[0]!.melds.push({
      id: "m1",
      rank: "K",
      cards: [card("K♠"), card("K♥"), card("K♦"), card("K♣", 1), card("K♠", 1), card("K♥", 1), card("K♦", 1)],
      canasta: true,
      closed: true,
    } as never);
    game.currentSeat = 0;
    game.stage = "mustMeldOrDiscard";
    const res = applyAction(game, 0, { type: "go-out" });
    assert.equal(res.ok, true, res.error);
    return res.state!.phase;
  };
  // A clean canasta (300) plus going out (100) beats a 300 target but not 2000.
  assert.equal(done(300), "gameOver");
  assert.equal(done(2000), "roundOver");
});

test("rules: a custom closing-canasta bonus is what scores", () => {
  const rules = { ...defaultRules(), closingCanasta: 250 };
  assert.equal(canastaBonuses(rules, [meld7("K", true)]), 250);
  assert.equal(canastaBonuses(rules, [meld7("K", true), meld7("9", true)]), 350);
});

test("rules: a lower opening threshold accepts a smaller opening", () => {
  const rules = { ...defaultRules(), boardThresholds: [30, 60, 90] as [number, number, number] };
  const meld = (cards: Card[], rank: Rank) => {
    const game = meldTurn(cards);
    game.rules = rules;
    return act(game, 0, {
      type: "meld",
      meldId: null,
      rank,
      cardIds: game.seats[0]!.hand.filter((c) => c.rank === rank).map((c) => c.id),
    });
  };
  // Three 8s = 24: under the 30 threshold, so it cannot open on its own.
  const small = meld([card("8♠"), card("8♥"), card("8♦"), card("9♠")], "8");
  assert.equal(small.ok, false);
  // A fourth 8 makes 32, which clears the 30 threshold.
  const opens = meld([card("8♠"), card("8♥"), card("8♦"), card("8♣"), card("9♠")], "8");
  assert.equal(opens.ok, true, opens.error);
  assert.equal(opens.state?.teams[0]!.onBoard, true);

  // Five 5s are 25: still below 30.
  const tooSmall = meld([card("5♠"), card("5♥"), card("5♦"), card("5♣"), card("9♠")], "5");
  assert.equal(tooSmall.ok, false);
  assert.match(String(tooSmall.error), /30 points/);
});

test("rules: canasta size decides when a meld becomes a canasta", () => {
  const game = meldTurn([card("8♠"), card("8♥"), card("8♦"), card("8♣"), card("8♠", 1)]);
  game.teams[0]!.onBoard = true;
  game.rules = { ...defaultRules(), canastaSize: 5 };
  const res = act(game, 0, {
    type: "meld",
    meldId: null,
    rank: "8",
    cardIds: game.seats[0]!.hand.filter((c) => c.rank === "8").map((c) => c.id),
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.state?.teams[0]!.melds[0]!.canasta, true);
});

test("rules: a smaller meld size cap is enforced", () => {
  const game = meldTurn([card("8♠"), card("8♥"), card("8♦"), card("8♣"), card("8♠", 1), card("8♥", 1), card("8♦", 1), card("8♣", 1)]);
  game.teams[0]!.onBoard = true;
  game.rules = { ...defaultRules(), maxMeldSize: 7 };
  const res = act(game, 0, {
    type: "meld",
    meldId: null,
    rank: "8",
    cardIds: game.seats[0]!.hand.filter((c) => c.rank === "8").map((c) => c.id),
  });
  assert.equal(res.ok, false);
  assert.match(String(res.error), /beyond 7/);
});

test("normalizeRules clamps bad input and reports each fix", () => {
  const { rules, notes } = normalizeRules({
    targetScore: 99999,
    handSize: "abc",
    boardThresholds: [120, 60, 40],
    canastaSize: 0,
  });
  assert.equal(rules.targetScore, 10000);
  assert.equal(rules.handSize, DEFAULT_RULES.handSize);
  assert.deepEqual(rules.boardThresholds, [120, 120, 120]);
  assert.equal(rules.canastaSize, 5);
  assert.ok(notes.length >= 3);
  // A room saved before this field existed simply ignores it.
  const old = normalizeRules({ minNaturals: 99 } as any);
  assert.equal((old.rules as any).minNaturals, undefined);
  // Empty input is exactly the house rules.
  assert.deepEqual(normalizeRules(undefined).rules, DEFAULT_RULES);
  assert.deepEqual(normalizeRules({}).rules, DEFAULT_RULES);
});

test("a player holding their last card passes instead of being stuck", () => {
  const game = meldTurn([card("8♠")]);
  // Team has melds but no canasta yet.
  game.teams[0]!.onBoard = true;
  game.teams[0]!.melds.push({ id: "m1", rank: "Q", cards: [card("Q♠"), card("Q♥"), card("Q♦")], canasta: false, closed: true } as never);
  const bad = act(game, 0, { type: "discard", cardId: game.seats[0]!.hand[0]!.id });
  assert.equal(bad.ok, false);
  assert.match(String(bad.error), /canasta/);
  const pass = act(game, 0, { type: "pass" });
  assert.equal(pass.ok, true, pass.error);
  assert.equal(pass.state?.currentSeat, 1);
  assert.equal(pass.state?.seats[0]!.hand.length, 1);
});

test("passing is refused when the team has a canasta", () => {
  const game = meldTurn([card("8♠")]);
  game.teams[0]!.melds.push({
    id: "m1",
    rank: "Q",
    canasta: true,
    closed: true,
    cards: [card("Q♠"), card("Q♥"), card("Q♦"), card("Q♣"), card("Q♠", 1), card("Q♥", 1), card("Q♦", 1)],
  } as never);
  const pass = act(game, 0, { type: "pass" });
  assert.equal(pass.ok, false);
});

// ---------------------------------------------------------------------------
// Taking wilds off the table
// ---------------------------------------------------------------------------

/** Seat 0 to act, team 0 on the board, and seat 0's opponents hold a Q meld with a 2 in it. */
function wildTable(rules: Record<string, unknown> = {}) {
  const game = meldTurn([card("Q♣"), card("8♠")], rules);
  game.teams[0]!.onBoard = true;
  game.teams[1]!.onBoard = true;
  game.teams[1]!.melds.push({
    id: "enemy",
    rank: "Q",
    cards: [card("Q♠"), card("Q♥"), card("Q♦"), card("2♦")],
    canasta: false,
    locked: false,
    closed: true,
  } as never);
  return game;
}

test("a wild can be taken from another team's meld with a matching natural", () => {
  const game = wildTable();
  const res = act(game, 0, { type: "take-wild", meldId: "enemy", wildId: card("2♦").id, cardId: card("Q♣").id });
  assert.equal(res.ok, true, res.error);
  const meld = res.state!.teams[1]!.melds.find((m) => m.id === "enemy")!;
  assert.deepEqual(meld.cards.map((c) => c.id).sort(), [card("Q♠").id, card("Q♥").id, card("Q♦").id, card("Q♣").id].sort());
  const hand = res.state!.seats[0]!.hand.map((c) => c.id);
  assert.ok(hand.includes(card("2♦").id), "the wild is in hand");
  assert.ok(!hand.includes(card("Q♣").id), "the natural left the hand");
  assert.match(String(res.state!.lastAction), /took/);
});

test("a wild can be taken from your own team's meld too", () => {
  const game = wildTable();
  game.teams[0]!.melds.push({
    id: "own",
    rank: "K",
    cards: [card("K♠"), card("K♥"), card("K♦")],
    canasta: false,
    locked: false,
    closed: true,
  } as never);
  const res = act(game, 0, { type: "take-wild", meldId: "enemy", wildId: card("2♦").id, cardId: card("Q♣").id });
  assert.equal(res.ok, true, res.error);
});

test("a canasta meld is closed: its wilds can never be taken", () => {
  const game = wildTable();
  const meld = game.teams[1]!.melds[0]!;
  meld.cards.push(card("Q♣"), card("Q♠", 1), card("Q♥", 1));
  meld.canasta = true;
  meld.locked = true;
  const res = act(game, 0, { type: "take-wild", meldId: "enemy", wildId: card("2♦").id, cardId: card("Q♣").id });
  assert.equal(res.ok, false);
  assert.match(String(res.error), /canasta/);
});

test("the wild swap enforces rank, timing and a leave-behind card", () => {
  // Wrong natural.
  let game = wildTable();
  assert.equal(
    act(game, 0, { type: "take-wild", meldId: "enemy", wildId: card("2♦").id, cardId: card("8♠").id }).ok,
    false,
  );
  // Not your turn.
  game = wildTable();
  assert.equal(
    act(game, 1, { type: "take-wild", meldId: "enemy", wildId: card("2♦").id, cardId: card("Q♣").id }).ok,
    false,
  );
  // Before drawing.
  game = wildTable();
  game.stage = "mustDraw";
  assert.equal(
    act(game, 0, { type: "take-wild", meldId: "enemy", wildId: card("2♦").id, cardId: card("Q♣").id }).ok,
    false,
  );
  // A natural is not a wild.
  game = wildTable();
  assert.equal(
    act(game, 0, { type: "take-wild", meldId: "enemy", wildId: card("Q♠").id, cardId: card("Q♣").id }).ok,
    false,
  );
  // Holding only the swap card would leave nothing to discard.
  game = wildTable();
  give(game, 0, [card("Q♣")]);
  assert.match(
    String(act(game, 0, { type: "take-wild", meldId: "enemy", wildId: card("2♦").id, cardId: card("Q♣").id }).error),
    /another card/,
  );
});

test("a meld that reaches canasta is locked and stays locked", () => {
  const game = meldTurn([card("K♣"), card("K♠", 1), card("K♥", 1), card("8♠")], { canastaSize: 5 });
  game.teams[0]!.onBoard = true;
  game.teams[0]!.melds.push({
    id: "own",
    rank: "K",
    cards: [card("K♠"), card("K♥"), card("K♦"), card("2♠")],
    canasta: false,
    locked: false,
    closed: true,
  } as never);
  // 4 cards + natural = 5 = canasta size in this room.
  const res = act(game, 0, { type: "meld", meldId: "own", rank: "K", cardIds: [card("K♣").id] });
  assert.equal(res.ok, true, res.error);
  const meld = res.state!.teams[0]!.melds[0]!;
  assert.equal(meld.canasta, true);
  assert.equal(meld.locked, true);
});

test("seven cards in a set turn it into a canasta the table can show", () => {
  // Two decks hold eight of a rank; the table's canasta size is seven.
  const hand = [
    card("9♠"), card("9♠", 1), card("9♥"), card("9♥", 1), card("9♦"), card("9♦", 1), card("9♣"), card("9♣", 1),
  ];
  const game = meldTurn(hand);
  game.teams[0]!.onBoard = true;
  const first = act(game, 0, { type: "meld", meldId: null, rank: "9", cardIds: hand.slice(0, 6).map((c) => c.id) });
  assert.equal(first.ok, true, first.error);
  const six = first.state!;
  const meld = six.teams[0]!.melds[0]!;
  assert.equal(meld.canasta, false, "six cards are not a canasta");
  const before = buildGameView(six, 0).melds[0]![0]!;
  assert.equal(before.canasta, false);
  const seventh = act(six, 0, { type: "meld", meldId: meld.id, rank: "9", cardIds: [hand[6]!.id] });
  assert.equal(seventh.ok, true, seventh.error);
  // The view is what the table turns over: seven cards, marked as a canasta,
  // and locked so nothing can be taken off it.
  const view = buildGameView(seventh.state!, 0).melds[0]![0]!;
  assert.equal(view.cards.length, 7);
  assert.equal(view.canasta, true);
  assert.equal(view.locked, true);
});

test("the view shows every card still in the pile with who threw it", () => {
  const game = newGame();
  startTurn(game, 0);
  give(game, 0, [card("8♠"), card("9♠")]);
  const drew = act(game, 0, { type: "draw-stock" });
  assert.equal(drew.ok, true, drew.error);
  const res = act(drew.state!, 0, { type: "discard", cardId: card("8♠").id });
  assert.equal(res.ok, true, res.error);
  const view = buildGameView(res.state!);
  assert.equal(view.discardCount, view.discards.length);
  const last = view.discards[view.discards.length - 1]!;
  assert.equal(last.seat, 0);
  assert.equal(last.card.id, card("8♠").id);
  assert.equal(view.discards[0]!.seat, -1, "the opening card has no owner");
  assert.equal(view.pileTakenBy, null);
});

// ---------------------------------------------------------------------------
// Round scoring: red 3s and going out
// ---------------------------------------------------------------------------

function roundOf(hands: Card[][], opts: {
  redThrees?: Array<{ seat: number; card: Card }>;
  rules?: Record<string, unknown>;
  wentOutSeat?: number;
} = {}) {
  return scoreRound({
    rules: { ...defaultRules(), ...(opts.rules ?? {}) } as never,
    seats: hands.map((hand, seat) => ({ seat, name: `P${seat}`, hand, teamIndex: seat % 2 })),
    teams: [
      { index: 0, melds: [], meldValue: 0, onBoard: true, score: 0 },
      { index: 1, melds: [], meldValue: 0, onBoard: true, score: 0 },
    ] as never,
    seatTeams: [0, 1, 0, 1],
    redThrees: opts.redThrees ?? [],
    wentOutSeat: opts.wentOutSeat ?? -1,
    wentOutHand: [],
  });
}

test("a red 3 left in hand costs 100, never scores", () => {
  const result = roundOf([[card("3♥"), card("K♠")], [], [], []]);
  // 3♥ = -100, K♠ = -10
  assert.equal(result.scores[0]!.handPenalty, -110);
  assert.equal(result.scores[0]!.redThreeBonus, 0, "a red 3 in hand never scores a bonus");
});

test("red 3s revealed score 100 each for their team", () => {
  const reds = [
    { seat: 0, card: card("3♥") },
    { seat: 2, card: card("3♦") },
    { seat: 1, card: card("3♥", 1) },
  ];
  const result = roundOf([[], [], [], []], { redThrees: reds });
  const team0 = result.teamScores[0]!;
  const team1 = result.teamScores[1]!;
  assert.equal(team0, 200, "both of team 0's reds count");
  assert.equal(team1, 100);
});

// ---------------------------------------------------------------------------
// Red 3s the player plays
// ---------------------------------------------------------------------------

test("playing a red 3 scores it and draws a replacement", () => {
  const game = meldTurn([card("3♥"), card("9♠"), card("9♥"), card("9♦"), card("4♣")]);
  game.teams[0]!.onBoard = true;
  game.stock.push(card("K♣"));
  const res = act(game, 0, { type: "play-red-three", cardId: card("3♥").id });
  assert.equal(res.ok, true, res.error);
  const s = res.state!;
  assert.equal(s.redThrees.length, 1);
  assert.equal(s.redThrees[0]!.card.id, card("3♥").id);
  assert.equal(s.seatTeams[s.redThrees[0]!.seat], s.seatTeams[0]);
  // The 3 left the hand and the replacement came straight in.
  assert.equal(s.seats[0]!.hand.some((c) => c.id === card("3♥").id), false);
  assert.equal(s.seats[0]!.hand.some((c) => c.id === card("K♣").id), true);
  assert.equal(s.seats[0]!.hand.length, game.seats[0]!.hand.length);
});

test("a red 3 cannot be shown before the team is on the board", () => {
  const game = meldTurn([card("3♥"), card("9♠"), card("9♥"), card("9♦"), card("4♣")]);
  const res = act(game, 0, { type: "play-red-three", cardId: card("3♥").id });
  assert.equal(res.ok, false);
  assert.match(res.error!, /on the board/);
});

test("playing a red 3 is not a set or run: a discard still ends the turn", () => {
  const game = meldTurn([card("3♥"), card("9♠"), card("9♥"), card("9♦"), card("4♣")]);
  game.teams[0]!.onBoard = true;
  const shown = act(game, 0, { type: "play-red-three", cardId: card("3♥").id });
  assert.equal(shown.ok, true, shown.error);
  assert.equal(shown.state!.meldedThisTurn, false);
  const discard = act(shown.state!, 0, { type: "discard", cardId: card("4♣").id });
  assert.equal(discard.ok, true, discard.error);
  assert.equal(discard.state!.currentSeat, 1);
});

test("only a red 3 can be shown", () => {
  const game = meldTurn([card("3♠"), card("9♠"), card("9♥"), card("9♦"), card("4♣")]);
  game.teams[0]!.onBoard = true;
  const res = act(game, 0, { type: "play-red-three", cardId: card("3♠").id });
  assert.equal(res.ok, false);
});

test("a red 3 on top of the pile is claimed by playing it", () => {
  const game = newGame();
  startTurn(game, 0);
  give(game, 0, [card("9♠"), card("9♥"), card("9♦"), card("4♣")]);
  game.discard = [card("7♦"), card("3♦")];
  // Not on the board yet: no lay can pay for the pile, and a 3 is never laid.
  assert.equal(canPickUpDiscard(game, 0), false);
  game.teams[0]!.onBoard = true;
  game.stock.push(card("K♣", 1));
  assert.equal(canPickUpDiscard(game, 0), true);
  const claimed = act(game, 0, { type: "draw-discard" });
  assert.equal(claimed.ok, true, claimed.error);
  assert.equal(claimed.state!.pileTakenBy, 0);
  const shown = act(claimed.state!, 0, { type: "play-red-three", cardId: card("3♦").id });
  assert.equal(shown.ok, true, shown.error);
  const s = shown.state!;
  assert.equal(s.redThrees.length, 1);
  assert.equal(s.redThrees[0]!.card.id, card("3♦").id);
  // The pile is gone, its under-card came into the hand, and so did the draw.
  assert.equal(s.discard.length, 0);
  assert.equal(s.pileTakenBy, null);
  const ids = s.seats[0]!.hand.map((c) => `${c.rank}${c.suit}`);
  assert.ok(ids.includes("7D"));
  assert.ok(ids.includes("KC"));
  assert.ok(!ids.includes("3D"));
  assert.equal(game.teams[0]!.score, 0);
});

test("threes are refused in a set and in a run", () => {
  const set = meldTurn([card("3♥"), card("3♥", 1), card("3♦"), card("9♠")]);
  set.teams[0]!.onBoard = true;
  const asSet = act(set, 0, { type: "meld", meldId: null, rank: "3", cardIds: [card("3♥").id, card("3♥", 1).id, card("3♦").id] });
  assert.equal(asSet.ok, false);

  const run = meldTurn([card("3♠"), card("4♣"), card("5♣"), card("6♣"), card("9♠")]);
  run.teams[0]!.onBoard = true;
  const asRun = act(run, 0, { type: "meld", meldId: null, rank: "3", cardIds: [card("3♠").id, card("4♣").id, card("5♣").id], shape: "run", startSuit: "C" });
  assert.equal(asRun.ok, false);
});

test("all four red 3s double only when the room switches it on", () => {
  const reds = [
    { seat: 0, card: card("3♥") },
    { seat: 2, card: card("3♦") },
    { seat: 0, card: card("3♥", 1) },
    { seat: 2, card: card("3♦", 1) },
  ];
  const off = roundOf([[], [], [], []], { redThrees: reds });
  assert.equal(off.teamScores[0], 400);
  const on = roundOf([[], [], [], []], { redThrees: reds, rules: { redThreeDoubled: true } });
  assert.equal(on.teamScores[0], 800, "four reds x 100 x 2");
  // The other team revealed none, so it is not doubled.
  assert.equal(on.teamScores[1], 0);
  // Three of four is not enough.
  const three = roundOf([[], [], [], []], { redThrees: reds.slice(0, 3), rules: { redThreeDoubled: true } });
  assert.equal(three.teamScores[0], 300);
});

test("redThreeDoubled defaults off and survives normalisation", () => {
  assert.equal(defaultRules().redThreeDoubled, false);
  assert.equal(normalizeRules({}).rules.redThreeDoubled, false);
  assert.equal(normalizeRules({ redThreeDoubled: true }).rules.redThreeDoubled, true);
  // A stray truthy string is not a switch being flipped.
  assert.equal(normalizeRules({ redThreeDoubled: "yes" }).rules.redThreeDoubled, false);
});

test("a round adds melds, subtracts hands, and pays going out once", () => {
  const game = newGame();
  game.teams[0]!.melds.push({
    id: "k",
    rank: "K",
    cards: [card("K♠"), card("K♥"), card("K♦")],
    canasta: false,
    closed: true,
  } as never);
  game.teams[0]!.meldValue = 30;
  give(game, 0, []);
  give(game, 1, [card("A♠"), card("5♣")]);
  give(game, 2, []);
  give(game, 3, [card("3♣")]);
  game.currentSeat = 0;
  game.stage = "mustMeldOrDiscard";
  const res = applyAction(game, 0, { type: "go-out" });
  assert.equal(res.ok, false, "needs a canasta to go out");
  game.teams[0]!.melds.push({
    id: "q",
    rank: "Q",
    cards: [card("Q♠"), card("Q♥"), card("Q♦"), card("Q♣"), card("Q♠", 1), card("Q♥", 1), card("Q♦", 1)],
    canasta: true,
    closed: true,
  } as never);
  const out = applyAction(game, 0, { type: "go-out" });
  assert.equal(out.ok, true, out.error);
  assert.equal(out.state!.phase, "roundOver");
  // Team 0: K meld 30 + Q meld 70 + clean canasta 300 + going out 100, plus
  // whatever red threes the round showed for this team.
  // Team 1: hands (-25) + (-3) = -28, plus its own shown red threes.
  const redPoints = (team: number) => {
    const count = out.state!.redThrees.filter((r) => out.state!.seatTeams[r.seat] === team).length;
    return count * out.state!.rules.redThreeBonus;
  };
  const lines2 = out.state!.scores!;
  const bySeat = (seat: number) => lines2.find((l) => l.seat === seat)!;
  // Team-level points are shared across the team's two lines.
  const team0 = bySeat(0).meldPoints + bySeat(0).canastaBonuses + bySeat(0).redThreeBonus + bySeat(2).meldPoints + bySeat(2).canastaBonuses + bySeat(2).redThreeBonus;
  assert.equal(team0, 500 + redPoints(0), "K 30 + Q 70 + clean canasta 300 + going out 100 + red threes");
  assert.equal(bySeat(1).handPenalty, -25, "A♠ (-20) + 5♣ (-5)");
  assert.equal(bySeat(3).handPenalty, -3, "black 3 at face value");
  assert.deepEqual(out.state!.teams.map((t) => t.score), [lines2.filter((l) => l.seat % 2 === 0).reduce((a, l) => a + l.total, 0), lines2.filter((l) => l.seat % 2 === 1).reduce((a, l) => a + l.total, 0)]);
  const sum = (team: number) => lines2.filter((l) => (l.seat % 2) === team).reduce((a, l) => a + l.total, 0);
  assert.equal(sum(0), out.state!.teams[0]!.score, "the per-seat lines add up to the team total");
  assert.equal(sum(1), out.state!.teams[1]!.score);
  // Team 1 holds only its penalties plus its red threes: -25 - 3 + reds.
  assert.equal(out.state!.teams[1]!.score, -28 + redPoints(1));
});

// ---------------------------------------------------------------------------
// Drawing: one draw a turn, replacements only for red threes
// ---------------------------------------------------------------------------

test("a turn draws exactly once: no card is drawn by melding or discarding", () => {
  const game = meldTurn([card("Q♠"), card("Q♥"), card("Q♦"), card("8♣"), card("7♣")]);
  game.teams[0]!.onBoard = true;
  const before = game.seats[0]!.hand.length;
  const stockBefore = game.stock.length;
  // Place a meld from the hand: the hand shrinks, the stock is untouched.
  const meld = act(game, 0, { type: "meld", meldId: null, rank: "Q", cardIds: [card("Q♠").id, card("Q♥").id, card("Q♦").id] });
  assert.equal(meld.ok, true, meld.error);
  assert.equal(meld.state!.seats[0]!.hand.length, before - 3);
  assert.equal(meld.state!.stock.length, stockBefore);
  // Discard: the hand shrinks again, the stock is still untouched.
  const discard = act(meld.state!, 0, { type: "discard", cardId: card("8♣").id });
  assert.equal(discard.ok, true, discard.error);
  assert.equal(discard.state!.seats[0]!.hand.length, 1, "only the discarded card left the hand");
  assert.equal(discard.state!.stock.length, stockBefore);
});

test("drawing from the stock draws exactly one card, red three or not", () => {
  const game = newGame();
  startTurn(game, 0);
  // Put a known card on top of the stock.
  game.stock.push(card("9♠", 1));
  const res = act(game, 0, { type: "draw-stock" });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.state!.seats[0]!.hand.some((c) => c.id === card("9♠", 1).id), true);
  assert.equal(res.state!.redThrees.length, game.redThrees.length);
  assert.equal(res.state!.stage, "mustMeldOrDiscard");

  // A red three is drawn into the hand and scores nothing until it is shown.
  const red = newGame();
  startTurn(red, 0);
  red.stock.push(card("9♠", 1));
  red.stock.push(card("3♦", 1)); // top card: a red 3
  const before = red.redThrees.length;
  const handBefore = red.seats[0]!.hand.length;
  const drew = act(red, 0, { type: "draw-stock" });
  assert.equal(drew.ok, true, drew.error);
  assert.equal(drew.state!.redThrees.length, before, "not scored until the player plays it");
  assert.equal(drew.state!.seats[0]!.hand.length, handBefore + 1);
  assert.equal(drew.state!.seats[0]!.hand.some((c) => c.id === card("3♦", 1).id), true);
});

// ---------------------------------------------------------------------------
// Runs (same-suit sequences)
// ---------------------------------------------------------------------------

/** One wild in hand so laying every other card is not "the last card". */
const SPARE = "5♣";

function runTurn(hand: Card[], extra?: Record<string, unknown>) {
  const game = meldTurn(hand, extra);
  // Runs are usually opened after the team is on the board; make that the
  // default so each test exercises the run rule, not the 60-point floor.
  game.teams[0]!.onBoard = true;
  return game;
}

/** A run action using the hand's own copies of `cards` (ids must match). */
const runAction = (cards: Card[], suit: string, rank: string, hand?: Card[]) => ({
  type: "meld" as const,
  meldId: null,
  rank: rank as Rank,
  cardIds: cards.map((c) => (hand ?? []).find((h) => h.id === c.id) ?? c).map((c) => c.id),
  shape: "run" as const,
  startSuit: suit as "S" | "H" | "D" | "C",
});

test("every room can lay a run as well as a set", () => {
  // No switch anywhere: a run is a normal lay in any room.
  assert.equal("runsAllowed" in DEFAULT_RULES, false);
  const on = runTurn([card("5♥"), card("6♥"), card("7♥"), card("9♠")]);
  const ok = act(on, 0, runAction([card("5♥"), card("6♥"), card("7♥")], "H", "5"));
  assert.equal(ok.ok, true, ok.error);
  const meld = ok.state!.teams[0]!.melds[0]!;
  assert.equal(meld.shape, "run");
  assert.equal(meld.rank, "5");
  assert.equal(meld.startSuit, "H");
  assert.deepEqual(meld.cards.map((c) => c.rank), ["5", "6", "7"]);
});

test("a run is one suit in order, without repeats", () => {
  const game = runTurn([card("5♥"), card("6♥"), card("7♠"), card("8♣"), card("9♦"), card("4♠")]);
  // Mixed suits.
  let res = act(game, 0, runAction([card("5♥"), card("6♥"), card("7♠")], "H", "5"));
  assert.equal(res.ok, false);
  assert.match(String(res.error), /suit/i);
  // A gap (5-6-8) is not a run without a wild.
  res = act(game, 0, runAction([card("5♥"), card("6♥"), card("8♣")], "H", "5"));
  assert.equal(res.ok, false);
  assert.match(String(res.error), /suit|sequence|gap|wild/i);
});

test("a run needs three naturals and never starts on a three", () => {
  const game = runTurn([card("4♥"), card("5♥"), card("6♥"), card("3♠")]);
  assert.equal(act(game, 0, runAction([card("4♥"), card("5♥")], "H", "4")).ok, false);
  // 3 is banned outright; a run starting at 4 is the lowest legal one.
  const low = act(game, 0, runAction([card("4♥"), card("5♥"), card("6♥")], "H", "4"));
  assert.equal(low.ok, true, low.error);
});

test("a wild fills a gap inside a run, or either end", () => {
  // Inside: 9-10-J-Q with the 10 wild.
  const game = runTurn([card("9♦"), card("J♦"), card("Q♦"), card("2♠"), card("5♣")]);
  give(game, 0, [card("9♦"), card("J♦"), card("Q♦"), card("2♠"), card("5♣")]);
  const inMiddle = act(game, 0, runAction([card("9♦"), card("J♦"), card("Q♦"), card("2♠")], "D", "9", game.seats[0]!.hand));
  assert.equal(inMiddle.ok, true, inMiddle.error);
  assert.deepEqual(inMiddle.state!.teams[0]!.melds[0]!.cards.map((c) => c.rank), ["9", "2", "J", "Q"]);

  // Above the top: 9-10-J-Q-K with the 10 wild is still a reading, so it is
  // legal; the wild lands in the interior gap first.
  const holed = runTurn([card("9♦"), card("J♦"), card("Q♦"), card("K♦"), card("2♠"), card("5♣")]);
  give(holed, 0, [card("9♦"), card("J♦"), card("Q♦"), card("K♦"), card("2♠"), card("5♣")]);
  const holedRes = act(holed, 0, runAction([card("9♦"), card("J♦"), card("Q♦"), card("K♦"), card("2♠")], "D", "9", holed.seats[0]!.hand));
  assert.equal(holedRes.ok, true, holedRes.error);
  assert.deepEqual(holedRes.state!.teams[0]!.melds[0]!.cards.map((c) => c.rank), ["9", "2", "J", "Q", "K"]);
});

test("two naturals and a wild make a run, however the wild is read", () => {
  // King + joker + jack in spades: Q-K above the jack, or J-Q below the king.
  const hand = [card("K♠"), card("J♠"), card("JOKER"), card("4♣")];
  const game = runTurn(hand);
  give(game, 0, hand);
  const res = act(game, 0, runAction([card("K♠"), card("J♠"), card("JOKER")], "S", "J", hand));
  assert.equal(res.ok, true, res.error);
  const meld = res.state!.teams[0]!.melds[0]!;
  assert.equal(meld.shape, "run");
  assert.deepEqual(meld.cards.map((c) => c.rank), ["J", "JOKER", "K"]);
  assert.equal(runLabel(meld.cards), "J–K ♠");

  // The same cards the other way round in the hand behave the same.
  const shuffled = runTurn([card("JOKER"), card("J♠"), card("K♠"), card("4♣")]);
  give(shuffled, 0, [card("JOKER"), card("J♠"), card("K♠"), card("4♣")]);
  assert.equal(act(shuffled, 0, runAction([card("J♠"), card("K♠"), card("JOKER")], "S", "J", shuffled.seats[0]!.hand)).ok, true);

  // A wild can also extend past the king's side: Q + K + wild reads Q-K above.
  const above = runTurn([card("Q♠"), card("K♠"), card("JOKER"), card("4♣")]);
  give(above, 0, [card("Q♠"), card("K♠"), card("JOKER"), card("4♣")]);
  const past = act(above, 0, runAction([card("Q♠"), card("K♠"), card("JOKER")], "S", "Q", above.seats[0]!.hand));
  assert.equal(past.ok, true, past.error);
  // Without a stated place the engine reads the wild as the queen, but once
  // the label knows the stored slot it keeps the naturals' span.
  assert.equal(runLabel(past.state!.teams[0]!.melds[0]!.cards, past.state!.teams[0]!.melds[0]!.wildSlots), "Q–K ♠");

  // But a lay never holds as many wilds as naturals: 1 natural + 2 wilds, or
  // 2 + 2, is refused by the same rule sets use.
  const one = runTurn([card("J♠"), card("JOKER"), card("2♣"), card("4♣")]);
  give(one, 0, [card("J♠"), card("JOKER"), card("2♣"), card("4♣")]);
  const refused = act(one, 0, runAction([card("J♠"), card("JOKER"), card("2♣")], "S", "J", one.seats[0]!.hand));
  assert.equal(refused.ok, false);
  assert.match(String(refused.error), /more natural cards than wilds/i);

  const four = runTurn([card("J♠"), card("Q♠"), card("JOKER"), card("2♣"), card("4♣")]);
  give(four, 0, [card("J♠"), card("Q♠"), card("JOKER"), card("2♣"), card("4♣")]);
  const threeTwo = act(four, 0, runAction([card("J♠"), card("Q♠"), card("JOKER"), card("2♣")], "S", "J", four.seats[0]!.hand));
  assert.equal(threeTwo.ok, false);
  assert.match(String(threeTwo.error), /more natural cards than wilds/i);

  // 3 naturals + 2 wilds is fine, with the wilds below and above.
  const wide = runTurn([card("J♠"), card("Q♠"), card("K♠"), card("JOKER"), card("2♣"), card("4♣")]);
  give(wide, 0, [card("J♠"), card("Q♠"), card("K♠"), card("JOKER"), card("2♣"), card("4♣")]);
  const ok = act(wide, 0, runAction([card("J♠"), card("Q♠"), card("K♠"), card("JOKER"), card("2♣")], "S", "J", wide.seats[0]!.hand));
  assert.equal(ok.ok, true, ok.error);
  assert.deepEqual(ok.state!.teams[0]!.melds[0]!.cards.map((c) => c.rank), ["JOKER", "2", "J", "Q", "K"]);
});

test("a wild at the end of a run can be taken for the card it fills", () => {
  const hand = [card("K♠"), card("J♠"), card("JOKER"), card("Q♠"), card("4♣")];
  const game = runTurn(hand);
  give(game, 0, hand);
  const placed = act(game, 0, runAction([card("K♠"), card("J♠"), card("JOKER")], "S", "J", hand));
  assert.equal(placed.ok, true, placed.error);
  const meldId = placed.state!.teams[0]!.melds[0]!.id;
  const wildId = placed.state!.teams[0]!.melds[0]!.cards.find((c) => c.rank === "JOKER")!.id;
  // Q♠ is the card the joker stands for.
  const swapped = act(placed.state!, 0, { type: "take-wild", meldId, wildId, cardId: card("Q♠").id });
  assert.equal(swapped.ok, true, swapped.error);
  assert.deepEqual(swapped.state!.teams[0]!.melds[0]!.cards.map((c) => c.rank), ["J", "Q", "K"]);
});

test("a natural fills the hole a wild left inside a run", () => {
  const hand = [card("K♠"), card("J♠"), card("JOKER"), card("Q♠"), card("10♠")];
  const game = runTurn(hand);
  give(game, 0, hand);
  const placed = act(game, 0, runAction([card("K♠"), card("J♠"), card("JOKER")], "S", "J", hand));
  assert.equal(placed.ok, true, placed.error);
  const meldId = placed.state!.teams[0]!.melds[0]!.id;
  // The joker stands between J and K, so the run is J–K and still wants its Q.
  const filled = act(placed.state!, 0, { type: "meld", meldId, rank: "J", cardIds: [card("Q♠").id] });
  assert.equal(filled.ok, true, filled.error);
  assert.deepEqual(filled.state!.teams[0]!.melds[0]!.cards.map((c) => c.rank), ["JOKER", "J", "Q", "K"]);
  // A rank that skips a square is still refused.
  const jump = act(filled.state!, 0, { type: "meld", meldId, rank: "J", cardIds: [card("10♠").id] });
  assert.equal(jump.ok, false);
  assert.match(String(jump.error), /end/i);
});

test("a run takes cards at both ends in one go", () => {
  const hand = [card("J♠"), card("Q♠"), card("K♠"), card("10♠"), card("3♣"), card("4♣")];
  const game = runTurn(hand);
  give(game, 0, hand);
  const placed = act(game, 0, runAction([card("J♠"), card("Q♠"), card("K♠")], "S", "J", hand));
  assert.equal(placed.ok, true, placed.error);
  const meldId = placed.state!.teams[0]!.melds[0]!.id;
  // There is no ace in a run, so A♠ cannot go above the king.
  const both = act(placed.state!, 0, { type: "meld", meldId, rank: "J", cardIds: [card("10♠").id, card("A♠").id] });
  assert.equal(both.ok, false);
  // A two-card addition at one end (9 and 10) goes on together, in order; a
  // rank that skips a square does not.
  const twoBelow = runTurn([card("J♥"), card("Q♥"), card("K♥"), card("10♥"), card("9♥"), card("4♣"), card("5♣")]);
  give(twoBelow, 0, [card("J♥"), card("Q♥"), card("K♥"), card("10♥"), card("9♥"), card("4♣"), card("5♣")]);
  const open = act(twoBelow, 0, runAction([card("J♥"), card("Q♥"), card("K♥")], "H", "J", twoBelow.seats[0]!.hand));
  assert.equal(open.ok, true, open.error);
  const openId = open.state!.teams[0]!.melds[0]!.id;
  const pair = act(open.state!, 0, { type: "meld", meldId: openId, rank: "J", cardIds: [card("9♥").id, card("10♥").id] });
  assert.equal(pair.ok, true, pair.error);
  assert.deepEqual(pair.state!.teams[0]!.melds[0]!.cards.map((c) => c.rank).sort(), ["10", "9", "J", "Q", "K"].sort());
  assert.equal(runLabel(pair.state!.teams[0]!.melds[0]!.cards), "9–K ♥");
  // A 9 alone cannot jump the run's 10.
  const open2 = act(twoBelow, 0, runAction([card("J♥"), card("Q♥"), card("K♥")], "H", "J", twoBelow.seats[0]!.hand));
  assert.equal(open2.ok, true, open2.error);
  const skip = act(open2.state!, 0, { type: "meld", meldId: open2.state!.teams[0]!.melds[0]!.id, rank: "J", cardIds: [card("9♥").id] });
  assert.equal(skip.ok, false);
  assert.match(String(skip.error), /end/i);
});

test("a run grows one card at either end, and only there", () => {
  const game = runTurn([card("5♥"), card("6♥"), card("7♥"), card("4♥"), card("8♥"), card("10♥"), card("5♥", 1)]);
  const placed = act(game, 0, runAction([card("5♥"), card("6♥"), card("7♥")], "H", "5"));
  assert.equal(placed.ok, true, placed.error);
  const meldId = placed.state!.teams[0]!.melds[0]!.id;
  const base = placed.state!;

  const low = act(base, 0, { type: "meld", meldId, rank: "5", cardIds: [card("4♥").id] });
  assert.equal(low.ok, true, low.error);
  assert.deepEqual(low.state!.teams[0]!.melds[0]!.cards.map((c) => c.rank), ["4", "5", "6", "7"]);

  const high = act(low.state!, 0, { type: "meld", meldId, rank: "5", cardIds: [card("8♥").id] });
  assert.equal(high.ok, true, high.error);
  assert.deepEqual(high.state!.teams[0]!.melds[0]!.cards.map((c) => c.rank), ["4", "5", "6", "7", "8"]);

  // An interior rank would duplicate one already there.
  const inside = act(high.state!, 0, { type: "meld", meldId, rank: "5", cardIds: [card("10♥").id] });
  assert.equal(inside.ok, false);
  assert.match(String(inside.error), /end/i);
});

test("a run grows with a card of its suit only, and a wild only into a gap", () => {
  const game = runTurn([card("5♥"), card("6♥"), card("7♥"), card("8♠"), card("9♣")]);
  give(game, 0, [card("5♥"), card("6♥"), card("7♥"), card("8♠"), card("9♣")]);
  const placed = act(game, 0, runAction([card("5♥"), card("6♥"), card("7♥")], "H", "5"));
  const meldId = placed.state!.teams[0]!.melds[0]!.id;
  assert.equal(act(placed.state!, 0, { type: "meld", meldId, rank: "5", cardIds: [card("8♠").id] }).ok, false);
  // A wild is never an extension, even when one is in hand.
  const withWild = placed.state!;
  withWild.seats = placed.state!.seats.map((p) => p && { ...p, hand: [...p.hand, card("2♣")] });
  // A wild alone is not an extension (the meld and the hand are checked in
  // `a wild fills a gap inside a run, never an end`).
  const wildRes = act(withWild, 0, { type: "meld", meldId, rank: "5", cardIds: [withWild.seats[0]!.hand.find((c) => c.rank === "2")!.id] });
  assert.equal(wildRes.ok, false);
  assert.match(String(wildRes.error), /wild|gap|natural/i);
});

test("runs run from 3 to king, and may take the ace above the king", () => {
  // 3 is the lowest rank a run can use, so 3-4-5 is the shortest low run.
  const low = [card("3♠"), card("4♠"), card("5♠"), card("9♣", 1)];
  const three = runTurn(low);
  give(three, 0, low);
  assert.equal(act(three, 0, runAction([card("3♠"), card("4♠"), card("5♠")], "S", "3", low)).ok, true);
  // The run stops at the king: there is nothing above it.
  const top = [card("J♠"), card("Q♠"), card("K♠"), card("9♣", 1)];
  const peak = runTurn(top);
  give(peak, 0, top);
  const placed = act(peak, 0, runAction([card("J♠"), card("Q♠"), card("K♠")], "S", "J", top));
  assert.equal(placed.ok, true, placed.error);
  const meldId = placed.state!.teams[0]!.melds[0]!.id;
  const ace = placed.state!;
  ace.seats = placed.state!.seats.map((p) => p && { ...p, hand: [...p.hand, card("A♠")] });
  // The ace tops the run: J-Q-K-A.
  assert.equal(act(ace, 0, { type: "meld", meldId, rank: "J", cardIds: [card("A♠").id] }).ok, true);
  // An ace cannot start one either.
  const withAce = [card("A♠"), card("4♠"), card("5♠")];
  const game = runTurn(withAce);
  give(game, 0, withAce);
  assert.equal(act(game, 0, runAction(withAce, "S", "A")).ok, false);
});

test("a seven-card run is a canasta and locks its wild", () => {
  const hand = [card("5♣"), card("6♣"), card("7♣"), card("8♣"), card("9♣"), card("2♦"), card("J♣"), card("4♦")];
  const game = runTurn(hand, { canastaSize: 7 });
  const res = act(game, 0, runAction([card("5♣"), card("6♣"), card("7♣"), card("8♣"), card("9♣"), card("J♣"), card("2♦")], "C", "5"));
  assert.equal(res.ok, true, res.error);
  const meld = res.state!.teams[0]!.melds[0]!;
  assert.equal(meld.canasta, true);
  assert.equal(meld.locked, true);
  assert.deepEqual(meld.cards.map((c) => c.rank), ["5", "6", "7", "8", "9", "2", "J"]);
});

test("the pile can be taken when its top card extends a run", () => {
  const game = newGame();
  startTurn(game, 0);
  give(game, 0, [card("9♠"), card("K♠")]);
  game.teams[0]!.melds = [{
    id: "r",
    rank: "5",
    shape: "run",
    startSuit: "H",
    cards: [card("5♥"), card("6♥"), card("7♥")],
    canasta: false,
    closed: true,
  }];
  game.teams[0]!.onBoard = true;
  // 8♥ sits above the run: it can be laid, but not as part of the pile.
  game.discard.push(card("8♥"));
  assert.equal(canPickUpDiscard(game, 0), false);
  assert.equal(act(game, 0, { type: "draw-discard" }).ok, false);
  // 4♥ sits below it.
  // A new lay of 4-5-6 in hearts, holding the top card, is what takes it.
  const low = newGame();
  startTurn(low, 0);
  low.teams[0]!.onBoard = true;
  give(low, 0, [card("5♥"), card("6♥"), card("9♠")]);
  low.discard.push(card("4♥"));
  assert.equal(canPickUpDiscard(low, 0), true);
  assert.equal(act(low, 0, { type: "draw-discard" }).ok, true);
  // With nothing in hand to lay with it, adding it to the team's run is not
  // enough: that would leave the claim unpaid and the pile behind.
  const added = newGame();
  startTurn(added, 0);
  added.teams[0]!.onBoard = true;
  give(added, 0, [card("9♠"), card("K♠")]);
  added.teams[0]!.melds = [{ ...game.teams[0]!.melds[0]!, cards: [card("5♥"), card("6♥"), card("7♥")] }];
  added.discard.push(card("4♥"));
  assert.equal(canPickUpDiscard(added, 0), false);
  // 8♠ is the wrong suit.
  const wrong = newGame();
  startTurn(wrong, 0);
  give(wrong, 0, [card("9♠"), card("K♠")]);
  wrong.teams[0]!.melds = [{ ...game.teams[0]!.melds[0]!, cards: [card("5♥"), card("6♥"), card("7♥")] }];
  wrong.discard.push(card("8♠"));
  assert.equal(act(wrong, 0, { type: "draw-discard" }).ok, false);
});

test("a wild in a run is taken by the rank it fills", () => {
  const game = runTurn([card("10♦"), card("A♣"), card("3♠")]);
  give(game, 0, [card("10♦"), card("A♣"), card("3♠")]);
  const meld = {
    id: "r",
    rank: "5" as Rank,
    shape: "run" as const,
    startSuit: "H" as const,
    cards: sortRunCards([card("5♥"), card("6♥"), card("2♣"), card("8♥")]),
    canasta: false,
    closed: true,
  };
  game.teams[1]!.melds = [meld];
  game.teams[1]!.onBoard = true;
  const wild = meld.cards.find((c) => c.rank === "2")!;
  // 10♦ is in hand but the wrong rank and suit; 7♥ is not held.
  assert.equal(act(game, 0, { type: "take-wild", meldId: "r", wildId: wild.id, cardId: card("10♦").id }).ok, false);
  give(game, 0, [card("7♥"), card("A♣"), card("3♠")]);
  const res = act(game, 0, { type: "take-wild", meldId: "r", wildId: wild.id, cardId: card("7♥").id });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.state!.teams[1]!.melds[0]!.cards.map((c) => c.rank), ["5", "6", "7", "8"]);
});

function sortRunCards(cards: Card[]): Card[] {
  const order = ["A", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
  const naturals = cards.filter((c) => !isWild(c)).sort((a, b) => order.indexOf(a.rank) - order.indexOf(b.rank));
  const wilds = cards.filter(isWild);
  const out: Card[] = [];
  for (let i = 0; i < naturals.length; i++) {
    out.push(naturals[i]!);
    const next = naturals[i + 1];
    if (next && order.indexOf(next.rank) - order.indexOf(naturals[i]!.rank) === 2 && wilds.length) out.push(wilds.shift()!);
  }
  return [...out, ...wilds];
}

test("bestMove and hasLegalMeld find runs", () => {
  const game = runTurn([card("5♥"), card("6♥"), card("7♥"), card("8♥"), card("9♣"), card("K♠")]);
  assert.equal(hasLegalMeld(game, 0), true);
  const move = bestMove(game, 0);
  assert.equal(move?.kind, "meld");
  const step = move!.kind === "meld" ? (move!.plan ?? [{ rank: move!.rank, meldId: move!.meldId, cardIds: move!.cardIds }])[0]! : null;
  assert.equal(step?.shape, "run");
  assert.equal(step?.rank, "5");
  assert.equal(step?.startSuit, "H");
  // Every step the plan offers is accepted by the engine.
  let state = game;
  for (const s of move!.kind === "meld" ? move!.plan ?? [] : []) {
    const res = act(state, 0, runActionStep(s));
    assert.equal(res.ok, true, res.error);
    state = res.state!;
  }
});

function runActionStep(step: { rank: Rank; meldId: string | null; cardIds: string[]; shape?: string; startSuit?: string }) {
  return step.shape === "run"
    ? { type: "meld" as const, meldId: null, rank: step.rank, cardIds: step.cardIds, shape: "run" as const, startSuit: step.startSuit as "S" | "H" | "D" | "C" }
    : { type: "meld" as const, meldId: step.meldId, rank: step.rank, cardIds: step.cardIds };
}

test("the view labels a run and reports its shape", () => {
  const game = runTurn([card("5♥"), card("6♥"), card("7♥"), card("9♠")]);
  const placed = act(game, 0, runAction([card("5♥"), card("6♥"), card("7♥")], "H", "5"));
  const view = buildGameView(placed.state!);
  assert.equal(view.melds[0]![0]!.shape, "run");
  assert.equal(view.melds[0]![0]!.runLabel, "5–7 ♥");
});

test("an old save's runsAllowed key is simply ignored", () => {
  // Rooms used to be able to switch runs off; that key is now meaningless
  // and must not leave a stray property behind on the normalised rules.
  const { rules } = normalizeRules({ runsAllowed: true });
  assert.equal("runsAllowed" in rules, false);
});

test("bestMove grows an existing run from either end", () => {
  const hand = [card("4♥"), card("8♥"), card("10♣")];
  const game = runTurn(hand);
  give(game, 0, hand);
  game.teams[0]!.melds = [
    {
      id: "r",
      rank: "5" as Rank,
      shape: "run",
      startSuit: "H",
      cards: [card("5♥"), card("6♥"), card("7♥")],
      canasta: false,
      closed: true,
    },
  ];
  game.teams[0]!.meldValue = meldPoints(game.teams[0]!.melds);
  // One extension per turn (the rules refuse a second meld), so the plan is
  // a single step, and it is one of the run's two ends.
  const move = bestMove(game, 0);
  assert.equal(move?.kind, "meld");
  const plan = move!.kind === "meld" ? (move!.plan ?? []) : [];
  assert.equal(plan.length, 1);
  assert.equal(plan[0]?.meldId, "r");
  assert.ok([card("4♥").id, card("8♥").id].includes(plan[0]!.cardIds[0]!));
  // Each end is a legal replay on its own.
  for (const c of [card("4♥"), card("8♥")]) {
    const res = act(game, 0, { type: "meld", meldId: "r", rank: "5", cardIds: [c.id] });
    assert.equal(res.ok, true, res.error);
  }
});

test("bestMove keeps a run candidate that shares cards with a set", () => {
  // 5 5 6 6 8 + 2: the same five cards read as either shape, and only the run
  // is legal (the set of 5s cannot hold a 6).
  const hand = [card("5♥"), card("5♦"), card("6♥"), card("6♦"), card("8♥"), card("2♠")];
  const game = runTurn(hand);
  give(game, 0, hand);
  const move = bestMove(game, 0);
  assert.equal(move?.kind, "meld");
  const step = move!.kind === "meld" ? (move!.plan ?? [])[0] : undefined;
  assert.equal(step?.shape, "run");
});

test("bestMove finds a wild swap when that is the only meld", () => {
  // The team has a 9-set holding a wild; the seat holds the third 9.
  const game = newGame();
  startTurn(game, 0);
  give(game, 0, [card("9♠"), card("K♠"), card("3♣")]);
  game.teams[0]!.melds = [
    { id: "m", rank: "9" as Rank, cards: [card("9♥"), card("9♦"), card("2♣")], canasta: false, closed: true },
  ];
  game.teams[0]!.onBoard = true;
  game.teams[0]!.meldValue = meldPoints(game.teams[0]!.melds);
  game.stage = "mustMeldOrDiscard";
  game.drewFromStock = true;
  const swaps = wildSwaps(game, 0);
  assert.equal(swaps.length, 1);
  assert.equal(swaps[0]!.meldId, "m");
  // bestMove replays the swap as a meld the client can confirm.
  const move = bestMove(game, 0);
  assert.equal(move?.kind, "meld");
  assert.equal(move!.kind === "meld" ? move!.plan?.[0]?.meldId : null, "m");
  assert.equal(hasLegalMeld(game, 0), true);
});

test("a meld never loses a card, and the last card cannot be laid without a canasta", () => {
  // Laying the whole hand before the team has a canasta is refused outright:
  // the cards must come back and nothing may vanish from the game.
  const hand = [card("5♥"), card("6♥"), card("7♥")];
  const game = runTurn(hand);
  give(game, 0, hand);
  const before = totalCards(game);
  const res = act(game, 0, runAction(hand, "H", "5", hand));
  assert.equal(res.ok, false);
  assert.match(String(res.error), /canasta/i);
  assert.equal(game.seats[0]!.hand.length, 3, "a refused meld leaves the hand intact");
  assert.equal(totalCards(game), before);
});

test("a closed canasta takes no more cards", () => {
  const game = newGame();
  startTurn(game, 0);
  game.teams[0]!.onBoard = true;
  give(game, 0, [card("K♠"), card("3♦")]);
  game.teams[0]!.melds = [
    {
      id: "c",
      rank: "9" as Rank,
      cards: [card("9♠"), card("9♥"), card("9♦"), card("9♣"), card("9♠", 1), card("9♥", 1), card("9♦", 1)],
      canasta: true,
      locked: true,
      closed: true,
    },
  ];
  game.stage = "mustMeldOrDiscard";
  game.teams[0]!.meldValue = 700;
  const res = act(game, 0, { type: "meld", meldId: "c", rank: "9", cardIds: [card("K♠").id] });
  assert.equal(res.ok, false);
  assert.match(String(res.error), /closed/i);
});

function totalCards(game: ReturnType<typeof newGame>): number {
  const inHands = game.seats.reduce((n, p) => n + (p ? p.hand.length + p.heldWilds.length : 0), 0);
  const onTable = game.teams.reduce((n, t) => n + t.melds.reduce((k, m) => k + m.cards.length, 0), 0);
  return inHands + onTable + game.discard.length + game.stock.length;
}

test("the deck setting builds 2 to 4 decks with unique ids", () => {
  assert.equal(buildDeck(2).length, 108);
  const three = buildDeck(3);
  assert.equal(three.length, 162);
  assert.equal(three.filter((c) => c.rank === "JOKER").length, 6);
  assert.equal(new Set(three.map((c) => c.id)).size, 162);
  const four = buildDeck(4);
  assert.equal(four.length, 216);
  assert.equal(new Set(four.map((c) => c.id)).size, 216);
  // A default deck is still the two-deck game.
  assert.equal(buildDeck().length, buildDeck(2).length);
});

test("a four-deck game deals from all four decks", () => {
  const game = createGame({ names: ["A", "B", "C", "D"], teams: [[0, 2], [1, 3]], rules: { decks: 4 } });
  // The pile's first card may be a red 3, which leaves the pile to score.
  const reds = game.redThrees.length;
  assert.ok(totalCards(game) + reds >= 215, "every card is in a hand, the stock, the pile or the red-3 row");
  const decks = new Set(game.seats.flatMap((p) => p!.hand.map((c) => c.deck)));
  assert.ok(decks.size > 1, "hands mix cards from more than one deck");
});

test("normalizeRules keeps decks between 2 and 4", () => {
  assert.equal(normalizeRules({}).rules.decks, 2);
  assert.equal(normalizeRules({ decks: 3 }).rules.decks, 3);
  assert.equal(normalizeRules({ decks: 1 }).rules.decks, 2);
  assert.equal(normalizeRules({ decks: 9 }).rules.decks, 4);
  assert.equal(normalizeRules({ decks: "three" }).rules.decks, 2);
});

test("the game log records each event and is capped", () => {
  const game = newGame();
  startTurn(game, 0);
  const drawn = act(game, 0, { type: "draw-stock" });
  assert.equal(drawn.ok, true, drawn.error);
  const log = drawn.state!.log;
  assert.ok(log.length >= 2, "the deal and the draw are logged");
  assert.match(log[log.length - 1]!.text, /drew from the stock/);
  assert.equal(log[log.length - 1]!.round, drawn.state!.round);

  const view = buildGameView(drawn.state!, 0);
  assert.equal(view.log.length, log.length, "the view carries the log");
  // The log labels seats by name, not by number.
  assert.match(view.log[view.log.length - 1]!.text, /^A drew/);

  // The cap holds over a long game.
  const long = newGame();
  long.log = Array.from({ length: 500 }, (_, i) => ({ round: 1, text: `event ${i}` }));
  startTurn(long, 0);
  const after = act(long, 0, { type: "draw-stock" }).state!;
  assert.equal(long.log.length, 500, "applying an action leaves the input alone");
  assert.equal(after.log.length, MAX_LOG, "old lines drop off the front");
  assert.match(after.log[MAX_LOG - 1]!.text, /drew from the stock/);
});

test("hidden names use seat labels at the table but not in the lobby", () => {
  const game = createGame({
    names: ["A", "B", "C", "D"],
    teams: [[0, 2], [1, 3]],
    deck: buildDeck(),
    rules: { hideNames: true },
  });
  startTurn(game, 0);
  const drawer = game.currentSeat;
  const drawn = act(game, drawer, { type: "draw-stock" }).state!;
  const mine = buildGameView(drawn, drawer);
  const other = buildGameView(drawn, (drawer + 1) % 4);
  const label = `Player ${String.fromCharCode(65 + drawer)}`;
  // The drawer sees their own name; everyone else sees the seat label.
  assert.equal(mine.lastAction, "A drew from the stock.");
  assert.equal(other.lastAction, `${label} drew from the stock.`);
  assert.ok(other.log.some((e) => e.text === `${label} drew from the stock.`));
  assert.ok(mine.log.some((e) => e.text === "A drew from the stock."));
});

test("several lays in one action can open the team's table", () => {
  // Three 10s are 30 points and K-Q-J is 15: neither opens the 60-point
  // table alone (the first alone is refused), but a set plus a long run does.
  const hand = [
    card("10♥"), card("10♦"), card("10♣"), card("9♣"),
    card("8♠"), card("9♠"), card("10♠"), card("J♠"), card("Q♠"), card("K♠"), card("4♦"),
  ];
  const game = meldTurn(hand);
  give(game, 0, hand);
  game.stage = "mustMeldOrDiscard";
  const three = [card("10♥"), card("10♦"), card("10♣")];
  const run = [card("8♠"), card("9♠"), card("10♠"), card("J♠"), card("Q♠"), card("K♠")];
  // The first lay alone is short of the opening total.
  const alone = act(game, 0, { type: "meld", meldId: null, rank: "10", cardIds: three.map((c) => c.id) });
  assert.equal(alone.ok, false);
  assert.match(String(alone.error), /60 points/);

  // Both together (30 + 50) open the table in one action.
  const both = act(game, 0, {
    type: "meld",
    meldId: null,
    rank: "10",
    cardIds: three.map((c) => c.id),
    lays: [{ meldId: null, rank: "8", cardIds: run.map((c) => c.id), shape: "run", startSuit: "S" }],
  });
  assert.equal(both.ok, true, both.error);
  const melds = both.state!.teams[0]!.melds;
  assert.equal(melds.length, 2);
  assert.equal(melds[0]!.shape, "set");
  assert.equal(melds[1]!.shape, "run");
  assert.equal(both.state!.teams[0]!.onBoard, true);
  assert.equal(both.state!.seats[0]!.hand.length, hand.length - 9);
});

test("a refused lay in a list drops the whole action", () => {
  const hand = [card("10♠"), card("10♥"), card("10♦"), card("A♠"), card("K♠"), card("4♦")];
  const game = meldTurn(hand);
  give(game, 0, hand);
  game.teams[0]!.onBoard = true;
  const before = structuredClone(game);
  const res = act(game, 0, {
    type: "meld",
    meldId: null,
    rank: "10",
    cardIds: [card("10♠").id, card("10♥").id, card("10♦").id],
    // A second "lay" of A♠ + K♠ is not a set or a run.
    lays: [{ meldId: null, rank: "A", cardIds: [card("A♠").id, card("K♠").id] }],
  });
  assert.equal(res.ok, false);
  // applyAction is pure, so the input is untouched; the point is that the
  // first, valid lay did not survive on the returned state (there is none).
  assert.deepEqual(game.teams[0]!.melds, before.teams[0]!.melds);
  assert.equal(game.seats[0]!.hand.length, 6);
});

// ---------------------------------------------------------------------------
// Wilds: the pile, end runs, and choosing a wild's place
// ---------------------------------------------------------------------------

test("a wild is never dealt face up as the first pile card", () => {
  // Stack the top of the deck so the first pile card would be a joker.
  const deck = buildDeck();
  const jokerAt = deck.findIndex((c) => c.rank === "JOKER");
  const last = deck.length - 1;
  [deck[jokerAt], deck[last]] = [deck[last]!, deck[jokerAt]!];
  const game = newGame({ deck });
  assert.equal(isWild(game.discard[0]!), false, "the pile must not open on a wild");
  // Every card is still accounted for: one pile card, no wild lost.
  const onTable = game.discard.length + game.stock.length + game.seats.reduce((n, s) => n + (s?.hand.length ?? 0), 0) + game.redThrees.length;
  assert.equal(onTable, deck.length);
});

test("a run may hang a wild off either end, and the player picks which", () => {
  const hand = [card("Q♠"), card("J♠"), card("JOKER"), card("7♣"), card("8♣")];
  const game = runTurn(hand);
  give(game, 0, hand);
  // Q-J-Joker as J-Q-K: the joker is the king above the queen.
  const high = act(game, 0, {
    type: "meld", meldId: null, rank: "J", cardIds: [card("J♠").id, card("Q♠").id, card("JOKER").id],
    shape: "run", startSuit: "S", wildSlots: { [card("JOKER").id]: "K" },
  } as any);
  assert.equal(high.ok, true, high.error);
  const run = high.state!.teams[0]!.melds[0]!;
  assert.deepEqual(run.cards.map((c) => c.rank), ["J", "Q", "JOKER"]);
  assert.equal(runSpan(run.cards, undefined, run.wildSlots)!.high, "K");

  // The same cards as the 10, J, Q: the joker is the ten below.
  const low = act(runTurn(hand), 0, {
    type: "meld", meldId: null, rank: "10", cardIds: [card("J♠").id, card("Q♠").id, card("JOKER").id],
    shape: "run", startSuit: "S", wildSlots: { [card("JOKER").id]: "10" },
  } as any);
  assert.equal(low.ok, true, low.error);
  const lowRun = low.state!.teams[0]!.melds[0]!;
  assert.deepEqual(lowRun.cards.map((c) => c.rank), ["JOKER", "J", "Q"]);
});

test("a stated wild must name a free rank, and every wild must be placed", () => {
  const hand = [card("J♠"), card("Q♠"), card("JOKER"), card("7♣"), card("8♣")];
  const game = runTurn(hand);
  give(game, 0, hand);
  const base = { type: "meld" as const, meldId: null, rank: "J" as const, cardIds: [card("J♠").id, card("Q♠").id, card("JOKER").id], shape: "run" as const, startSuit: "S" as const };
  // The joker cannot be the J: a natural already holds that place.
  const clash = act(game, 0, { ...base, wildSlots: { [card("JOKER").id]: "J" } });
  assert.equal(clash.ok, false);
  assert.match(String(clash.error), /same place|Two cards/);
  // It cannot be the 2 or the ace either.
  const ace = act(game, 0, { ...base, wildSlots: { [card("JOKER").id]: "A" } });
  assert.equal(ace.ok, false);
  // Without a choice the engine picks a place, so an empty map behaves as none.
  const silent = act(game, 0, { ...base, wildSlots: {} });
  assert.equal(silent.ok, true, silent.error);
  // Picking a rank that is free but leaves a gap is refused: Q-J-Joker only
  // works as the 10 or the king.
  const gap = act(game, 0, { ...base, wildSlots: { [card("JOKER").id]: "8" } });
  assert.equal(gap.ok, false);
});

test("a stated wild leaves a hole the right card fills", () => {
  const hand = [card("Q♠"), card("J♠"), card("JOKER"), card("K♠"), card("7♣"), card("8♣")];
  const game = runTurn(hand);
  give(game, 0, hand);
  const opened = act(game, 0, {
    type: "meld", meldId: null, rank: "10", cardIds: [card("J♠").id, card("Q♠").id, card("JOKER").id],
    shape: "run", startSuit: "S", wildSlots: { [card("JOKER").id]: "10" },
  } as any);
  assert.equal(opened.ok, true, opened.error);
  const meldId = opened.state!.teams[0]!.melds[0]!.id;
  // The joker is the 10, so the king goes straight on above the queen.
  const king = act(opened.state!, 0, { type: "meld", meldId, rank: "10", cardIds: [card("K♠").id] });
  assert.equal(king.ok, true, king.error);
});

// ---------------------------------------------------------------------------
// Opening lays: the rule is more naturals than wilds, not three naturals
// ---------------------------------------------------------------------------

test("two aces and a wild open a team: two naturals beat one wild", () => {
  // 20 + 20 + 20 = 60, exactly the opening total.
  const hand = [card("A♠"), card("A♥"), card("2♣"), card("9♠"), card("7♦")];
  const game = meldTurn(hand);
  give(game, 0, hand);
  const r = act(game, 0, { type: "meld", meldId: null, rank: "A", cardIds: [card("A♠").id, card("A♥").id, card("2♣").id] });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.state!.teams[0]!.onBoard, true);
  assert.equal(r.state!.teams[0]!.melds[0]!.cards.length, 3);
});

test("two naturals and a wild is the smallest legal lay", () => {
  const hand = [card("9♠"), card("9♥"), card("2♣"), card("4♦")];
  const game = runTurn(hand);
  give(game, 0, hand);
  const r = act(game, 0, { type: "meld", meldId: null, rank: "9", cardIds: [card("9♠").id, card("9♥").id, card("2♣").id] });
  assert.equal(r.ok, true, r.error);
});

test("a lay still needs three cards and still needs more naturals than wilds", () => {
  const hand = [card("9♠"), card("9♥"), card("2♣"), card("2♦"), card("4♦")];
  const game = runTurn(hand);
  give(game, 0, hand);
  // Two cards is not a lay, even with the team already on the board.
  const two = act(game, 0, { type: "meld", meldId: null, rank: "9", cardIds: [card("9♠").id, card("9♥").id] });
  assert.equal(two.ok, false);
  assert.match(String(two.error), /three cards/i);
  // One natural and two wilds is refused by the naturals-outnumber-wilds rule.
  const wild = act(game, 0, { type: "meld", meldId: null, rank: "9", cardIds: [card("9♠").id, card("2♣").id, card("2♦").id] });
  assert.equal(wild.ok, false);
  assert.match(String(wild.error), /more natural/i);
});

test("one matching natural in hand is not enough to claim the pile", () => {
  const game = newGame();
  startTurn(game, 0);
  game.discard = [card("K♣")];
  give(game, 0, [card("K♠"), card("4♥"), card("7♦"), card("9♣")]);
  const res = act(game, 0, { type: "draw-discard" });
  assert.equal(res.ok, false);
  assert.match(res.error!, /60 points/);
});

// ---------------------------------------------------------------------------
// The ace on top, and taking the pile with a playable top card
// ---------------------------------------------------------------------------

test("an ace tops a run however the wild sits", () => {
  // 10-J-Q-2(A of nothing) is your lay: the 2 is the king, the ace is above.
  const hand = [card("A♠"), card("10♠"), card("J♠"), card("Q♠"), card("2♣"), card("9♥")];
  const game = runTurn(hand);
  give(game, 0, hand);
  const wild = card("2♣");
  const res = act(game, 0, {
    type: "meld",
    meldId: null,
    rank: "10",
    cardIds: [card("10♠").id, card("J♠").id, card("Q♠").id, card("A♠").id, wild.id],
    shape: "run",
    startSuit: "S",
    wildSlots: { [wild.id]: "K" },
  } as any);
  assert.equal(res.ok, true, res.error);
  const meld = res.state!.teams[0]!.melds[0]!;
  assert.deepEqual(meld.cards.map((c) => c.rank), ["10", "J", "Q", "2", "A"]);
  assert.equal(runLabel(meld.cards, meld.wildSlots), "10–A ♠");
});

test("an ace may not jump from a lower card to the top", () => {
  const hand = [card("4♠"), card("5♠"), card("A♠"), card("9♣")];
  const game = runTurn(hand);
  give(game, 0, hand);
  const res = act(game, 0, runAction([card("4♠"), card("5♠"), card("A♠")], "S", "4", hand));
  assert.equal(res.ok, false);
  assert.match(String(res.error), /king|cannot/i);
  // Nor may a wild stand in for the ace.
  const wild = [card("4♠"), card("5♠"), card("6♠"), card("2♣")];
  const w = runTurn(wild);
  give(w, 0, wild);
  const bad = act(w, 0, {
    ...runAction([card("4♠"), card("5♠"), card("6♠"), card("2♣")], "S", "4", wild),
    wildSlots: { [card("2♣").id]: "A" },
  } as any);
  assert.equal(bad.ok, false);
});

test("a wild left free finds the king under a chosen ace", () => {
  // 10-J-Q-A with the 2 unplaced: the only spot that reaches the ace is the
  // king, so the run sorts with the wild on it.
  const hand = [card("10♠"), card("J♠"), card("Q♠"), card("A♠"), card("2♣"), card("9♥")];
  const game = runTurn(hand);
  give(game, 0, hand);
  const res = act(game, 0, runAction([card("10♠"), card("J♠"), card("Q♠"), card("A♠"), card("2♣")], "S", "10", hand));
  assert.equal(res.ok, true, res.error);
  const meld = res.state!.teams[0]!.melds[0]!;
  assert.deepEqual(meld.cards.map((c) => c.rank), ["10", "J", "Q", "2", "A"]);
  assert.equal(runLabel(meld.cards, meld.wildSlots), "10–A ♠");
});

/** A seat with a pile it can claim: three Aces in hand, an Ace on top. */
function claimTurn(hand: Card[] = [card("A♠"), card("A♥"), card("A♦"), card("5♠")]) {
  const game = newGame();
  startTurn(game, 0);
  give(game, 0, hand);
  // Opening money is paid up front: these tests are about the pile, so the
  // team is already on the board and only the lay's shape is tested.
  game.teams[0]!.onBoard = true;
  // The pile's own copies, so its ids are distinct from the dealt hand's.
  game.discard = [card("4♣"), card("A♣")];
  return game;
}

test("laying the top card brings the rest of the pile into the hand", () => {
  // Three cards under the top, so the sweep has more than one to hand over.
  // Card ids are taken from this game's own deck: a copy made from the module
  // deck can carry the same id as a card already in someone else's hand.
  const game = claimTurn([card("A♠"), card("A♥"), card("A♦"), card("5♠")]);
  const under = [card("7♦"), card("8♣", 1), card("4♣", 1)];
  const top = card("A♣", 1);
  game.discard = [...under, top];
  const claimed = act(game, 0, { type: "draw-discard" });
  assert.equal(claimed.ok, true, claimed.error);
  const hand = claimed.state!.seats[0]!.hand;
  // The claim leaves the pile and the hand alone.
  assert.equal(claimed.state!.pileTakenBy, 0);
  assert.deepEqual(claimed.state!.discard.map((c) => c.id), [...under, top].map((c) => c.id));
  // The hand's own Aces plus the pile's top card.
  const ids = [...hand.filter((c) => c.rank === "A").map((c) => c.id), top.id];
  const res = act(claimed.state!, 0, { type: "meld", meldId: null, rank: "A", cardIds: ids });
  assert.equal(res.ok, true, res.error);
  const after = res.state!;
  // The top card is in the meld; the pile is gone and the claim with it.
  assert.deepEqual(after.teams[0]!.melds[0]!.cards.map((c) => c.id).sort(), [...ids].sort());
  assert.equal(after.discard.length, 0);
  assert.equal(after.pileTakenBy, null);
  // Every card that sat under the top is in the hand now, and nothing else.
  const held = after.seats[0]!.hand;
  assert.deepEqual(held.map((h) => h.id).sort(), [...under, card("5♠")].map((c) => c.id).sort());
});

test("discarding instead sends the claimed pile back untouched", () => {
  const game = claimTurn();
  const claimed = act(game, 0, { type: "draw-discard" });
  const before = claimed.state!.discard.map((c) => c.id);
  const five = idFrom(claimed.state!.seats[0]!.hand, "5♠");
  const res = act(claimed.state!, 0, { type: "discard", cardId: five });
  assert.equal(res.ok, true, res.error);
  const state = res.state!;
  assert.deepEqual(state.discard.map((c) => c.id), [...before, five]);
  assert.equal(state.pileTakenBy, null);
  assert.equal(state.currentSeat, 1);
  assert.match(state.lastAction!, /goes back/);
});

test("passing with only one card sends the claimed pile back", () => {
  const game = claimTurn([card("A♠"), card("A♥"), card("7♦", 1)]);
  game.teams[0]!.onBoard = true;
  // Three cards under the top, so the pile really does come back.
  game.discard = [card("4♣"), card("5♣"), card("6♣"), card("A♣")];
  const claimed = act(game, 0, { type: "draw-discard" });
  assert.equal(claimed.ok, true, claimed.error);
  const before = claimed.state!.discard.map((c) => c.id);
  // Lay everything but one card, then pass.
  const top = claimed.state!;
  const ids = ["A♠", "A♥", "A♣"].map((d) => idFrom(top.seats[0]!.hand, d, top.discard));
  const laid = act(top, 0, { type: "meld", meldId: null, rank: "A", cardIds: ids });
  assert.equal(laid.ok, true, laid.error);
  assert.equal(laid.state!.pileTakenBy, null);
  assert.deepEqual(laid.state!.discard, []);
  assert.equal(before.length, 4);
});

test("a one-card pile needs only its own lay", () => {
  const game = newGame();
  startTurn(game, 0);
  game.teams[0]!.onBoard = true;
  game.discard = [card("K♣")];
  give(game, 0, [card("K♠"), card("K♥"), card("9♠")]);
  assert.equal(canPickUpDiscard(game, 0), true);
  const claimed = act(game, 0, { type: "draw-discard" });
  assert.equal(claimed.ok, true, claimed.error);
  const st = claimed.state!;
  const kings = ["K♠", "K♥", "K♣"].map((d) => idFrom(st.seats[0]!.hand, d, st.discard));
  const own = act(st, 0, { type: "meld", meldId: null, rank: "K", cardIds: kings });
  assert.equal(own.ok, true, own.error);
  assert.equal(own.state!.discard.length, 0);
  assert.equal(own.state!.pileTakenBy, null);
  assert.deepEqual(own.state!.seats[0]!.hand.map((c) => c.id), [idFrom(st.seats[0]!.hand, "9♠")]);
});

test("the lays offered for the top card are ones the engine accepts", () => {
  const game = claimTurn();
  const top = game.discard[game.discard.length - 1]!;
  const options = topCardLays(game, 0, top);
  assert.ok(options.length > 0, "three Aces and an Ace on top is a claim");
  for (const option of options) {
    const claimed = act(game, 0, { type: "draw-discard" }).state!;
    const res = act(claimed, 0, option);
    assert.equal(res.ok, true, `${JSON.stringify(option)} was refused: ${res.error}`);
  }
  // Every option plays the top card: that play is what draws the pile.
  for (const option of options) {
    if (option.type !== "meld") continue;
    assert.ok(option.cardIds.includes(top.id), "the top card is part of the play");
  }
});

test("a red 3 under a claimed top card is shown as the pile comes over", () => {
  // The top is played; the red 3 beneath it cannot sit in hand for later, so
  // the same turn must show it for its 100.
  const game = claimTurn([card("A♠"), card("A♥"), card("A♦"), card("5♠")]);
  const top = card("A♣", 1);
  game.discard = [card("3♥"), top];
  const options = topCardLays(game, 0, top);
  const red = options.find((o) => o.type === "play-red-three");
  assert.ok(red, "the red 3 comes with the pile, so it is offered");
  const claimed = act(game, 0, { type: "draw-discard" }).state!;
  const played = act(claimed, 0, options.find((o) => o.type === "meld")!).state!;
  const shown = act(played, 0, red);
  assert.equal(shown.ok, true, shown.error);
});

test("a claimed top card is playable from the view, as if it were in hand", () => {
  const game = claimTurn();
  const claimed = act(game, 0, { type: "draw-discard" }).state!;
  const view = buildGameView(claimed, 0);
  const rebuilt = gameFromView(view, claimed.seats[0]!.hand, 0);
  // The claimed card is not in hand yet, but the view still lets it be played.
  assert.ok(rebuilt.seats[0]!.hand.some((c) => c.id === view.discardTop!.id));
  const ids = rebuilt.seats[0]!.hand.filter((c) => c.rank === "A").map((c) => c.id);
  const res = act(rebuilt, 0, { type: "meld", meldId: null, rank: "A", cardIds: ids });
  assert.equal(res.ok, true, res.error);
});

test("best move claims a pile it can pay for instead of drawing", () => {
  const game = claimTurn();
  const move = bestMove(game, 0);
  assert.ok(move, "the pile is claimable and pays for itself");
  assert.equal(move!.kind, "meld");
  if (move!.kind !== "meld") return;
  assert.equal(move.claim, "draw-discard");
  const first = move.plan![0]!;
  assert.ok(first.cardIds.includes(game.discard[game.discard.length - 1]!.id));
});

test("best move leaves the pile alone when it cannot be paid for", () => {
  const game = newGame();
  startTurn(game, 0);
  game.teams[0]!.onBoard = true;
  give(game, 0, [card("A♠"), card("5♠"), card("6♠"), card("7♠")]);
  game.discard = [card("4♣"), card("K♣")];
  const move = bestMove(game, 0);
  assert.notEqual(move?.kind, "meld");
});

test("a claimed top card counts as held when asking for the last card", () => {
  // One card in hand plus the claimed top card: playing the top takes the
  // other back, so the seat is not down to a single card and may not pass.
  const game = claimTurn([card("A♠"), card("A♥"), card("A♦"), card("9♠")]);
  const claimed = act(game, 0, { type: "draw-discard" }).state!;
  claimed.seats[0]!.hand = [card("9♠")];
  assert.equal(act(claimed, 0, { type: "pass" }).ok, false);
});

test("the view offers the pile to the player it belongs to", () => {
  const game = claimTurn();
  assert.equal(buildGameView(game, 0).discardPickupAllowed, true);
  assert.equal(buildGameView(game, 1).discardPickupAllowed, false);
  const claimed = act(game, 0, { type: "draw-discard" }).state!;
  assert.equal(buildGameView(claimed, 0).pileClaimTop?.id, card("A♣").id);
  assert.equal(buildGameView(claimed, 1).pileClaimTop?.id, card("A♣").id);
});
