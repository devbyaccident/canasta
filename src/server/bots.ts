// Server-side bot seats. A seat left empty when the host starts short-handed
// becomes a bot: it plays only during its own turn, never picks up the pile
// (it cannot see it is useful without knowing the top card's suit, which it
// can see, so it keeps this deliberately simple), and exists so the whole
// turn loop can be exercised without four phones.
//
// Bots act by handing actions to the same `applyAction` the server uses for
// real players, so they cannot make a move a human could not.

import { isBlackThree, isRedThree, isWild } from "../shared/cards.ts";
import type { Card, ClientAction, GameState } from "../shared/types.ts";
import { applyAction, bestMove, canPickUpDiscard, hasLegalMeld, wildSwaps } from "../shared/rules/engine.ts";

/** Cheapest card that may safely be thrown away: wilds and points kept. */
function discardPick(game: GameState, seat: number): string | null {
  const player = game.seats[seat];
  if (!player) return null;
  // Never discard a wild or a red 3 unless that is all there is.
  const rank = (c: Card) => (isWild(c) ? 1 : isRedThree(c) ? 2 : isBlackThree(c) ? 3 : 0);
  const sorted = player.hand.slice().sort((a, b) => rank(a) - rank(b) || a.rank.localeCompare(b.rank));
  return sorted[0]?.id ?? null;
}

/**
 * One bot move. Returns the action to send or null when the bot has nothing
 * to do (the caller then stops driving it).
 */
export function botAction(game: GameState, seat: number): ClientAction | null {
  if (game.currentSeat !== seat || game.phase !== "playing") return null;
  const player = game.seats[seat];
  if (!player) return null;

  if (game.stage === "mustDraw") {
    // Use the engine's own pickup rule so a bot can never ask for a pile the
    // server would refuse (that would stall the turn).
    return { type: canPickUpDiscard(game, seat) ? "draw-discard" : "draw-stock" };
  }

  if (game.stage === "mustMeldOrDiscard") {
    // A red 3 in hand is 100 for the team once it is on the board; showing it
    // is the bot's first move, and the engine draws the replacement.
    const red = player.hand.find(isRedThree);
    if (red && game.teams[game.seatTeams[seat] ?? 0]?.onBoard) {
      return { type: "play-red-three", cardId: red.id };
    }
    // A claimed pile only arrives when the top card is laid with it. The bot
    // only claims piles it can pay for, so prefer that lay; if none is found
    // the turn ends in a discard and the pile simply goes back.
    if (game.pileTakenBy === seat) {
      const pay = bestMove(game, seat);
      if (pay?.kind === "meld") {
        return {
          type: "meld",
          meldId: pay.meldId,
          rank: pay.rank,
          cardIds: pay.cardIds,
          ...(pay.meldId === null && pay.plan?.[0]?.shape === "run"
            ? { shape: "run" as const, startSuit: pay.plan[0].startSuit }
            : {}),
        };
      }
    }
    // A wild swap is a legal meld: it pays a wild back into hand. Take one
    // before discarding, or the meld-before-discard rule would stall.
    if (game.drewFromStock && !game.meldedThisTurn) {
      const swap = wildSwaps(game, seat)[0];
      if (swap) return { type: "take-wild", ...swap };
    }
    const move = bestMove(game, seat);
    if (move?.kind === "meld") {
      // A new run must say so, or the engine would read it as a set.
      return {
        type: "meld",
        meldId: move.meldId,
        rank: move.rank,
        cardIds: move.cardIds,
        ...(move.meldId === null && move.plan?.[0]?.shape === "run"
          ? { shape: "run" as const, startSuit: move.plan[0].startSuit }
          : {}),
      };
    }
    // A hand of one that cannot go out is not a dead end: pass the turn by
    // discarding nothing useful — the engine refuses the last card, so the bot
    // instead ends its turn via a "pass" discard of a card it just drew is not
    // possible either. The engine handles this through go-out checks; if no
    // discard is legal the caller stops and a human keeps the turn.
    if (move?.kind === "discard") return { type: "discard", cardId: move.cardId };
    // The engine waives meld-before-discard only when nothing can be melded,
    // so a discard after a stock draw is refused while that is false. A
    // claimed pile with no paying lay is the one exception: the discard sends
    // it back, which is the intended way out.
    if (game.pileTakenBy !== seat && game.drewFromStock && !game.meldedThisTurn && hasLegalMeld(game, seat)) return null;
    const cardId = discardPick(game, seat);
    if (!cardId) return null;
    // A single card that cannot go out: pass instead of trying a discard the
    // engine would refuse.
    if (player.hand.length === 1) return { type: "pass" };
    return { type: "discard", cardId };
  }

  return null;
}

/**
 * Run one bot turn to completion (draw, every meld bestMove offers, discard)
 * against the live state. Returns false if the bot could not act at all, so
 * the caller can stop a runaway loop instead of spinning forever.
 *
 * The engine already waives meld-before-discard when nothing legal exists,
 * and bestMove never empties a hand without a canasta, so the turn always ends
 * in a discard or the round ending.
 */
export function playBotTurn(game: GameState, seat: number): GameState | null {
  // applyAction is pure: it returns a fresh state, so the caller must take the
  // result rather than expecting `game` to change under it.
  let state = game;
  let acted = false;
  for (let guard = 0; guard < 24; guard++) {
    if (state.currentSeat !== seat || state.phase !== "playing") break;
    const action = botAction(state, seat);
    if (!action) break;
    // A refused action leaves the hand untouched, so repeating it would loop
    // until the guard runs out and pin the turn on this seat.
    const before = state.seats[seat]?.hand.map((c) => c.id).join(",") ?? "";
    const res = applyAction(state, seat, action);
    if (!res.ok || !res.state) break;
    const after = res.state.seats[seat]?.hand.map((c) => c.id).join(",") ?? "";
    // Nothing may repeat unchanged. A meld that changed nothing means the bot
    // proposed the same move twice; discard instead of stalling.
    if (state.stage === "mustMeldOrDiscard" && res.state.stage === "mustMeldOrDiscard" && before === after) {
      const cardId = discardPick(state, seat);
      if (!cardId) break;
      const out = applyAction(state, seat, { type: "discard", cardId });
      if (!out.ok || !out.state) break;
      state = out.state;
      acted = true;
      break;
    }
    state = res.state;
    acted = true;
  }
  return acted ? state : null;
}