// Pure, serialisable Canasta state machine.
//
//   GameState + ClientAction → ActionResult
//
// The server treats this as authoritative; the client can run it for optimistic
// previews. Nothing here performs I/O or reads the clock.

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
  RoundScoreLine,
  TeamState,
} from "../types.ts";
import { clone, randomId } from "../util.ts";
import { meldPoints, scoreRound } from "./score.ts";
import { DEFAULT_RULES } from "./rules.ts";
import {
  boardThreshold,
  canastaTarget,
  isCanasta,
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
    mustMeldAfterDraw: false,
    drewFromStock: false,
    meldedThisTurn: false,
    firstTurn: true,
    wentOutSeat: null,
    scores: null,
    lastAction: null,
  };
  dealRound(game, opts.seed ?? Math.floor(Math.random() * 2 ** 31), opts.deck);
  return game;
}

function dealRound(game: GameState, seed: number, deck?: Card[]): void {
  const players = game.seats.filter((p): p is PlayerState => p !== null);
  let cards = deck ? deck.slice() : shuffle(buildDeck(), rng(seed));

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

  // Red 3s dealt into hands are placed face-up and replaced from the stock
  // (cascading if the replacement is also a red 3).
  // A red 3 counts for the *team* that turned it up (both partners share the
  // four-card bonus), so the seat recorded is resolved through seatTeams.
  let dealtReds = 0;
  for (const p of players) {
    const remaining: Card[] = [];
    for (const c of p.hand) {
      if (isRedThree(c)) {
        game.redThrees.push({ seat: p.seat, card: c });
        dealtReds++;
        while (true) {
          const repl = cards.pop();
          if (!repl) break;
          if (isRedThree(repl)) {
            game.redThrees.push({ seat: p.seat, card: repl });
            dealtReds++;
            continue;
          }
          remaining.push(repl);
          break;
        }
      } else {
        remaining.push(c);
      }
    }
    p.hand = sortHand(remaining);
  }

  // First card of the discard pile. A red 3 (and anything it uncovers) is
  // revealed: red 3s always score, so they never sit on the pile. It counts
  // for the team that owns the top of the stock in rotation.
  while (true) {
    const first = cards.pop();
    if (!first) break;
    if (isRedThree(first)) {
      const next = players[dealtReds % players.length]!.seat;
      const owner = game.seatTeams[next] === 0 ? 0 : next;
      game.redThrees.push({ seat: owner, card: first });
      dealtReds++;
      continue;
    }
    game.discard = [first];
    game.discardSeats = [-1];
    break;
  }

  game.stock = cards;
  game.currentSeat = 0;
  game.stage = "mustDraw";
  game.mustMeldAfterDraw = false;
  game.drewFromStock = false;
  game.meldedThisTurn = false;
  game.firstTurn = true;
  game.lastAction = `Round ${game.round} dealt. ${dealtReds} red three${dealtReds === 1 ? "" : "s"} revealed.`;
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

function endTurn(game: GameState, lastAction: string): void {
  game.mustMeldAfterDraw = false;
  game.drewFromStock = false;
  game.meldedThisTurn = false;
  game.firstTurn = false;
  game.stage = "mustDraw";
  game.currentSeat = nextSeat(game);
  game.lastAction = lastAction;
  // "Taken by X" is only worth showing while X still holds the turn.
  if (game.pileTakenBy !== null && game.currentSeat !== game.pileTakenBy) game.pileTakenBy = null;
}

export function pileBlockedByBlackThree(game: GameState): boolean {
  const top = game.discard[game.discard.length - 1];
  return !!top && isBlackThree(top);
}

/**
 * The discard pile may be taken on any turn (not just the first) provided no
 * black 3 sits on top and the player can use the top card: either with cards
 * in their hand (a possible meld) or with one of their team's melds.
 */
export function canPickUpDiscard(game: GameState, seat: number): boolean {
  if (game.phase !== "playing") return false;
  if (game.currentSeat !== seat) return false;
  if (game.stage !== "mustDraw") return false;
  if (game.discard.length === 0) return false;
  if (pileBlockedByBlackThree(game)) return false;
  const top = game.discard[game.discard.length - 1]!;
  return canUseTopCard(game, seat, top);
}

/** True if the seat can place `top` in a meld, now or after a pickup. */
export function canUseTopCard(game: GameState, seat: number, top: Card): boolean {
  if (isWild(top)) return true;
  if (top.rank === "3") return false;
  const team = game.teams[game.seatTeams[seat] ?? 0]!;
  if (team.melds.some((m) => m.rank === top.rank)) return true;
  const player = game.seats[seat];
  if (!player) return false;
  return countRank(player.hand, top.rank) >= game.rules.minNaturals;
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
    case "meld":
      return placeMeld(game, seat, action.meldId, action.rank, action.cardIds);
    case "discard":
      return doDiscard(game, seat, action.cardId);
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

  let reds = 0;
  while (true) {
    const c = game.stock.pop();
    if (!c) break;
    if (isRedThree(c)) {
      game.redThrees.push({ seat, card: c });
      reds++;
      if (reds >= MAX_CONSECUTIVE_RED_THREES) break;
      continue;
    }
    player.hand.push(c);
    break;
  }
  player.hand = sortHand(player.hand);
  game.stage = "mustMeldOrDiscard";
  game.drewFromStock = true;
  game.mustMeldAfterDraw = true;
  game.lastAction =
    reds > 0
      ? `Seat ${seat + 1} drew a red three${reds > 1 ? ` (${reds}x)` : ""} and drew again.`
      : `Seat ${seat + 1} drew from the stock.`;

  if (game.stock.length === 0) {
    endRoundWithoutGoingOut(game);
  }
  return null;
}

function drawDiscard(game: GameState, seat: number): string | null {
  if (game.stage !== "mustDraw") return "You have already drawn this turn.";
  if (game.discard.length === 0) return "The discard pile is empty.";
  if (pileBlockedByBlackThree(game)) {
    return "A black three is on top; the pile cannot be taken.";
  }
  const top = game.discard[game.discard.length - 1]!;
  if (!canUseTopCard(game, seat, top)) {
    return "You need matching cards in hand or on your table to take the pile.";
  }
  const player = game.seats[seat]!;
  const pile = game.discard;
  game.discard = [];
  game.discardSeats = [];
  game.pileTakenBy = seat;
  player.hand = sortHand([...player.hand, ...pile]);
  game.stage = "mustMeldOrDiscard";
  game.drewFromStock = false;
  game.mustMeldAfterDraw = false;
  game.lastAction = `Seat ${seat + 1} took the discard pile (${pile.length} card${pile.length === 1 ? "" : "s"}).`;
  return null;
}

function placeMeld(
  game: GameState,
  seat: number,
  meldId: string | null,
  rank: Rank,
  cardIds: string[],
): string | null {
  if (game.stage !== "mustMeldOrDiscard") return "Draw a card first.";
  if (cardIds.length === 0) return "Select at least one card.";
  if (rank === "3" || rank === "JOKER") return "Threes and jokers cannot form a meld.";
  const player = game.seats[seat]!;
  const team = teamOf(game, seat);

  const seen = new Set<string>();
  const cards: Card[] = [];
  for (const id of cardIds) {
    if (seen.has(id)) return "Duplicate card selected.";
    seen.add(id);
    const c = player.hand.find((h) => h.id === id);
    if (!c) return "That card is not in your hand.";
    if (!isWild(c) && c.rank !== rank) return `A ${rank} meld can only contain ${rank}s.`;
    cards.push(c);
  }
  if (!cards.some((c) => !isWild(c))) return "A meld needs at least one natural card.";
  if (cards.some(isJoker) && cards.length === 1) return "Jokers are wild.";
  const existingMeld = meldId === null ? null : team.melds.find((m) => m.id === meldId);
  if (meldId === null) {
    const already = team.melds.some((m) => m.rank === rank);
    if (already) return `Your team already has a ${rank} meld; add to it instead.`;
    const shapeErr = validateMeldShape(game.rules, rank, cards);
    if (shapeErr) return shapeErr;
  } else {
    if (!existingMeld) return "That meld is not on your team's table.";
    if (existingMeld.rank !== rank) return `That meld is ${existingMeld.rank}s.`;
    const addErr = validateAddToMeld(game.rules, existingMeld, cards);
    if (addErr) return addErr;
  }

  // Every check below inspects the table as it would be *after* this move, so
  // stage the cards first and roll everything back on refusal.
  const previousMeldValue = team.meldValue;
  const previousCards = existingMeld ? existingMeld.cards : null;
  if (meldId === null) {
    team.melds.push({
      id: randomId(),
      rank,
      cards: sortMeld(cards),
      canasta: isCanasta(game.rules, { cards }),
      locked: isCanasta(game.rules, { cards }),
      closed: true,
    });
  } else {
    existingMeld!.cards = sortMeld([...existingMeld!.cards, ...cards]);
    existingMeld!.canasta = existingMeld!.cards.length >= canastaTarget(game.rules, existingMeld!.rank);
    if (existingMeld!.canasta) existingMeld!.locked = true;
  }
  team.meldValue = meldPoints(team.melds);
  const rollback = (): string => {
    if (meldId === null) team.melds.pop();
    else if (existingMeld) {
      existingMeld.cards = previousCards!;
      existingMeld.canasta = previousCards!.length >= canastaTarget(game.rules, existingMeld.rank);
    }
    team.meldValue = previousMeldValue;
    return "";
  };

  // Before the team is on the board, everything it has laid down so far must
  // add up to its threshold. Checked once the whole meld is staged so several
  // melds can be laid in the same turn to reach it.
  if (!team.onBoard && team.meldValue < boardThreshold(game.rules, team.score)) {
    const total = team.meldValue;
    rollback();
    return `Your team needs ${boardThreshold(game.rules, team.score)} points on the table to get on the board (that would be ${total}). Try melding more cards this turn.`;
  }

  if (team.meldValue >= boardThreshold(game.rules, team.score)) team.onBoard = true;

  for (const c of cards) {
    player.hand = player.hand.filter((h) => h.id !== c.id);
  }
  game.meldedThisTurn = true;
  game.lastAction = `Seat ${seat + 1} melded ${cards.length} card${cards.length === 1 ? "" : "s"} into ${rank}s.`;

  // Melding your last card goes out — but only if the team already has (or
  // this meld just made) a canasta; otherwise you would have nothing to discard.
  if (player.hand.filter((h) => !isRedThree(h)).length === 0) {
    const outErr = goOut(game, seat);
    if (outErr !== null) {
      rollback();
      for (const c of cards) player.hand.push(c);
      return outErr;
    }
  }
  return null;
}

function sortMeld(cards: Card[]): Card[] {
  const naturals = cards.filter((c) => !isWild(c)).sort(compareCards);
  const wilds = cards.filter(isWild).sort(compareCards);
  return [...naturals, ...wilds];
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
  return {
    roundId: view.roundId,
    phase: "playing",
    round: view.round,
    rules: view.rules ?? DEFAULT_RULES,
    seats: view.seatCounts.map((_: number, i: number) => (i === seat ? { seat, name: "", hand, heldWilds: [], connected: true, disconnectedAt: null } : null)),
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
    mustMeldAfterDraw: view.mustMeldAfterDraw,
    drewFromStock: true,
    meldedThisTurn: false,
    seatTeams: view.seatTeams,
    firstTurn: view.firstTurn,
    lastAction: "",
    wentOutSeat: null,
    pendingDrawn: null,
  } as unknown as GameState;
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
      plan?: Array<{ rank: Rank; meldId: string | null; cardIds: string[] }>;
    }
  | { kind: "discard"; cardId: string }
  | null {
  const player = game.seats?.[seat];
  if (!player || !game.teams) return null;
  if (game.currentSeat !== seat || game.phase !== "playing" || game.stage !== "mustMeldOrDiscard") {
    return null;
  }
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
  const candidates: Array<{ rank: Rank; meldId: string | null; cards: Card[]; score: number }> = [];
  const addRank = (rank: Rank, cards: Card[], meldId: string | null, wilds: Card[]): void => {
    const wildCount = wilds.length;
    for (let n = cards.length; n >= Math.max(game.rules.minNaturals, wildCount + 1); n--) {
      const trial = [...cards.slice(0, n), ...wilds];
      candidates.push({ rank, meldId, cards: trial, score: trial.reduce((a, c) => a + cardValue(c), 0) });
    }
  };
  for (const rank of new Set(naturals.map((c) => c.rank))) {
    const cards = naturals.filter((c) => c.rank === rank);
    const existing = team.melds.find((m) => m.rank === rank);
    if (existing) {
      // All of the rank at once: one step instead of a permutation of every
      // subset, which blew the search up. Wilds stay off existing melds.
      candidates.push({ rank, meldId: existing.id, cards, score: cards.reduce((a, c) => a + cardValue(c), 0) });
      continue;
    }
    for (const wilds of wildOrders) {
      for (let w = 0; w <= Math.min(2, wilds.length); w++) addRank(rank, cards, null, wilds.slice(0, w));
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  // The same rank/wild set can be reached by several candidate shapes; probe
  // each distinct card set once.
  const seen = new Set<string>();
  const unique = candidates.filter((c) => {
    const key = `${c.meldId ?? ""}|${c.cards.map((x) => x.id).join(",")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });


  // A turn is half a round's worth of moves, so lay every meld the rules allow
  // rather than one: the scenario is played out on copies, never on `game`.
  // The plan is scored as the total points the hand ends up holding, so a
  // canasta (which normally ends the round) wins over a partial meld.
  let best: Array<{ rank: Rank; meldId: string | null; cardIds: string[] }> = [];
  let bestScore = -1;
  const play = (state: GameState, from: number, plan: typeof best): void => {
    if (plan.length > 0) {
      const score = plan.reduce((a, step) => {
        const cards = step.cardIds.map((id) => game.seats[seat]!.hand.find((c) => c.id === id)!);
        return a + cards.reduce((x, c) => x + cardValue(c), 0) + (state.phase !== "playing" ? 1000 : 0);
      }, 0);
      if (score > bestScore) {
        bestScore = score;
        best = plan;
      }
    }
    if (plan.length >= 4 || state.phase !== "playing") return;
    for (let i = from; i < unique.length; i++) {
      const cand = unique[i]!;
      const ids = cand.cards.map((c) => c.id);
      const res = applyAction(state, seat, { type: "meld", meldId: cand.meldId, rank: cand.rank, cardIds: ids });
      if (!res.ok || !res.state) continue;
      play(res.state, i + 1, [...plan, { rank: cand.rank, meldId: cand.meldId, cardIds: ids }]);
      if (bestScore > 0 && state.phase !== "playing") return;
    }
  };
  play(structuredClone(game), 0, []);
  if (best.length > 0) {
    const first = best[0]!;
    return { kind: "meld", rank: first.rank, meldId: first.meldId, cardIds: first.cardIds, plan: best };
  }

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

/**
 * True when this seat could still place any legal meld with their hand. When
 * they cannot (no three of a kind and nothing to add), the meld-before-discard
 * rule is waived so the turn cannot get stuck. The opening total counts every
 * meld laid this turn, so the search plays a whole turn out on a copy.
 */
export function hasLegalMeld(game: GameState, seat: number): boolean {
  const player = game.seats?.[seat];
  if (!player || !game.teams) return false;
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
    const existing = team.melds.find((m) => m.rank === rank);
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
        for (let n = Math.min(cards.length, game.rules.maxMeldSize); n >= Math.max(game.rules.minNaturals, w + 1); n--) {
          const ids = [...cards.slice(0, n).map((c) => c.id), ...order.slice(0, w).map((c) => c.id)];
          const res = applyAction(structuredClone(game), seat, { type: "meld", meldId: null, rank, cardIds: ids });
          if (res.ok) return true;
        }
      }
    }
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
  if (player.hand.length === 1) {
    const team = teamOf(game, seat);
    if (!team.melds.some((m) => m.canasta)) {
      return "You cannot discard your last card yet: your team needs a canasta before you can go out.";
    }
  }
  if (game.drewFromStock && !game.meldedThisTurn && hasLegalMeld(game, seat)) {
    return "After drawing from the stock you must place a meld (new or onto an existing one) before discarding.";
  }

  player.hand = player.hand.filter((c) => c.id !== card.id);
  game.discard.push(card);
  game.discardSeats.push(seat);
  game.discard = game.discard.slice(-40);
  game.discardSeats = game.discardSeats.slice(-40);
  game.pileTakenBy = null;
  game.mustMeldAfterDraw = false;

  if (player.hand.length === 0) {
    return goOut(game, seat);
  }
  endTurn(game, `Seat ${seat + 1} discarded ${cardLabel(card)}.`);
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
  if (player.hand.length !== 1) return "You can only pass when holding your last card.";
  const team = teamOf(game, seat);
  if (team.melds.some((m) => m.canasta)) {
    return "Your team has a canasta — discard the last card to go out.";
  }
  if (game.drewFromStock && !game.meldedThisTurn && hasLegalMeld(game, seat)) {
    return "You must meld before passing.";
  }
  endTurn(game, `Seat ${seat + 1} had to keep ${cardLabel(player.hand[0]!)}.`);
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
  if (!team || !meld) return "There is no such meld on the table.";
  if (meld.locked || meld.canasta) {
    return `That ${meld.rank} meld is a canasta — its wilds cannot be taken.`;
  }
  const wild = meld.cards.find((c) => c.id === wildId);
  if (!wild) return "That card is not in the meld.";
  if (!isWild(wild)) return "Only wild cards (2s and jokers) can be taken.";
  const card = player.hand.find((c) => c.id === cardId);
  if (!card) return "That card is not in your hand.";
  if (isWild(card)) return "A wild can only be swapped for a natural card.";
  if (card.rank !== meld.rank) return `That meld is ${meld.rank}s; you need a ${meld.rank}.`;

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
  if (naturals < 1) return "That meld has no naturals left to take the wild.";
  if (wildsLeft > naturals) return "That meld would have more wilds than naturals.";

  const previousValue = team.meldValue;
  meld.cards = sortMeld(after);
  meld.canasta = meld.cards.length >= canastaTarget(game.rules, meld.rank);
  team.meldValue = meldPoints(team.melds);
  if (!team.onBoard && team.meldValue < boardThreshold(game.rules, team.score)) {
    meld.cards = sortMeld([...after.filter((c) => c.id !== card.id), wild]);
    meld.canasta = meld.cards.length >= canastaTarget(game.rules, meld.rank);
    team.meldValue = previousValue;
    return "Taking that wild would break the team's opening total.";
  }

  player.hand = sortHand(player.hand.filter((c) => c.id !== card.id).concat(wild));
  game.meldedThisTurn = true;
  const owner = game.seats.find((p, i) => p && game.seatTeams[i] === team.index)?.seat;
  game.lastAction = `Seat ${seat + 1} took ${cardLabel(wild)} from the ${meld.rank}s${owner !== undefined && game.seatTeams[seat] !== team.index ? " on the other team" : ""} and swapped in ${cardLabel(card)}.`;
  return null;
}

function goOut(game: GameState, seat: number): string | null {
  const player = game.seats[seat]!;
  const team = teamOf(game, seat);
  if (!team.melds.some((m) => m.canasta)) {
    return "Your team needs at least one canasta of 7 cards to go out.";
  }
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
  game.mustMeldAfterDraw = false;

  const winner = game.teams.find((t) => t.score >= game.rules.targetScore);
  if (winner) {
    game.phase = "gameOver";
    game.lastAction = `Game over — Team ${winner.index + 1} wins with ${winner.score} points.`;
  } else if (wentOutSeat !== null) {
    game.lastAction = `Seat ${wentOutSeat + 1} went out. Round ${game.round} scored.`;
  } else {
    game.lastAction = `The stock ran out. Round ${game.round} scored.`;
  }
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