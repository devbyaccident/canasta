import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDeck, cardValue, isRedThree, isWild } from "../src/shared/cards.ts";
import type { Card, Rank } from "../src/shared/types.ts";
import { DEFAULT_RULES, applyAction, bestMove, createGame, gameFromView, hasLegalMeld, startNextRound } from "../src/shared/rules/engine.ts";
import { buildGameView, handSize } from "../src/shared/view.ts";
import { normalizeRules } from "../src/shared/rules/rules.ts";
import { boardThreshold, defaultRules, maxWilds } from "../src/shared/rules/validate.ts";
import { canastaBonuses, scoreRound } from "../src/shared/rules/score.ts";

// Real deck ids (see cards.ts): red-suit deck-0 cards are "KH"/"3D",
// everything else carries "#1" or "#2" for its deck. Jokers are JOKER1, JOKER1b…
const DECK = buildDeck();
const byDesc = new Map<string, Card[]>();
for (const c of DECK) {
  const desc =
    c.rank === "JOKER"
      ? "JOKER"
      : `${c.rank}${({ S: "♠", H: "♥", D: "♦", C: "♣" } as Record<string, string>)[c.suit]}`;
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

/** Overwrite a seat's hand with fresh copies of the given cards. */
function give(game: ReturnType<typeof newGame>, seat: number, cards: Card[]) {
  game.seats[seat]!.hand = cards.map((c) => ({ ...c }));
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
  assert.equal(cardValue(card("A♠")), 20);
  assert.equal(cardValue(card("K♠")), 5);
  assert.equal(cardValue(card("Q♠")), 5);
  assert.equal(cardValue(card("J♠")), 5);
  assert.equal(cardValue(card("8♠")), 10);
  assert.equal(cardValue(card("7♠")), 5);
  assert.equal(cardValue(card("3♠")), 5);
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

test("deal gives 11 cards each and reveals red threes", () => {
  const game = newGame();
  for (let s = 0; s < 4; s++) {
    assert.equal(handSize(game, s), 11);
    assert.equal(game.seats[s]!.hand.filter(isRedThree).length, 0);
  }
  assert.equal(game.discard.length, 1);
  assert.equal(isRedThree(game.discard[0]!), false);
  assert.equal(game.stock.length + game.discard.length + game.redThrees.length + 44, 108);
});

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

test("first turn cannot take the discard pile", () => {
  assert.equal(act(newGame(), 0, { type: "draw-discard" }).ok, false);
});

test("discard pile pickup needs usable top cards", () => {
  const game = newGame();
  startTurn(game, 0);
  give(game, 0, [card("4♠"), card("4♥"), card("4♦"), card("9♠")]);
  const top = game.discard[game.discard.length - 1]!;
  if (top.rank !== "4") {
    game.discard.push(card("4♣"));
  }
  const before = game.seats[0]!.hand.length;
  const res = act(game, 0, { type: "draw-discard" });
  assert.equal(res.ok, true, res.error);
  assert.ok(res.state!.seats[0]!.hand.length >= before + 1);
  assert.equal(res.state!.stage, "mustMeldOrDiscard");
});

test("discard pile pickup is refused without matching cards", () => {
  const game = newGame();
  startTurn(game, 0);
  give(game, 0, [card("4♠"), card("4♥"), card("4♦"), card("9♠")]);
  // Make sure the top is something the player cannot use.
  game.discard.push(card("A♣"));
  const res = act(game, 0, { type: "draw-discard" });
  assert.equal(res.ok, false);
  assert.match(res.error!, /matching/i);
});

test("anyone may take a top card that matches a meld on their table", () => {
  const game = newGame();
  startTurn(game, 0);
  const kings = [card("K♠"), card("K♥"), card("K♦")];
  game.teams[0]!.melds = [{ id: "k", rank: "K", cards: kings, canasta: false, closed: true }];
  give(game, 0, [card("4♠"), card("4♥"), card("4♦"), card("9♠")]);
  game.discard.push(card("K♣"));
  const res = act(game, 0, { type: "draw-discard" });
  assert.equal(res.ok, true, res.error);
});

test("black three on top blocks the pile", () => {
  const game = newGame();
  startTurn(game, 0);
  game.discard.push(card("3♠", 1));
  assert.equal(act(game, 0, { type: "draw-discard" }).ok, false);
  assert.equal(act(game, 0, { type: "draw-stock" }).ok, true);
});

test("must meld before discarding after a stock draw", () => {
  const game = newGame();
  startTurn(game, 0);
  // Aces are 20 each, so three of them can be melded (Kings are only 15).
  give(game, 0, [card("A♠"), card("A♥"), card("A♦"), card("A♣"), card("5♠")]);
  const drawn = act(game, 0, { type: "draw-stock" });
  assert.equal(drawn.ok, true, drawn.error);
  const res = act(drawn.state!, 0, { type: "discard", cardId: "5S#1" });
  assert.equal(res.ok, false);
  assert.match(res.error!, /meld/i);
});

test("a hand with no legal meld is allowed to discard", () => {
  const game = newGame();
  startTurn(game, 0);
  // No pair or triple anywhere: nothing can be melded.
  give(game, 0, [card("K♠"), card("9♥"), card("6♦"), card("4♣"), card("8♠")]);
  const drawn = act(game, 0, { type: "draw-stock" });
  assert.equal(drawn.ok, true, drawn.error);
  const res = act(drawn.state!, 0, { type: "discard", cardId: "8S#1" });
  assert.equal(res.ok, true, res.error);
});

test("adding to an existing meld satisfies the must-meld rule", () => {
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
    mustMeldAfterDraw: true, seatCounts: [5, 11],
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
  // 3 x 9 + 2 + 2
  assert.equal(ok.state!.teams[0]!.meldValue, 70);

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
    card("K♠"), card("K♥"), card("K♦"), card("K♣"),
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
  // K = -5, 9 = -10
  assert.equal(result.scores.find((s) => s.seat === 0)!.handPenalty, -15);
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
      cards: [card("K♠"), card("K♥"), card("K♦"), card("K♣"), card("K♠", 1), card("K♥", 1), card("K♦", 1)],
      canasta: true,
      closed: true,
    } as never);
    game.currentSeat = 0;
    game.stage = "mustMeldOrDiscard";
    game.mustMeldAfterDraw = true;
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
  // Three 8s = 30: exactly the threshold, so it opens. Under the house rules
  // the same meld is 30 short.
  const small = meld([card("8♠"), card("8♥"), card("8♦"), card("9♠")], "8");
  assert.equal(small.ok, true, small.error);
  assert.equal(small.state?.teams[0]!.onBoard, true);

  // 25 is still below 30.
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
    minNaturals: 99,
  });
  assert.equal(rules.targetScore, 10000);
  assert.equal(rules.handSize, DEFAULT_RULES.handSize);
  assert.deepEqual(rules.boardThresholds, [120, 120, 120]);
  assert.equal(rules.canastaSize, 5);
  assert.equal(rules.minNaturals, 5);
  assert.ok(notes.length >= 4);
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
  // 3♥ = -100, K♠ = -5
  assert.equal(result.scores[0]!.handPenalty, -105);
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
  game.teams[0]!.meldValue = 15;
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
  // Team 0: K meld 15 + Q meld 35 + clean canasta 300 + going out 100, plus
  // whatever red threes the deal revealed for this team.
  // Team 1: hands (-25) + (-5) = -30, plus its own revealed red threes.
  const redPoints = (team: number) => {
    const count = out.state!.redThrees.filter((r) => out.state!.seatTeams[r.seat] === team).length;
    return count * out.state!.rules.redThreeBonus;
  };
  const lines2 = out.state!.scores!;
  const bySeat = (seat: number) => lines2.find((l) => l.seat === seat)!;
  // Team-level points are shared across the team's two lines.
  const team0 = bySeat(0).meldPoints + bySeat(0).canastaBonuses + bySeat(0).redThreeBonus + bySeat(2).meldPoints + bySeat(2).canastaBonuses + bySeat(2).redThreeBonus;
  assert.equal(team0, 450 + redPoints(0), "K 15 + Q 35 + clean canasta 300 + going out 100 + red threes");
  assert.equal(bySeat(1).handPenalty, -25, "A♠ (-20) + 5♣ (-5)");
  assert.equal(bySeat(3).handPenalty, -5, "black 3 at face value");
  assert.deepEqual(out.state!.teams.map((t) => t.score), [lines2.filter((l) => l.seat % 2 === 0).reduce((a, l) => a + l.total, 0), lines2.filter((l) => l.seat % 2 === 1).reduce((a, l) => a + l.total, 0)]);
  const sum = (team: number) => lines2.filter((l) => (l.seat % 2) === team).reduce((a, l) => a + l.total, 0);
  assert.equal(sum(0), out.state!.teams[0]!.score, "the per-seat lines add up to the team total");
  assert.equal(sum(1), out.state!.teams[1]!.score);
  // Team 1 holds only its penalties plus its red threes: -25 - 5 + reds.
  assert.equal(out.state!.teams[1]!.score, -30 + redPoints(1));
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

