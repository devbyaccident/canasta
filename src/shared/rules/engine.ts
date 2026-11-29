// Pure, serialisable Canasta state machine.
//
//   GameState + ClientAction → ActionResult
//
// The server treats this as authoritative; the client can run it for optimistic
// previews. Nothing here performs I/O or reads the clock.

import { takesRunCard } from "./run-slots.ts";
import {
  buildDeck,
  cardLabel,
  cardValue,
  compareCards,
  isBlackThree,
  isJoker,
  isRedThree,
  isWild,
  rng,
  shuffle,
  sortHand,
  rankPlural,
} from "../cards.ts";
import type {
  ActionResult,
  Card,
  ClientAction,
  GameState,
  GameRules,
  GameView,
  Meld,
  PlayerState,
  Rank,
  MeldShape,
  RoundScoreLine,
  Suit,
  TeamState,
} from "../types.ts";
import { clone, randomId } from "../util.ts";
import { meldPoints, scoreRound } from "./score.ts";
import { DEFAULT_RULES } from "./rules.ts";
import {
  boardThreshold,
  canastaTarget,
  isCanasta,
  isRunShape,
  runRankIndex,
  RUN_RANKS,
  runSpan,
  sortRun,
  validateAddToMeld,
  validateMeldShape,
  validateOpeningMeld,
} from "./validate.ts";

export { DEFAULT_RULES };
/**
 * Hard safety cap on consecutive red-3 replacement draws, to avoid a
 * pathological loop if the deck were ever malformed.
 */
const MAX_CONSECUTIVE_RED_THREES = 16;

function makeTeam(index: number): TeamState {
  return { index: index as TeamState["index"], melds: [], meldValue: 0, onBoard: false, score: 0 };
}

function makePlayer(seat: number, name: string): PlayerState {
  return { seat, name, hand: [], heldWilds: [], connected: true, disconnectedAt: null };
}

export interface NewGameOptions {
  names: string[];
  /** teams[i] is the list of seat numbers on team i. */
  teams: number[][];
  /** Room rules; anything omitted falls back to the house rules. */
  rules?: Partial<GameRules>;
  seed?: number;
  /** Test hook: pre-shuffled deck, top = last element. */
  deck?: Card[];
  /**
   * Test hook: card ids or ranks ("K♠", "JOKER") to drop into the first
   * seat's hand after dealing. Only aimable from the client in dev mode.
   */
  hands?: Record<number, string[]>;
}

export function seatTeamsFrom(teams: number[][], seatCount: number): number[] {
  return Array.from({ length: seatCount }, (_, seat) => {
    const i = teams.findIndex((t) => t.includes(seat));
    return i === -1 ? 0 : i;
  });
}

export function createGame(opts: NewGameOptions): GameState {
  const seatTeams = seatTeamsFrom(opts.teams, opts.names.length);
  const teamCount = Math.max(2, opts.teams.length);
  const game: GameState = {
    roundId: randomId(),
    phase: "playing",
    round: 1,
    rules: { ...DEFAULT_RULES, ...(opts.rules ?? {}) },
    seats: opts.names.map((n, i) => makePlayer(i, n)),
    teams: Array.from({ length: teamCount }, (_, i) => makeTeam(i)),
    seatTeams,
    stock: [],
    discard: [],
    discardSeats: [],
    pileTakenBy: null,
    redThrees: [],
    currentSeat: 0,
    stage: "mustDraw",
    drewFromStock: false,
    meldedThisTurn: false,
    firstTurn: true,
    wentOutSeat: null,
    scores: null,
    lastAction: null,
    log: [],
  };
  dealRound(game, opts.seed ?? Math.floor(Math.random() * 2 ** 31), opts.deck);
  if (opts.hands) applyHandOverrides(game, opts.hands);
  return game;
}

/**
 * Deal-specific hands for testing: each rank ("K♠") or id ("3D#2") named for a
 * seat is pulled from wherever it is (a hand, the stock or the pile) and given
 * to that seat. Unmatched ranks are skipped, so a typo cannot hang the loop.
 */
