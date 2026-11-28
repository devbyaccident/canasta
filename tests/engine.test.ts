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

function meldTurn(hand: Card[]) {
  const game = newGame();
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
  assert.ok(res.state!.teams[0]!.score >= 500, `team 0 scored ${res.state!.teams[0]!.score}`);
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

test("closing canasta 200, clean canasta 300, extra mixed canasta 100", () => {
  // First canasta laid is "closing": 200 (300 if entirely real cards).
  assert.equal(canastaBonuses(defaultRules(), [meld7("K", true)]), 200);
  assert.equal(canastaBonuses(defaultRules(), [meld7("K")]), 300);
  // Later canastas: a clean one is still 300, a mixed one 100.
  assert.equal(canastaBonuses(defaultRules(), [meld7("K", true), meld7("9")]), 500);
  assert.equal(canastaBonuses(defaultRules(), [meld7("K"), meld7("9", true)]), 500);
  assert.equal(canastaBonuses(defaultRules(), [meld7("K", true), meld7("9", true)]), 300);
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