test("drawing from the stock draws one card, plus one replacement per red three", () => {
  const game = newGame();
  startTurn(game, 0);
  // Put a known card on top of the stock.
  game.stock.push(card("9♠", 1));
  const res = act(game, 0, { type: "draw-stock" });
  assert.equal(res.ok, true, res.error);
  // One non-red card: exactly one card gained, no red threes recorded.
  assert.equal(res.state!.seats[0]!.hand.some((c) => c.id === card("9♠", 1).id), true);
  assert.equal(res.state!.redThrees.length, game.redThrees.length);
  assert.equal(res.state!.stage, "mustMeldOrDiscard");

  // A red three under it: the player gets the next card instead, and the red
  // three is recorded for their team.
  const red = newGame();
  startTurn(red, 0);
  red.stock.push(card("9♠", 1)); // replacement for the red 3
  red.stock.push(card("3♦", 1)); // top card: a red 3
  const before = red.redThrees.length;
  const handBefore = red.seats[0]!.hand.length;
  const drew = act(red, 0, { type: "draw-stock" });
  assert.equal(drew.ok, true, drew.error);
  assert.equal(drew.state!.redThrees.length, before + 1);
  assert.equal(drew.state!.seats[0]!.hand.length, handBefore + 1, "one non-red card for the hand");
  const last = drew.state!.redThrees[drew.state!.redThrees.length - 1]!;
  assert.equal(drew.state!.seatTeams[last.seat], drew.state!.seatTeams[0], "the red three belongs to the drawing team");
});