function applyHandOverrides(game: GameState, hands: Record<number, string[]>): void {
  const slots: Card[][] = [
    ...game.seats.map((p) => p?.hand ?? []),
    game.stock,
    game.discard,
  ];
  for (const [rawSeat, specs] of Object.entries(hands)) {
    const seat = game.seats[Number(rawSeat)];
    if (!seat) continue;
    for (const spec of specs) {
      // Specs arrive as the player sees them ("K♠"); rankSuitKey turns that
      // into plain letters so the possessive test below can match.
      const want = rankSuitKey(spec);
      for (const slot of slots) {
        const at = slot.findIndex(
          (c) => want === "JOKER" ? c.rank === "JOKER" : rankSuitKey(c.id.replace(/#.*$|b$/i, "")) === want,
        );
        if (at >= 0) {
          const [card] = slot.splice(at, 1);
          seat.hand.push(card!);
          break;
        }
      }
    }
    seat.hand = sortHand(seat.hand);
  }
}

/** A hand spec's plain key: "K♠", "KS" and "K S" all become "KS". */
function rankSuitKey(text: string): string {
  const t = text.toUpperCase().replace(/★/g, "JOKER");
  return t
    .replace(/♠/g, "S")
    .replace(/♥/g, "H")
    .replace(/♦/g, "D")
    .replace(/♣/g, "C")
    .replace(/[^A-Z0-9]/g, "");
}

function dealRound(game: GameState, seed: number, deck?: Card[]): void {
  const players = game.seats.filter((p): p is PlayerState => p !== null);
  let cards = deck ? deck.slice() : shuffle(buildDeck(game.rules.decks), rng(seed));

  for (const p of players) {
    p.hand = [];
    p.heldWilds = [];
  }
  for (const t of game.teams) {
    t.melds = [];
    t.meldValue = 0;
  }
  game.redThrees = [];
  game.wentOutSeat = null;
  game.scores = null;

  for (let i = 0; i < game.rules.handSize; i++) {
    for (const p of players) {
      const c = cards.pop();
      if (!c) break;
      p.hand.push(c);
    }
  }

  // Red 3s dealt into hands stay there, like any other card: the player
  // reveals and scores them on their own turn once the team is on the board.
  for (const p of players) {
    p.hand = sortHand(p.hand);
  }

  // First card of the discard pile. It sits there like any card: a red 3 on
  // top can be claimed and played, so it is not revealed. A wild is put back
  // and the stock reshuffled: a 2 or joker on the pile could never be taken,
  // and it would block the first draw.
  let reshuffles = 0;
  while (true) {
    const first = cards.pop();
    if (!first) break;
    // A deck of nothing but wilds cannot happen in a real deck; the guard
    // keeps a bad dev deal from looping.
    if (isWild(first) && reshuffles++ < 200) {
      cards = shuffle([first, ...cards]);
      continue;
    }
    game.discard = [first];
    game.discardSeats = [-1];
    break;
  }

  game.stock = cards;
  game.currentSeat = 0;
  game.stage = "mustDraw";
  game.drewFromStock = false;
  game.meldedThisTurn = false;
  game.firstTurn = true;
  game.lastAction = `Round ${game.round} dealt.`;
  appendLog(game, game.lastAction);
}

// ---------------------------------------------------------------------------
// Turn helpers
// ---------------------------------------------------------------------------

function teamOf(game: GameState, seat: number): TeamState {
  return game.teams[game.seatTeams[seat] ?? 0]!;
}

function nextSeat(game: GameState): number {
  const count = game.seats.length;
  let n = game.currentSeat;
  for (let i = 0; i < count; i++) {
    n = (n + 1) % count;
    // A bot is always "present" even though it has no connection.
    const seat = game.seats[n];
    if (seat && (seat.connected || seat.isBot)) return n;
  }
  return (game.currentSeat + 1) % count;
}

/** Keep saves small: older lines drop off the front of the log. */
export const MAX_LOG = 200;

/** Record one event for the log sheet (lastAction stays the single-line bar). */
function appendLog(game: GameState, text: string): void {
  game.log.push({ round: game.round, text });
  if (game.log.length > MAX_LOG) game.log.splice(0, game.log.length - MAX_LOG);
}

function endTurn(game: GameState, lastAction: string): void {
  game.drewFromStock = false;
  game.meldedThisTurn = false;
  game.firstTurn = false;
  game.stage = "mustDraw";
  game.currentSeat = nextSeat(game);
  game.lastAction = lastAction;
  appendLog(game, lastAction);
  // "Taken by X" is only worth showing while X still holds the turn.
  if (game.pileTakenBy !== null && game.currentSeat !== game.pileTakenBy) {
    game.pileTakenBy = null;
    delete game.pileClaimed;
  }
}

export function pileBlockedByBlackThree(game: GameState): boolean {
  const top = game.discard[game.discard.length - 1];
  return !!top && isBlackThree(top);
}

/**
 * The discard pile may be claimed on any turn (not just the first) provided no
 * black 3 sits on top and the top card can actually be laid by this player
 * this turn — into a set or a run, and reaching the team's opening total when
 * it is not on the board yet. The pile only comes into the hand once that lay
 * is made; until then it stays on the table.
 */
export function canPickUpDiscard(game: GameState, seat: number): boolean {
  if (game.phase !== "playing") return false;
  if (game.currentSeat !== seat) return false;
  // The probe turns the turn to the lay stage as a claim would, so accept the
  // stage a claim leaves behind as well as the one it is made from.
  if (game.stage !== "mustDraw" && !(game.stage === "mustMeldOrDiscard" && game.pileTakenBy === seat)) return false;
  if (game.discard.length === 0) return false;
  if (pileBlockedByBlackThree(game)) return false;
  const top = game.discard[game.discard.length - 1]!;
  // Dry-run the claim on a copy: the lay is accepted only if the engine itself
  // would accept it, so the opening total and every shape rule are included.
  const probe = clone(game);
  probe.pileTakenBy = seat;
  probe.pileClaimed = probe.discard.slice();
  probe.stage = "mustMeldOrDiscard";
  return topCardLays(probe, seat, top).length > 0;
}

/** The card that must be played for a pending pile claim, if any. */
export function claimedTopCard(game: GameState): Card | null {
  if (game.pileTakenBy === null) return null;
  return game.discard[game.discard.length - 1] ?? null;
}

/**
 * The size of this seat's hand once an unpaid pile claim is settled. The
 * claimed top card is in `discard`, not `hand`, but it is owed: the claim
 * cannot be dropped without discarding, and discarding it is playing it. So it
 * counts as held when asking "is this the last card?"
 */
function handWithoutClaim(game: GameState, seat: number): number {
  const player = game.seats[seat];
  if (!player) return 0;
  const owed = game.pileTakenBy === seat && claimedTopCard(game) !== null;
  return player.hand.length + (owed ? 1 : 0);
}

/**
 * Lays of `top` this seat could make right now, with `top` already in hand as
 * the claim leaves it. A claimed top that only extends an existing meld is
 * left out: the pile's cards have to be laid with the top card, not by
 * adding it to the table on its own.
 *
 * Each action is dry-run through the real engine, so whatever this returns
 * the server will accept. The client asks the same question to decide what to
 * offer the player, so the button and the rules cannot drift apart.
 */
export function topCardLays(game: GameState, seat: number, top: Card): ClientAction[] {
  const player = game.seats[seat];
  if (!player) return [];
  const hand = player.hand.filter((c) => c.id !== top.id);
  const team = teamOf(game, seat);
  const wildOrders = [
    hand.filter(isWild).sort(compareCards),
    hand.filter(isWild).sort((a, b) => Number(isJoker(b)) - Number(isJoker(a)) || compareCards(a, b)),
  ];
  const out: ClientAction[] = [];
  const matched = (cards: Card[]): boolean => cards.length >= 3 && cards.some((c) => c.id === top.id);
  // A red 3 on top is never in a play: the player takes the pile by playing it
  // once the team is on the board, which is the only way to play it.
  if (isRedThree(top)) {
    if (!team.onBoard) return [];
    return [{ type: "draw-discard" }];
  }
  if (!isWild(top) && top.rank !== "3") {
    const naturals = hand.filter((c) => !isWild(c) && c.rank === top.rank);
    const existing = team.melds.find((m) => !isRunShape(m.shape) && m.rank === top.rank && !m.locked);
    // Naturals first, then wilds: the engine wants naturals before wilds in a
    // lay, and the first natural after the top is the top card's own set, so
    // the shortest working lay is found first.
    const mine = naturals.slice().sort(compareCards);
    for (const order of wildOrders) {
      for (let n = 1; n <= mine.length; n++) {
        for (let w = 0; w <= order.length; w++) {
          const cards = [top, ...mine.slice(0, n), ...order.slice(0, w)];
          out.push({ type: "meld", meldId: existing?.id ?? null, rank: top.rank, cardIds: cards.map((c) => c.id) });
        }
      }
    }
  }
  // Runs: every stretch of one suit (with or without wilds) that holds the top.
  const naturals = [...hand.filter((c) => !isWild(c) && c.rank !== "3"), ...(isWild(top) ? [] : [top])];
  const wilds = hand.filter(isWild);
  for (const run of runCandidates(game, naturals, wilds)) {
    if (!run.cards.some((c) => c.id === top.id)) continue;
    if (!matched(run.cards)) continue;
    out.push({
      type: "meld",
      meldId: null,
      rank: run.rank,
      cardIds: run.cards.map((c) => c.id),
      shape: "run",
      startSuit: run.startSuit,
    });
  }
  // A wild on top may make a new set of any rank a natural in hand covers.
  if (isWild(top)) {
    const ranks = new Set(hand.filter((c) => !isWild(c) && c.rank !== "3").map((c) => c.rank));
    for (const rank of ranks) {
      const same = hand.filter((c) => !isWild(c) && c.rank === rank);
      const existing = team.melds.find((m) => !isRunShape(m.shape) && m.rank === rank && !m.locked);
      for (let n = 1; n <= same.length; n++) {
        for (const order of wildOrders) {
          const plain = order.filter((c) => c.id !== top.id);
          for (let w = 0; w <= plain.length; w++) {
            const cards = [top, ...same.slice(0, n), ...plain.slice(0, w)];
            if (!matched(cards)) continue;
            out.push({ type: "meld", meldId: existing?.id ?? null, rank, cardIds: cards.map((c) => c.id) });
          }
        }
      }
    }
  }
  const accepted = out
    .filter((action) => {
      const copy = structuredClone(game);
      // The real claim happens before the draw, when the turn is still waiting
      // for it; the stage a claim leaves behind is the same either way.
      copy.stage = "mustMeldOrDiscard";
      copy.pileTakenBy = null;
      delete copy.pileClaimed;
      const seatCards = copy.seats[seat]!.hand;
      if (!seatCards.some((c) => c.id === top.id)) seatCards.push(top);
      return applyAction(copy, seat, action).ok;
    });
  // Once the top is played, a red 3 among the cards that come over is played
  // for its 100 there and then: it is never held in hand for later.
  const row = game.discard.length > 0 ? game.discard : [top];
  const under = row.slice(0, -1).filter(isRedThree);
  for (const action of accepted.slice()) {
    const mine = under.filter((c) => !(action.type === "meld" && action.cardIds.includes(c.id)));
    for (const red of mine) accepted.push({ type: "play-red-three", cardId: red.id });
  }
  // The same lay can be reached by more than one search path; offer it once.
  const seen = new Set<string>();
  return accepted.filter((action) => {
    const key = JSON.stringify(action);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * How many cards come with the pile once its top card is played, for the
 * wording the table shows ("Play the Ace of spades and take 6 cards").
 */
export function pileTakeCount(game: GameState): number {
  return Math.max(0, game.discard.length - 1);
}

/** The text of the first lay of `top` this seat could make, or null. */
export function topCardLayError(game: GameState, seat: number): string | null {
  const top = game.discard[game.discard.length - 1];
  if (!top) return "The discard pile is empty.";
  const lays = topCardLays(game, seat, top);
  if (lays.length > 0) return null;
  const team = teamOf(game, seat);
  if (isRedThree(top)) {
    return `Taking the pile needs your team on the board, since ${cardLabel(top)} is only played once it is. You cannot take it, so draw from the stock.`;
  }
  if (!team.onBoard) {
    return `Taking the pile needs a play with ${cardLabel(top)} that puts a total of ${boardThreshold(game.rules, team.score)} points on your table. You cannot make one, so draw from the stock.`;
  }
  return `Taking the pile needs a set or run that includes ${cardLabel(top)}. You cannot make one, so draw from the stock.`;
}

/** True if the seat can place `top` in a meld, now or after a pickup. */
export function canUseTopCard(game: GameState, seat: number, top: Card): boolean {
  if (isWild(top)) return true;
  if (top.rank === "3") return false;
  const team = game.teams[game.seatTeams[seat] ?? 0]!;
  if (team.melds.some((m) => !isRunShape(m.shape) && m.rank === top.rank)) return true;
  if (team.melds.some((m) => takesRunCard(m, top))) return true;
  const player = game.seats[seat];
  if (!player) return false;
  // One matching natural in hand is enough to take the pile: the lay it helps
  // make only has to be more naturals than wilds.
  return countRank(player.hand, top.rank) >= 1;
}

/** Natural cards of `rank` plus the wilds available to pair with them. */
export function countRank(cards: Card[], rank: Rank): number {
  return cards.filter((c) => !isWild(c) && c.rank === rank).length;
}

export function hasWilds(cards: Card[]): boolean {
  return cards.some(isWild);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export function applyAction(input: GameState, seat: number, action: ClientAction): ActionResult {
  const game = clone(input);
  const err = runAction(game, seat, action);
  if (err) return { ok: false, error: err };
  // The caller's object must stay untouched, even if a helper mutated it.
  assertUnchanged(input, game);
  return { ok: true, state: game };
}

/**
 * Development guard: the engine is a pure state machine, so the value passed to
 * `applyAction` must never change. A bot or UI that dry-runs moves therefore
 * cannot corrupt the live game.
 */
function assertUnchanged(before: GameState, after: GameState): void {
  const snapshot = structuredClone(before);
  if (JSON.stringify(snapshot) !== JSON.stringify(before)) {
    throw new Error(
      `engine bug: applyAction mutated its input (${describeDrift(snapshot, after)})`,
    );
  }
}

function describeDrift(before: GameState, after: GameState): string {
  const a = before.seats.map((s) => (s ? s.hand.map((c) => c.id).join(",") : "-"));
  const b = after.seats.map((s) => (s ? s.hand.map((c) => c.id).join(",") : "-"));
  return `hand ${a.join(" | ")} -> ${b.join(" | ")}`;
}

function runAction(game: GameState, seat: number, action: ClientAction): string | null {
  if (game.phase !== "playing") return "The round is not in progress.";
  if (game.currentSeat !== seat) return "It is not your turn.";
  const player = game.seats[seat];
  if (!player) return "Unknown seat.";

  switch (action.type) {
    case "draw-stock":
      return drawStock(game, seat);
    case "draw-discard":
      return drawDiscard(game, seat);
    case "meld": {
      // One lay or several: the first entry is the action itself, the rest
      // follow in order. The first refusal ends the action: every lay already
      // staged goes back off the table, so a list is all or nothing.
      const lays = [{ meldId: action.meldId, rank: action.rank, cardIds: action.cardIds, shape: action.shape, startSuit: action.startSuit, wildSlots: action.wildSlots }, ...(action.lays ?? [])];
      const team = teamOf(game, seat);
      const before = team.melds.slice();
      const beforeValue = team.meldValue;
      const beforeOnBoard = team.onBoard;
      const beforeClaim = game.pileTakenBy;
      const beforeRow = game.pileClaimed ? game.pileClaimed.slice() : null;
      const fail = (msg: string): string => {
        team.melds = before;
        team.meldValue = beforeValue;
        team.onBoard = beforeOnBoard;
        game.pileTakenBy = beforeClaim;
        game.pileClaimed = beforeRow;
        return msg;
      };
      for (const [i, lay] of lays.entries()) {
        if (!Array.isArray(lay.cardIds)) {
          return fail("That play has no cards.");
        }
        const err = placeMeld(game, seat, lay.meldId, lay.rank, lay.cardIds, {
          shape: lay.shape,
          startSuit: lay.startSuit,
          wildSlots: lay.wildSlots,
        });
        // A refusal puts the cards back on the table's list and, if a claimed
        // pile was settled and then rolled back, restores its claim as well.
        if (err) return fail(err);
        // A lay can end the round (going out); stop there.
        if (game.phase !== "playing") break;
      }
      // The opening is judged on the whole table the action leaves, so the
      // plays of a turn can reach the minimum together however many there
      // are (a lone play is a list of one). `deferOpening` is the plan
      // search's way of laying the first play of a list it is still building.
      if (game.phase === "playing" && !(action as MeldAction).deferOpening) {
        const short = openingShortfall(game, team);
        if (short) return fail(short);
      }
      return null;
    }
    case "discard":
      return doDiscard(game, seat, action.cardId);
    case "play-red-three":
      return playRedThree(game, seat, action.cardId);
    case "go-out":
      return goOut(game, seat);
    case "pass":
      return passTurn(game, seat);
    case "take-wild":
      return takeWild(game, seat, action.meldId, action.wildId, action.cardId);
  }
}

function drawStock(game: GameState, seat: number): string | null {
  if (game.stage !== "mustDraw") return "You have already drawn this turn.";
  if (game.stock.length === 0) return "The stock is empty.";
  const player = game.seats[seat]!;

  // A drawn red 3 stays in hand: the player scores it themselves with
  // "play red 3" once the team is on the board.
  const drawn = game.stock.pop();
  if (drawn) player.hand.push(drawn);
  player.hand = sortHand(player.hand);
  game.stage = "mustMeldOrDiscard";
  game.drewFromStock = true;
  game.lastAction = `Seat ${seat + 1} drew from the stock.`;
  appendLog(game, game.lastAction);

  if (game.stock.length === 0) {
    endRoundWithoutGoingOut(game);
  }
  return null;
}

/**
 * Play a red 3 from the hand: 100 for the team, then a replacement from the
 * stock straight away. It is a play of its own, not a set or a run, so the
 * player can still play cards and discard afterwards. Only once the team is on
 * the board, when it is the player's turn: the 100 never opens a team.
 */
function playRedThree(game: GameState, seat: number, cardId: string): string | null {
  const player = game.seats[seat]!;
  // The red 3 is either in hand or the top of a pile this seat claimed. A
  // claim is settled by playing that card: the pile's cards come along with it.
  let card = player.hand.find((c) => c.id === cardId);
  const pileTop = game.pileTakenBy === seat ? game.discard[game.discard.length - 1] : undefined;
  const fromPile = !card && pileTop?.id === cardId;
  if (!card && fromPile) card = pileTop;
  if (!card) return "That card is not in your hand.";
  if (!isRedThree(card)) return "Only red threes are scored like that.";
  // The stage already says it is this seat's turn: either still to draw (the
  // 3 is the claimed pile's top, or a card played from a hand) or after a draw.
  if (game.stage !== "mustDraw" && game.stage !== "mustMeldOrDiscard") {
    return "You cannot play a red three now.";
  }
  if (!teamOf(game, seat).onBoard) {
    return "Your team has to be on the board before a red three can be played.";
  }
  if (fromPile) {
    const rest = takeClaimedPile(game, seat);
    player.hand = player.hand.filter((c) => c.id !== card!.id);
    game.lastAction = rest.length > 0
      ? `Seat ${seat + 1} played ${cardLabel(card)} and took the rest of the pile (${rest.length} card${rest.length === 1 ? "" : "s"}).`
      : `Seat ${seat + 1} played ${cardLabel(card)} from the pile.`;
  } else {
    player.hand = player.hand.filter((c) => c.id !== card!.id);
    game.lastAction = `Seat ${seat + 1} played ${cardLabel(card)} (100).`;
  }
  // The list is what the round scores, keyed to the team through seatTeams.
  game.redThrees.push({ seat, card });
  // The replacement is immediate. A red 3 among them is the player's to play
  // too, so it stays in the hand rather than scoring itself.
  const drawn = game.stock.pop();
  if (drawn) {
    player.hand = sortHand([...player.hand, drawn]);
    game.lastAction += " Drew a replacement.";
  }
  appendLog(game, game.lastAction);
  if (game.stock.length === 0) endRoundWithoutGoingOut(game);
  return null;
}

function drawDiscard(game: GameState, seat: number): string | null {
  if (game.stage !== "mustDraw") return "You have already drawn this turn.";
  if (game.discard.length === 0) return "The discard pile is empty.";
  if (pileBlockedByBlackThree(game)) {
    return "A black three is on top; the pile cannot be taken.";
  }
  const top = game.discard[game.discard.length - 1]!;
  const refusal = topCardLayError(game, seat);
  if (refusal) return refusal;
  // Claim, do not sweep: the pile stays on the table until the top card is
  // laid with it. Only then do the cards under it come into the hand.
  const size = game.discard.length;
  game.pileTakenBy = seat;
  game.pileClaimed = game.discard.slice();
  game.stage = "mustMeldOrDiscard";
  game.drewFromStock = false;
  game.lastAction = `Seat ${seat + 1} claimed the discard pile — play ${cardLabel(top)} to take ${size === 1 ? "it" : "the rest of it"}.`;
  appendLog(game, game.lastAction);
  return null;
}

/**
 * The cards under a claimed top card, handed over once that top card has been
 * laid. Returns them, and empties both the pile and the claim.
 */
function takeClaimedPile(game: GameState, seat: number): Card[] {
  // Every card but the top of the row the seat claimed. Laying the top takes
  // it off the table's list before this runs, so the row comes from the claim
  // rather than from `discard` as it now stands.
  const row = game.pileClaimed ?? game.discard;
  const rest: Card[] = [];
  for (let i = 0; i < row.length - 1; i++) rest.push(row[i]!);
  const player = game.seats[seat]!;
  if (rest.length > 0) player.hand = [...player.hand, ...rest];
  game.discard = [];
  game.discardSeats = [];
  game.pileTakenBy = null;
  delete game.pileClaimed;
  return rest;
}

/**
 * Why a team still short of its opening minimum cannot be on the board yet, in
 * the words the player reads; null once the table is enough (or the team
 * opened). A claimed pile pays for itself, so it is never short.
 */
function openingShortfall(game: GameState, team: TeamState): string | null {
  if (team.onBoard || game.pileTakenBy !== null) return null;
  const need = boardThreshold(game.rules, team.score);
  if (team.meldValue >= need) return null;
  const band = team.score >= 1500 ? "from 1500 points" : team.score >= 1000 ? "from 1000 points" : "under 1000 points";
  return `Your team needs ${need} points on the table to get on the board, the minimum ${band} (that turn would reach ${team.meldValue}). Play more cards this turn, or put several sets or runs out at once.`;
}

function placeMeld(
  game: GameState,
  seat: number,
  meldId: string | null,
  rank: Rank,
  cardIds: string[],
  form: { shape?: MeldShape; startSuit?: Suit; wildSlots?: Record<string, Rank> } = {},
): string | null {
  if (game.stage !== "mustMeldOrDiscard") return "Draw a card first.";
  if (cardIds.length === 0) return "Select at least one card.";
  // A run's rank is its lowest card, which may be a 3; the shape rules then
  // decide whether threes are allowed at all.
  if (rank === "JOKER") return "Jokers are wild: they join a play, but never set its rank.";
  if (form.shape !== "run" && meldId === null && rank === "3") {
    return "Threes never join a set or a run: a red 3 is played on its own, and a black 3 is only discarded.";
  }
  const player = game.seats[seat]!;
  const team = teamOf(game, seat);

  // A claimed pile's top card is not in the hand yet: the claim is settled by
  // this lay. Seat that card in hand for the checks, keeping the pile as it
  // was, so any refusal can put the table back exactly as it found it.
  const pileTop = game.pileTakenBy === seat ? game.discard[game.discard.length - 1] : undefined;
  const pileBackup: Card[] = game.discard.slice();
  const pileSeats: number[] = game.discardSeats.slice();
  const claimBackup = game.pileClaimed ? game.pileClaimed.slice() : null;
  let claimTop: Card | undefined;
  if (pileTop && cardIds.includes(pileTop.id)) {
    const kept: Card[] = [];
    for (let i = 0; i < game.discard.length - 1; i++) kept.push(game.discard[i]!);
    game.discard = kept;
    game.discardSeats = game.discardSeats.slice(0, game.discard.length);
    game.seats[seat]!.hand = [...game.seats[seat]!.hand, pileTop];
    claimTop = pileTop;
  }
  // Cards taken from under the claimed top. The go-out check after the sweep
  // hands them back with the claim intact.
  let swept: Card[] = [];
  const restorePile = (): void => {
    if (claimTop) game.seats[seat]!.hand = game.seats[seat]!.hand.filter((c) => c !== claimTop);
    if (swept.length > 0) {
      game.seats[seat]!.hand = game.seats[seat]!.hand.filter((c) => !swept.includes(c));
      swept = [];
    }
    game.discard = pileBackup;
    game.discardSeats = pileSeats;
    game.pileTakenBy = seat;
    game.pileClaimed = claimBackup;
  };

  const seen = new Set<string>();
  const cards: Card[] = [];
  const refuse = (msg: string): string => {
    restorePile();
    return msg;
  };
  for (const id of cardIds) {
    if (seen.has(id)) return refuse("Duplicate card selected.");
    seen.add(id);
    const c = player.hand.find((h) => h?.id === id);
    if (!c) return refuse("That card is not in your hand.");
    cards.push(c);
  }
  if (!cards.some((c) => !isWild(c))) return refuse("A play needs at least one natural card.");
  if (cards.some(isJoker) && cards.length === 1) return refuse("Jokers are wild.");
  const existingMeld = meldId === null ? null : team.melds.find((m) => m.id === meldId);
  // Adding to an existing meld keeps its shape whatever the client labels it;
  // a new meld is whatever shape the client asked for.
  const shape: MeldShape = existingMeld
    ? isRunShape(existingMeld.shape) ? "run" : "set"
    : form.shape === "run" ? "run" : "set";
  if (meldId === null) {
    if (shape === "set") {
      if (cards.some((c) => !isWild(c) && c.rank !== rank)) return `A set of ${rankPlural(rank)} can only hold ${rankPlural(rank)} and wilds.`;
      const already = team.melds.some((m) => !isRunShape(m.shape) && m.rank === rank);
      if (already) return `Your team already has a play of ${rankPlural(rank)}; add to it instead.`;
    } else {
      const naturals = cards.filter((c) => !isWild(c));
      if (form.startSuit && naturals.some((c) => c.suit !== form.startSuit)) {
        return "A run is all one suit.";
      }
      const already = team.melds.some(
        (m) => isRunShape(m.shape) && runKey(m.cards) === runKey(cards),
      );
      if (already) return "Your team already has that run on the table.";
    }
    const slots = shape === "run" && form.wildSlots && Object.keys(form.wildSlots).length > 0 ? form.wildSlots : undefined;
    const shapeErr = validateMeldShape(game.rules, rank, cards, shape === "run" ? { startSuit: form.startSuit, wildSlots: slots } : undefined);
    if (shapeErr) return refuse(shapeErr);
  } else {
    if (!existingMeld) return "That play is not on your team's table.";
    if (existingMeld.locked) return "That canasta is closed.";
    if (!isRunShape(existingMeld.shape) && existingMeld.rank !== rank) return `That play is ${existingMeld.rank}s.`;
    const addSlots = form.wildSlots && Object.keys(form.wildSlots).length > 0 ? form.wildSlots : undefined;
    const addErr = validateAddToMeld(game.rules, existingMeld, cards, addSlots);
    if (addErr) return addErr;
  }

  // Every check below inspects the table as it would be *after* this move, so
  // stage the cards first and roll everything back on refusal. A refusal must
  // leave the table exactly as it found it: a new lay off, an added-to lay
  // back to its old cards, and the opening total untouched.
  const previousMeldValue = team.meldValue;
  const previousOnBoard = team.onBoard;
  const previousCards = existingMeld ? existingMeld.cards : null;
  const previousCanasta = existingMeld ? existingMeld.canasta : false;
  const previousLocked = existingMeld ? existingMeld.locked : false;
  const previousSlots = existingMeld?.wildSlots;
  if (meldId === null) {
    const startSuit = shape === "run" ? (form.startSuit ?? (cards.find((c) => !isWild(c))!.suit as Suit)) : undefined;
    const slots = shape === "run" && form.wildSlots && Object.keys(form.wildSlots).length > 0 ? form.wildSlots : undefined;
    const staged: Meld = {
      id: randomId(),
      rank,
      shape,
      ...(startSuit ? { startSuit } : {}),
      ...(slots ? { wildSlots: slots } : {}),
      cards: shape === "run" ? sortRun(cards, slots) : sortMeld(cards),
      canasta: isCanasta(game.rules, { cards, shape }),
      locked: isCanasta(game.rules, { cards, shape }),
      closed: true,
    };
    team.melds.push(staged);
  } else {
    const meld = existingMeld!;
    if (isRunShape(meld.shape) && form.wildSlots && Object.keys(form.wildSlots).length > 0) {
      meld.wildSlots = { ...(meld.wildSlots ?? {}), ...form.wildSlots };
    }
    meld.cards = isRunShape(meld.shape)
      ? sortRun([...meld.cards, ...cards], meld.wildSlots)
      : sortMeld([...meld.cards, ...cards]);
    meld.canasta = isCanasta(game.rules, meld);
    if (meld.canasta) meld.locked = true;
  }
  team.meldValue = meldPoints(team.melds);
  const rollback = (): string => {
    restorePile();
    if (meldId === null) team.melds.pop();
    else if (existingMeld) {
      existingMeld.cards = previousCards!;
      existingMeld.canasta = previousCanasta;
      existingMeld.locked = previousLocked;
      if (previousSlots) existingMeld.wildSlots = previousSlots;
      else delete existingMeld.wildSlots;
    }
    team.meldValue = previousMeldValue;
    team.onBoard = previousOnBoard;
    return "";
  };

  // Before the team is on the board, everything it has laid down so far must
  // add up to its threshold. Checked once the whole meld is staged so several
  // melds can be laid in the same turn to reach it.
  // The opening is judged by `runAction` on the whole table the action leaves,
  // so a team can open with several plays at once (a lone play is a list of
  // one). A claimed pile is settled by this lay: taking the pile puts the team
  // on the board, so the pile is what pays the opening (see drawDiscard).
  if (pileTop && game.pileTakenBy === seat) {
    team.onBoard = true;
  }

  if (team.meldValue >= boardThreshold(game.rules, team.score)) team.onBoard = true;

  // A claimed pile comes into the hand once the top card is laid with it: the
  // top card has left the pile for the meld, and everything under it follows
  // the lay into the hand.
  if (claimTop && cards.some((c) => c.id === claimTop.id)) {
    swept = takeClaimedPile(game, seat);
    if (swept.length > 0) {
      game.lastAction = `Seat ${seat + 1} played ${cardLabel(claimTop)} and took the rest of the pile (${swept.length} card${swept.length === 1 ? "" : "s"}).`;
      appendLog(game, game.lastAction);
    }
  }

  // Laying the last card goes out — but only if the team has (or this lay
  // just made) a canasta; otherwise there would be nothing to discard, and the
  // player would be left holding no cards at all. The canasta test comes
  // before the hand is touched; the rest of the go-out runs against a hand
  // that already holds the reduction, and a refusal puts everything back.
  if (player.hand.length === cards.length && cards.every((c) => player.hand.some((h) => h.id === c.id))) {
    if (!team.melds.some((m) => m.canasta)) {
      rollback();
      return "Your team needs at least one canasta of 7 cards to go out.";
    }
    const kept = player.hand.slice();
    const keptThisTurn = game.meldedThisTurn;
    const keptAction = game.lastAction;
    for (const c of cards) player.hand = player.hand.filter((h) => h.id !== c.id);
    game.meldedThisTurn = true;
    const outErr = goOut(game, seat);
    if (outErr !== null) {
      player.hand = kept;
      game.meldedThisTurn = keptThisTurn;
      game.lastAction = keptAction;
      rollback();
      return outErr;
    }
    game.lastAction =
      shape === "run"
        ? `Seat ${seat + 1} played ${cards.length} card${cards.length === 1 ? "" : "s"} as a run.`
        : `Seat ${seat + 1} played ${cards.length} card${cards.length === 1 ? "" : "s"} as ${rank}s.`;
    return null;
  }

  for (const c of cards) {
    player.hand = player.hand.filter((h) => h.id !== c.id);
  }
  game.meldedThisTurn = true;
  game.lastAction =
    shape === "run"
      ? `Seat ${seat + 1} played ${cards.length} card${cards.length === 1 ? "" : "s"} as a run.`
      : `Seat ${seat + 1} played ${cards.length} card${cards.length === 1 ? "" : "s"} as ${rank}s.`;
  return null;
}

function sortMeld(cards: Card[]): Card[] {
  const naturals = cards.filter((c) => !isWild(c)).sort(compareCards);
  const wilds = cards.filter(isWild).sort(compareCards);
  return [...naturals, ...wilds];
}

/** A run's identity: its suit and ranks, so two copies are not "the same run". */
function runKey(cards: Card[]): string {
  const span = runSpan(cards);
  return span ? `${cards.find((c) => !isWild(c))?.suit}:${span.low}-${span.high}` : "";
}

/**
 * A legal move for this seat, verified by dry-running it on a copy of the game
 * so the real rules (opening total, wild limits, go-out requirements) decide.
 * `meld` returns the highest-scoring meld available; `discard` returns the
 * cheapest card that may legally be discarded. Returns null when none exists.
 * Shared by the UI's "Best move" button and the bot.
 *
 * A client only has a redacted view, so pass `gameFromView(view, hand, seat)`
 * when there is no full `GameState`: the rules that decide a move (team melds,
 * opening total, wild limits) all live in the view.
 */
export function gameFromView(view: GameView, hand: Card[], seat: number): GameState {
  const teams = Math.max(view.melds.length, view.seatTeams.length);
  // A claimed pile's top card is not in the hand yet, but the player may play
  // it as if it were: the engine seats it in the hand for the checks and takes
  // it back off a refused play. So put it in the hand here as well, or a view
  // built from a live claim could not dry-run the play the server accepts.
  const handNow = view.pileTakenBy === seat && view.discardTop && !hand.some((c) => c.id === view.discardTop!.id)
    ? [...hand, view.discardTop]
    : hand;
  return {
    roundId: view.roundId,
    phase: "playing",
    round: view.round,
    rules: view.rules ?? DEFAULT_RULES,
    seats: view.seatCounts.map((_: number, i: number) => (i === seat ? { seat, name: "", hand: handNow, heldWilds: [], connected: true, disconnectedAt: null } : null)),
    teams: Array.from({ length: teams }, (_, i) => ({
      index: i,
      melds: (view.melds[i] ?? []).map((m) => ({ ...m, closed: true })),
      meldValue: view.meldValues[i] ?? 0,
      onBoard: view.onBoard[i] ?? false,
      score: view.teamScores[i] ?? 0,
    })),
    stock: [],
    discard: view.discardTop ? [view.discardTop] : [],
    discardSeats: view.discardTop ? [view.discards?.[view.discards.length - 1]?.seat ?? -1] : [],
    pileTakenBy: null,
    redThrees: [],
    currentSeat: seat,
    stage: "mustMeldOrDiscard",
    drewFromStock: true,
    meldedThisTurn: false,
    seatTeams: view.seatTeams,
    firstTurn: view.firstTurn,
    lastAction: "",
    log: [],
    wentOutSeat: null,
    pendingDrawn: null,
  } as unknown as GameState;
}

/**
 * Wild swaps this seat could make right now: each unlocked meld with a wild,
 * and the card that pays for it (the meld's rank, or a run's hole). The engine
 * still decides whether each swap is legal.
 */
export function wildSwaps(game: GameState, seat: number): Array<{ meldId: string; wildId: string; cardId: string }> {
  const player = game.seats[seat];
  if (!player) return [];
  const out: Array<{ meldId: string; wildId: string; cardId: string }> = [];
  for (const team of game.teams) {
    for (const meld of team.melds) {
      if (meld.canasta || meld.locked) continue;
      const run = isRunShape(meld.shape);
      const span = run ? runSpan(meld.cards) : null;
      const wilds = meld.cards.filter(isWild);
      const suit = meld.startSuit ?? meld.cards.find((c) => !isWild(c))?.suit;
      wilds.forEach((wild, i) => {
        const owed: Rank | undefined = run ? span?.wildRanks[i] : meld.rank;
        if (!owed) return;
        const pay = player.hand.find(
          (h) => !isWild(h) && h.rank === owed && (!run || h.suit === suit),
        );
        if (!pay) return;
        const probe = applyAction(structuredClone(game), seat, {
          type: "take-wild", meldId: meld.id, wildId: wild.id, cardId: pay.id,
        });
        if (probe.ok) out.push({ meldId: meld.id, wildId: wild.id, cardId: pay.id });
      });
    }
  }
  return out;
}

/**
 * Runs the hand could lay: for each suit, the longest stretch of consecutive
 * ranks, offered as its whole prefix and then shorter ones. A wild in hand is
 * only worthwhile when it fills a gap, so it is tried once per skipped rank.
 */
export function runCandidates(
  game: GameState,
  naturals: Card[],
  wildPool: Card[] = [],
): Array<{ rank: Rank; meldId: string | null; cards: Card[]; score: number; shape: MeldShape; startSuit: Suit }> {
  const out: Array<{ rank: Rank; meldId: string | null; cards: Card[]; score: number; shape: MeldShape; startSuit: Suit }> = [];
  const wilds = wildPool.slice().sort(compareCards);
  for (const suit of ["S", "H", "D", "C"] as Suit[]) {
    const byRank = new Map<number, Card>();
    for (const card of naturals) {
      if (card.suit !== suit) continue;
      const i = runRankIndex(card.rank);
      if (i < 0) continue;
      if (!byRank.has(i)) byRank.set(i, card);
    }
    const idx = [...byRank.keys()].sort((a, b) => a - b);
    if (idx.length < 3) continue;
    // Every maximal stretch: a missing rank ends a run unless a wild fills it.
    let start = 0;
    while (start < idx.length) {
      let end = start;
      while (end + 1 < idx.length && idx[end + 1]! - idx[end]! <= 2) end++;
      const span = idx.slice(start, end + 1);
      const gaps = span.length ? span[span.length - 1]! - span[0]! + 1 - span.length : 0;
      if (gaps <= wilds.length) {
        for (let n = span.length; n >= 3; n--) {
          const ranks = span.slice(0, n);
          const gapRanks: number[] = [];
          for (let i = ranks[0]!; i <= ranks[ranks.length - 1]!; i++) {
            if (!ranks.includes(i)) gapRanks.push(i);
          }
          if (gapRanks.length > wilds.length) break;
          const cards = [...ranks.map((i) => byRank.get(i)!), ...wilds.slice(0, gapRanks.length)];
          if (cards.length > game.rules.maxMeldSize) continue;
          const score = cards.reduce((a, c) => a + cardValue(c), 0);
          out.push({
            rank: RUN_RANKS[ranks[0]!]!,
            meldId: null,
            cards,
            score,
            shape: "run",
            startSuit: suit,
          });
        }
      }
      start = end + 1;
    }
  }
  return out;
}

/** A lay the search may try: a new meld or an add, with the cards it holds. */
interface Candidate {
  rank: Rank;
  meldId: string | null;
  cards: Card[];
  score: number;
  shape?: MeldShape;
  startSuit?: Suit;
}

/** One meld laid by a plan: a new meld (meldId null) or cards added to one. */
export interface MeldStep {
  rank: Rank;
  meldId: string | null;
  cardIds: string[];
  /** "run" lays a new run (meldId null only); sets leave it undefined. */
  shape?: MeldShape;
  startSuit?: Suit;
}

type MeldLay = { meldId: string | null; rank: Rank; cardIds: string[]; shape?: MeldShape; startSuit?: Suit; wildSlots?: Record<string, Rank> };
/** A meld action, with or without the search's `deferOpening` flag. */
type MeldAction = { type: "meld"; meldId: string | null; rank: Rank; cardIds: string[]; shape?: MeldShape; startSuit?: Suit; lays?: MeldLay[]; deferOpening?: boolean };

/** A plan sends as one action: its first step, then the rest as `lays`. */
export function multiAction(steps: MeldStep[]): MeldAction {
  const [first, ...rest] = steps;
  const action = stepAction(first!);
  if (!rest.length) return action;
  // A lay is a bare play: it has no `type` of its own.
  const lays = rest.map((step) => {
    const { type: _type, ...lay } = stepAction(step);
    return lay;
  });
  return { ...action, lays };
}

function stepAction(step: MeldStep): MeldAction {
  return step.shape === "run"
    ? { type: "meld", meldId: null, rank: step.rank, cardIds: step.cardIds, shape: "run", startSuit: step.startSuit }
    : { type: "meld", meldId: step.meldId, rank: step.rank, cardIds: step.cardIds };
}

/** The plan step a candidate lay would make. */
function stepOf(cand: Candidate): MeldStep {
  const step: MeldStep = { rank: cand.rank, meldId: cand.meldId, cardIds: cand.cards.map((c) => c.id) };
  if (cand.shape === "run") {
    step.shape = "run";
    step.startSuit = cand.startSuit;
  }
  return step;
}

export function bestMove(
  game: GameState,
  seat: number,
):
  | {
      kind: "meld";
      rank: Rank;
      cardIds: string[];
      meldId: string | null;
      /** Every meld to lay this turn, in order (the first entry is `rank`/`meldId`/`cardIds`). */
      plan?: MeldStep[];
      /**
       * Why the turn opens with a pile claim: the steps after the claim only
       * make sense once the claimed top card is on the table.
       */
      claim?: "draw-discard" | "play-red-three";
    }
  | { kind: "discard"; cardId: string }
  | null {
  const player = game.seats?.[seat];
  if (!player || !game.teams) return null;
  if (game.currentSeat !== seat || game.phase !== "playing") return null;
  // Claiming the pile is the alternative to drawing: it leaves the game in
  // the same "choose a meld, then discard" stage a stock draw does.
  const claiming = game.stage === "mustDraw" && game.pileTakenBy === null;
  if (!claiming && game.stage !== "mustMeldOrDiscard") return null;
  if (claiming && !canPickUpDiscard(game, seat)) return null;
  const claimTop = claiming ? game.discard[game.discard.length - 1] ?? null : null;
  // Everything below dry-runs on this copy: a successful probe must never touch
  // the caller's game.
  const team = teamOf(game, seat);
  // Wilds are only tried in small prefixes, so order matters: compare using
  // cheap wilds first (keep jokers) with using the joker first (which can be the
  // only way to reach the opening total when several 2s are in hand).
  const wildPool = player.hand.filter(isWild);
  const byValue = (a: Card, b: Card): number => cardValue(a) - cardValue(b) || a.id.localeCompare(b.id);
  const wildOrders = [wildPool.slice().sort(byValue)];
  if (!team.onBoard && wildPool.some(isJoker) && wildPool.some((c) => !isJoker(c))) {
    // Before opening, a cheap wild can shadow a joker that was the only way to
    // reach the threshold, so try the joker first as well.
    wildOrders.push(wildPool.slice().sort((a, b) => Number(isJoker(b)) - Number(isJoker(a)) || byValue(a, b)));
  }
  const naturals = player.hand.filter((c) => !isWild(c) && c.rank !== "3");

  // Candidate melds for each rank: the whole rank first, then smaller groups,
  // and the same with one or two wilds. The opening total decides which is
  // enough; the engine rejects the rest when the plan is replayed. Cheaper
  // wilds (2s before jokers) are tried first.
  const candidates: Candidate[] = [];
  // Only the first meld of a turn may open the team's table, and only a turn
  // that has not melded yet may meld at all (the discard rule enforces this,
  // so proposing a meld afterwards would be refused).
  const canMeldNow = !game.meldedThisTurn;
  const addRank = (rank: Rank, cards: Card[], meldId: string | null, wilds: Card[]): void => {
    if (!canMeldNow) return;
    const wildCount = wilds.length;
    for (let n = cards.length; n >= wildCount + 1; n--) {
      const trial = [...cards.slice(0, n), ...wilds];
      candidates.push({ rank, meldId, cards: trial, score: trial.reduce((a, c) => a + cardValue(c), 0) });
    }
  };
  for (const rank of new Set(naturals.map((c) => c.rank))) {
    const cards = naturals.filter((c) => c.rank === rank);
    // Adding to a closed meld is refused, so never propose it.
    const existing = team.melds.find((m) => !isRunShape(m.shape) && m.rank === rank && !m.locked);
    if (existing) {
      // One card per step: the same card can only be laid once, so the search
      // walks the rank's cards one at a time (and can mix sets and runs).
      for (const card of cards) {
        candidates.push({ rank, meldId: existing.id, cards: [card], score: cardValue(card) });
      }
      continue;
    }
    for (const wilds of wildOrders) {
      for (let w = 0; w <= Math.min(2, wilds.length); w++) addRank(rank, cards, null, wilds.slice(0, w));
    }
  }
  if (canMeldNow) {
    candidates.push(...runCandidates(game, naturals, wildPool));
    // Runs already on the table grow at either end or into a wild's hole.
    for (const meld of team.melds) {
      if (!isRunShape(meld.shape) || meld.locked || meld.canasta) continue;
      for (const card of naturals) {
        if (!takesRunCard(meld, card)) continue;
        candidates.push({ rank: meld.rank, meldId: meld.id, cards: [card], score: cardValue(card) });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  // The same cards can be reached by several candidates; probe each distinct
  // move once. The shape stays in the key: the same cards can be a set or a
  // run, and only the run may be legal (e.g. 5 5 6 6 8 + 2).
  const seen = new Set<string>();
  const unique = candidates.filter((c) => {
    const key = `${c.meldId ?? ""}|${c.shape ?? "set"}|${c.startSuit ?? ""}|${c.cards.map((x) => x.id).join(",")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // A turn is half a round's worth of moves, so lay every meld the rules allow
  // rather than one: the scenario is played out on copies, never on `game`.
  // The plan is scored as the total points the hand ends up holding, so a
  // canasta (which normally ends the round) wins over a partial meld.
  let best: MeldStep[] = [];
  let bestScore = -1;
  /** Record a plan as the best so far, if the rules would allow it. */
  const offer = (plan: typeof best, phase: string): void => {
    if (plan.length === 0) return;
    // Scoring reads the cards from the starting hand. Plan steps must all
    // use cards that hand still holds (or the pile's top card, which a claim
    // puts on the table): a second add to the same meld would otherwise crash
    // here and take the server down mid-turn.
    const usable = claimTop ? [...player.hand, claimTop] : player.hand;
    if (plan.some((step) => step.cardIds.some((id) => !usable.some((c) => c.id === id)))) return;
    const score = plan.reduce((a, step) => {
      const cards = step.cardIds.map((id) => usable.find((c) => c.id === id)!);
      return a + cards.reduce((x, c) => x + cardValue(c), 0) + (phase !== "playing" ? 1000 : 0);
    }, 0);
    if (score > bestScore) {
      bestScore = score;
      best = plan;
    }
  };
  /**
   * From `state`, try every candidate lay after index `from`. `root` is the
   * turn as it stood before the plan's first play: the plan goes out as one
   * action, so it is judged from there.
   */
  const search = (state: GameState, from = 0, plan: typeof best = [], extra: Candidate[] = [], root = state): void => {
    // The plan is offered where it is laid (`offer(next, …)`), and a walk
    // only ever offers a list whole: a short single play on its way to a
    // list must never be offered on its own.
    if (plan.length >= 4 || state.phase !== "playing") return;
    // `extra` is tried before the shared list: the pile's top card after a
    // claim is not in the starting hand, so it is not among `unique`.
    const list = [...extra, ...unique];
    for (let i = from; i < list.length; i++) {
      const cand = list[i]!;
      const ids = cand.cards.map((c) => c.id);
      // Each card can be laid once in a turn: never reuse a card an earlier
      // step of this plan already played.
      if (ids.some((id) => plan.some((step) => step.cardIds.includes(id)))) continue;
      // Each play is laid on the table as the turn stands, with the opening
      // held back (`deferOpening`): before the team is on the board it may
      // lay several plays at once, and only the whole list has to reach the
      // total. Whether the play is legal at all is still checked.
      const step = stepOf(cand);
      const played = applyAction(state, seat, { ...stepAction(step), deferOpening: true } as MeldAction);
      if (!played.ok || !played.state) continue;
      const next = [...plan, step];
      // The plan goes out as one action (`multiAction`), so it is the whole
      // list that is offered. A first play that is short of the opening on
      // its own is fine when a later play of the list brings the total up,
      // so the walk below still lays it (with its opening check held back)
      // and keeps going; only a list that leaves the team short is skipped.
      if (next.length > 1) {
        const whole = applyAction(root, seat, multiAction(next) as MeldAction);
        if (!whole.ok || !whole.state) continue;
        offer(next, whole.state.phase);
        continue;
      }
      // A single play ends the turn. Once the team is on the board the play
      // is judged on its own, exactly as the turn would send it.
      if (played.state.teams[team.index]!.onBoard) {
        offer(next, played.state.phase);
        continue;
      }
      search(played.state, i + 1, next, extra, root);
    }
  };
  // Claiming the pile is one more way to take a cash: the play of its top card
  // is the play that pays for it, and the rest of the pile comes with it, so
  // search the turn as it stands after the claim.
  let claimMode: "draw-discard" | "play-red-three" | null = null;
  if (claiming) {
    const claimed = applyAction(structuredClone(game), seat, { type: "draw-discard" });
    if (claimed.ok && claimed.state) {
      const top = claimTop!;
      const same = [...player.hand.filter((c) => !isWild(c) && c.rank === top.rank), top];
      const existing = team.melds.find((m) => !isRunShape(m.shape) && m.rank === top.rank && !m.locked);
      const first: Candidate | undefined = isWild(top) ? undefined : {
        rank: top.rank, meldId: existing?.id ?? null,
        cards: existing ? [top] : same, score: same.reduce((a, c) => a + cardValue(c), 0),
      };
      search(claimed.state, 0, [], first ? [first] : []);
      // A red 3 on top is played for its 100, which is the only way to take it.
      if (best.length > 0) claimMode = isRedThree(claimTop!) ? "play-red-three" : "draw-discard";
    }
  }
  // A wild swap is a legal meld too: a natural replaces a wild that goes back
  // to hand, which can be worth more points. Try each as if it were a meld.
  // Never while a claim is owed: the turn's play has to be the pile's top card.
  for (const swap of wildSwaps(game, seat)) {
    const res = applyAction(structuredClone(game), seat, { type: "take-wild", ...swap });
    if (res.ok && res.state) search(res.state);
  }
  {
    search(structuredClone(game));
  }
  if (best.length > 0) {
    const first = best[0]!;
    return {
      kind: "meld", rank: first.rank, meldId: first.meldId, cardIds: first.cardIds, plan: best,
      ...(claimMode ? { claim: claimMode } : {}),
    };
  }
  if (!claiming) {
    // No meld: discard the cheapest card the engine accepts.
    const order = player.hand
      .filter((c) => !isRedThree(c))
      .sort((a, b) => cardValue(a) - cardValue(b) || a.rank.localeCompare(b.rank));
    // A team without a canasta cannot go out, and discarding the last card is
    // going out: keep one card back in that case.
    const keepOne = player.hand.length === 1 && !team.melds.some((m) => m.canasta);
    if (keepOne) return null;
    for (const c of order) {
      if (applyAction(structuredClone(game), seat, { type: "discard", cardId: c.id }).ok) {
        return { kind: "discard", cardId: c.id };
      }
    }
    return null;
  }

  return null;
}

/**
 * True when this seat could still place any legal meld with their hand. When
 * they cannot (no three of a kind and nothing to add), the meld-before-discard
 * rule is waived so the turn cannot get stuck. The opening total counts every
 * meld laid this turn, so the search plays a whole turn out on a copy.
 */
export function hasLegalMeld(game: GameState, seat: number): boolean {
  const player = game.seats?.[seat];
  if (!player || !game.teams) return false;
  if (game.meldedThisTurn) {
    // The meld-before-discard rule is satisfied once this turn has melded; a
    // wild swap is still a legal meld, but nothing else is.
    return wildSwaps(game, seat).length > 0;
  }
  if (wildSwaps(game, seat).length > 0) return true;
  const team = teamOf(game, seat);
  const wildOrders = [
    player.hand.filter(isWild).sort(compareCards),
    player.hand.filter(isWild).sort((a, b) => Number(isJoker(b)) - Number(isJoker(a)) || compareCards(a, b)),
  ];
  const groups = new Map<Rank, Card[]>();
  for (const c of player.hand) {
    if (isWild(c) || c.rank === "3") continue;
    const list = groups.get(c.rank) ?? [];
    list.push(c);
    groups.set(c.rank, list);
  }
  for (const [rank, cards] of groups) {
    // Adding to a closed meld is refused, so never propose it.
    const existing = team.melds.find((m) => !isRunShape(m.shape) && m.rank === rank && !m.locked);
    if (existing) {
      for (const order of wildOrders) {
        for (const c of cards) {
          for (let w = 0; w <= order.length; w++) {
            const res = applyAction(structuredClone(game), seat, {
              type: "meld", meldId: existing.id, rank, cardIds: [c.id, ...order.slice(0, w).map((x) => x.id)],
            });
            if (res.ok) return true;
          }
        }
      }
      continue;
    }
    // A new meld, with or without wilds. A single meld under the opening total
    // is still a legal first step: the engine lets the same turn add more.
    for (const order of wildOrders) {
      for (let w = 0; w <= order.length; w++) {
        for (let n = Math.min(cards.length, game.rules.maxMeldSize); n >= w + 1; n--) {
          const ids = [...cards.slice(0, n).map((c) => c.id), ...order.slice(0, w).map((c) => c.id)];
          const res = applyAction(structuredClone(game), seat, { type: "meld", meldId: null, rank, cardIds: ids });
          if (res.ok) return true;
        }
      }
    }
  }
  for (const meld of team.melds) {
    if (!isRunShape(meld.shape) || meld.locked) continue;
    for (const c of player.hand) {
      if (isWild(c) || c.rank === "3") continue;
      const res = applyAction(structuredClone(game), seat, {
        type: "meld", meldId: meld.id, rank: meld.rank, cardIds: [c.id],
      });
      if (res.ok) return true;
    }
  }
  // Runs are always in play, so a hand that can only make a run still counts.
  const naturals = player.hand.filter((c) => !isWild(c) && c.rank !== "3");
  for (const run of runCandidates(game, naturals, player.hand.filter(isWild))) {
    const res = applyAction(structuredClone(game), seat, {
      type: "meld", meldId: null, rank: run.rank, cardIds: run.cards.map((c) => c.id), shape: "run", startSuit: run.startSuit,
    });
    if (res.ok) return true;
  }
  return false;
}


function doDiscard(game: GameState, seat: number, cardId: string): string | null {
  if (game.stage !== "mustMeldOrDiscard") return "Draw a card first.";
  const player = game.seats[seat]!;
  const card = player.hand.find((c) => c.id === cardId);
  if (!card) return "That card is not in your hand.";
  if (isRedThree(card)) return "Red threes are scored, not discarded.";
  // The last card is only a legal discard when it goes out: check that first,
  // otherwise a player whose only play is to keep the card gets told to meld
  // (impossible) instead of being told they cannot go out yet.
  if (handWithoutClaim(game, seat) === 1) {
    const team = teamOf(game, seat);
    if (!team.melds.some((m) => m.canasta)) {
      return "You cannot discard your last card yet: your team needs a canasta before you can go out.";
    }
  }

  // The pile was never moved for a claim, so a discard without the top card
  // simply leaves it where it was and puts this card on top.
  const claimed = game.pileTakenBy === seat;
  const claimSize = claimed ? game.discard.length : 0;
  player.hand = player.hand.filter((c) => c.id !== card.id);
  game.discard.push(card);
  game.discardSeats.push(seat);
  game.discard = game.discard.slice(-40);
  game.discardSeats = game.discardSeats.slice(-40);
  game.pileTakenBy = null;
  delete game.pileClaimed;

  if (player.hand.length === 0) {
    return goOut(game, seat);
  }
  endTurn(
    game,
    claimed
      ? `Seat ${seat + 1} discarded ${cardLabel(card)}; the pile of ${claimSize} goes back.`
      : `Seat ${seat + 1} discarded ${cardLabel(card)}.`,
  );
  return null;
}

/**
 * Skip the discard. A player only ever gets here holding their last card,
 * which cannot be thrown while the team still needs a canasta — the standard
 * "you must keep a card" squeeze. Passing keeps the game moving without
 * letting anyone dodge the meld rule.
 */
function passTurn(game: GameState, seat: number): string | null {
  if (game.stage !== "mustMeldOrDiscard") return "Draw a card first.";
  const player = game.seats[seat]!;
  if (handWithoutClaim(game, seat) !== 1) return "You can only pass when holding your last card.";
  const team = teamOf(game, seat);
  if (team.melds.some((m) => m.canasta)) {
    return "Your team has a canasta — discard the last card to go out.";
  }
  const claimed = game.pileTakenBy === seat;
  game.pileTakenBy = null;
  delete game.pileClaimed;
  endTurn(
    game,
    claimed
      ? `Seat ${seat + 1} kept ${cardLabel(player.hand[0]!)}; the pile of ${game.discard.length} goes back.`
      : `Seat ${seat + 1} had to keep ${cardLabel(player.hand[0]!)}.`,
  );
  return null;
}

/**
 * Take a wild off any meld that has not closed as a canasta, paying with a
 * natural card of that meld's rank. The room's rules decide the rest
 * (max meld size, wild ratio); everything is validated server-side.
 */
function takeWild(
  game: GameState,
  seat: number,
  meldId: string,
  wildId: string,
  cardId: string,
): string | null {
  if (game.stage !== "mustMeldOrDiscard") return "Draw a card first.";
  const player = game.seats[seat]!;
  const team = game.teams.find((t) => t.melds.some((m) => m.id === meldId));
  const meld = team?.melds.find((m) => m.id === meldId);
  if (!team || !meld) return "That play is not on the table.";
  const run = isRunShape(meld.shape);
  if (meld.locked || meld.canasta) {
    return run
      ? "That run is a canasta — its wild cannot be taken."
      : `That ${meld.rank} play is a canasta — its wilds cannot be taken.`;
  }
  const wild = meld.cards.find((c) => c.id === wildId);
  if (!wild) return "That card is not in the play.";
  if (!isWild(wild)) return "Only wild cards (2s and jokers) can be taken.";
  const card = player.hand.find((c) => c.id === cardId);
  if (!card) return "That card is not in your hand.";
  if (isWild(card)) return "A wild can only be swapped for a natural card.";

  // Which rank is owed: the meld's rank for a set, the wild's hole for a run.
  let owed: Rank = meld.rank;
  if (run) {
    const span = runSpan(meld.cards);
    const wilds = meld.cards.filter(isWild);
    const hole = span?.wildRanks[wilds.findIndex((w) => w.id === wildId)];
    if (!hole) return "That wild is not filling a gap in the run.";
    owed = hole;
    const suit = meld.startSuit ?? meld.cards.find((c) => !isWild(c))?.suit;
    if (card.suit !== suit) return `That run is one suit; you need a ${owed} of the same suit.`;
  }
  if (card.rank !== owed) {
    return run
      ? `That wild fills the ${owed}; you need a ${owed}.`
      : `That play is ${meld.rank}s; you need a ${meld.rank}.`;
  }

  // You must still be able to discard afterwards.
  if (player.hand.filter((c) => !isRedThree(c)).length <= 1) {
    return "You need another card in hand to discard after taking the wild.";
  }

  // Re-run the meld's shape rules on the result: a meld must keep more
  // naturals than wilds, and never exceed the room's size cap (a swap never
  // changes the size, so it cannot).
  const after = [...meld.cards.filter((c) => c.id !== wildId), card];
  const naturals = after.filter((c) => !isWild(c)).length;
  const wildsLeft = after.filter(isWild).length;
  if (naturals < 1) return "That play has no naturals left to take the wild.";
  if (wildsLeft > naturals) return "That play would have more wilds than naturals.";

  const previousValue = team.meldValue;
  meld.cards = run ? sortRun(after) : sortMeld(after);
  meld.canasta = isCanasta(game.rules, meld);
  team.meldValue = meldPoints(team.melds);
  // A swap never changes a meld's size or its card values, so it can only
  // lower the opening total by replacing a 2 (20) with a cheaper natural (5).
  if (!team.onBoard && team.meldValue < previousValue) {
    meld.cards = run ? sortRun([...after.filter((c) => c.id !== card.id), wild]) : sortMeld([...after.filter((c) => c.id !== card.id), wild]);
    meld.canasta = isCanasta(game.rules, meld);
    team.meldValue = previousValue;
    return "Taking that wild would break the team's opening total.";
  }

  player.hand = sortHand(player.hand.filter((c) => c.id !== card.id).concat(wild));
  game.meldedThisTurn = true;
  const another = game.seatTeams[seat] !== team.index ? " on the other team" : "";
  game.lastAction = run
    ? `Seat ${seat + 1} took ${cardLabel(wild)} from a run${another} and swapped in ${cardLabel(card)}.`
    : `Seat ${seat + 1} took ${cardLabel(wild)} from the ${meld.rank}s${another} and swapped in ${cardLabel(card)}.`;
  appendLog(game, game.lastAction);
  return null;
}

function goOut(game: GameState, seat: number): string | null {
  const player = game.seats[seat]!;
  const team = teamOf(game, seat);
  if (!team.melds.some((m) => m.canasta)) {
    return "Your team needs at least one canasta of 7 cards to go out.";
  }
  // The hand is empty by the time this is called: either the last card was
  // just discarded, or the lay that took it off the hand has been staged.
  if (player.hand.length > 0) return "You can only go out on your last card.";
  endRound(game, seat);
  return null;
}

// ---------------------------------------------------------------------------
// Round end
// ---------------------------------------------------------------------------

function endRound(game: GameState, wentOutSeat: number | null): void {
  const seats = game.seats.map((p, i) =>
    p
      ? { seat: p.seat, name: p.name, hand: [...p.hand, ...p.heldWilds], teamIndex: game.seatTeams[i] ?? 0 }
      : null,
  );
  const result = scoreRound({
    rules: game.rules,
    seats,
    teams: game.teams,
    seatTeams: game.seatTeams,
    redThrees: game.redThrees,
    wentOutSeat: wentOutSeat ?? -1,
    wentOutHand: [],
  });
  for (let i = 0; i < game.teams.length; i++) {
    game.teams[i]!.score += result.teamScores[i] ?? 0;
  }
  game.phase = "roundOver";
  game.stage = "roundEnd";
  game.wentOutSeat = wentOutSeat;
  game.scores = result.scores;
  game.drewFromStock = false;
  game.meldedThisTurn = false;

  const winner = game.teams.find((t) => t.score >= game.rules.targetScore);
  if (winner) {
    game.phase = "gameOver";
    game.lastAction = `Game over — Team ${winner.index + 1} wins with ${winner.score} points.`;
  } else if (wentOutSeat !== null) {
    game.lastAction = `Seat ${wentOutSeat + 1} went out. Round ${game.round} scored.`;
  } else {
    game.lastAction = `The stock ran out. Round ${game.round} scored.`;
  }
  appendLog(game, game.lastAction);
}

function endRoundWithoutGoingOut(game: GameState): void {
  endRound(game, null);
}

/** Start the next round, preserving teams, on-board status and cumulative scores. */
export function startNextRound(input: GameState, seed?: number): GameState {
  const game = clone(input);
  if (game.phase !== "roundOver") return game;
  game.round += 1;
  game.phase = "playing";
  dealRound(game, seed ?? Math.floor(Math.random() * 2 ** 31));
  return game;
}

export type { RoundScoreLine };