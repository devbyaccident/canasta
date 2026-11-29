// Derives what a given player is allowed to see and do.

import { isWild, sortHand } from "./cards.ts";
import { canPickUpDiscard, claimedTopCard } from "./rules/engine.ts";
import { runBounds, runSpan } from "./rules/validate.ts";
import type {
  Card,
  ClientView,
  GameState,
  GameView,
  MeldView,
  Rank,
  Room,
  RoomView,
  Suit,
} from "./types.ts";

const SUIT_GLYPH: Record<Suit, string> = { S: "♠", H: "♥", D: "♦", C: "♣" };

/** "5–9 ♥" for a run, or its lowest card alone when it has one rank. */
export function runLabel(cards: Card[], wildSlots?: Record<string, Rank>): string {
  // A stated wild sits outside the naturals, so the span has to include it.
  const stated = wildSlots && Object.keys(wildSlots).length > 0 ? runSpan(cards, undefined, wildSlots) : null;
  const bounds = stated ? { low: stated.low, high: stated.high } : runBounds(cards);
  if (!bounds) return "";
  const suit: Suit | "J" | undefined = cards.find((c) => !isWild(c))?.suit;
  const glyph = suit && suit !== "J" ? ` ${SUIT_GLYPH[suit]}` : "";
  return bounds.low === bounds.high ? `${bounds.low}${glyph}` : `${bounds.low}–${bounds.high}${glyph}`;
}

export function slotLabel(slot: number): string {
  return String.fromCharCode("A".charCodeAt(0) + slot);
}

export function buildRoomView(room: Room, seat: number | null): RoomView {
  const pairing = room.pairing.filter((p) => p.status === "accepted");
  const mine = seat === null ? null : room.pairing.find((p) => p.fromSeat === seat);
  const pair = seat === null ? null : pairing.find((p) => p.fromSeat === seat || p.toSeat === seat);
  return {
    id: room.id,
    code: room.code,
    hostSeat: room.hostSeat,
    maxPlayers: room.maxPlayers,
    rules: room.rules,
    phase: room.phase,
    seats: room.seats.map((s) =>
      s ? { seat: s.seat, name: s.name, connected: s.connected, isBot: s.isBot === true } : null,
    ),
    pairing,
    teams: room.teams,
    labels: room.seats.map((_, i) => slotLabel(i)),
    myPick: mine?.toSeat ?? null,
    myPartner: pair ? (pair.fromSeat === seat ? pair.toSeat : pair.fromSeat) : null,
  };
}

/**
 * Swap seat references ("Seat 2", "Seat 2's") in a log line for the names a
 * viewer should see. Used for game events, which the engine words generically
 * so the name rule can live here.
 */
export function maskLog(text: string, nameOf: (seat: number) => string): string {
  return text.replace(/\bSeat (\d+)\b/g, (_, n: string) => {
    const seat = Number(n) - 1;
    return seat >= 0 ? nameOf(seat) : _;
  });
}

/**
 * The game as one player sees it. `viewer` is null for a shared view (the log
 * then uses seat labels); when set, names are shown for your own seat and,
 * unless the room hides them, for everyone.
 */
export function buildGameView(game: GameState, viewer: number | null = null): GameView {
  const hide = game.rules.hideNames === true;
  const nameOf = (seat: number): string => {
    const name = game.seats[seat]?.name;
    if (!name) return seat >= 0 ? `Player ${slotLabel(seat)}` : "Nobody";
    return hide && seat !== viewer ? `Player ${slotLabel(seat)}` : name;
  };
  const melds: MeldView[][] = game.teams.map((t) =>
    t.melds.map((m) => {
      const shape = m.shape === "run" ? "run" : "set";
      const view: MeldView = {
        id: m.id,
        rank: m.rank,
        shape,
        cards: m.cards,
        canasta: m.canasta,
        locked: m.locked === true || m.canasta,
      };
      if (shape === "run") {
        const natural = m.cards.find((c) => !isWild(c) && c.rank !== "JOKER");
        view.startSuit = m.startSuit ?? (natural?.suit as Suit | undefined);
        view.runLabel = runLabel(m.cards, m.wildSlots);
      }
      return view;
    }),
  );
  return {
    roundId: game.roundId,
    phase: game.phase,
    round: game.round,
    rules: game.rules,
    currentSeat: game.currentSeat,
    stage: game.stage,
    pendingRedThreeDraw: 0,
    seatCounts: game.seats.map((s) => (s ? s.hand.length + s.heldWilds.length : 0)),
    melds,
    meldValues: game.teams.map((t) => t.meldValue),
    teamScores: game.teams.map((t) => t.score),
    onBoard: game.teams.map((t) => t.onBoard),
    discardTop: game.discard[game.discard.length - 1] ?? null,
    discardCount: game.discard.length,
    discards: game.discard.map((card, i) => ({ seat: game.discardSeats[i] ?? -1, card })),
    pileTakenBy: game.pileTakenBy ?? null,
    pileClaimTop: claimedTopCard(game),
    stockCount: game.stock.length,
    redThrees: game.redThrees,
    firstTurn: game.firstTurn,
    // Asked for the viewer, not the current seat: a redacted view is handed
    // to the player who must decide, and the old answer was another seat's.
    discardPickupAllowed: viewer === null ? false : canPickUpDiscard(game, viewer),
    lastAction: game.lastAction ? maskLog(game.lastAction, nameOf) : null,
    log: (game.log ?? []).map((e) => ({ round: e.round, text: maskLog(e.text, nameOf) })),
    scores: game.scores,
    seatTeams: game.seatTeams,
  };
}

export function buildClientView(room: Room, seat: number | null): ClientView {
  const game = room.game;
  return {
    room: buildRoomView(room, seat),
    game: game ? buildGameView(game, seat) : null,
    me:
      seat !== null && game?.seats[seat]
        ? {
            seat,
            hand: sortHand([...game.seats[seat]!.hand, ...game.seats[seat]!.heldWilds]),
            teamIndex: game.seatTeams[seat] ?? 0,
          }
        : seat !== null
          ? { seat, hand: [], teamIndex: room.teams.findIndex((t) => t.includes(seat)) }
          : null,
  };
}

/** Hand count including held wilds. */
export function handSize(game: GameState, seat: number): number {
  const p = game.seats[seat];
  return p ? p.hand.length + p.heldWilds.length : 0;
}