// Derives what a given player is allowed to see and do.

import { sortHand } from "./cards.ts";
import { canPickUpDiscard } from "./rules/engine.ts";
import type {
  ClientView,
  GameState,
  GameView,
  MeldView,
  Room,
  RoomView,
} from "./types.ts";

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

export function buildGameView(game: GameState): GameView {
  const melds: MeldView[][] = game.teams.map((t) =>
    t.melds.map((m) => ({
      id: m.id,
      rank: m.rank,
      cards: m.cards,
      canasta: m.canasta,
      locked: m.locked === true || m.canasta,
    })),
  );
  return {
    roundId: game.roundId,
    phase: game.phase,
    round: game.round,
    rules: game.rules,
    currentSeat: game.currentSeat,
    stage: game.stage,
    pendingRedThreeDraw: 0,
    mustMeldAfterDraw: game.mustMeldAfterDraw,
    seatCounts: game.seats.map((s) => (s ? s.hand.length + s.heldWilds.length : 0)),
    melds,
    meldValues: game.teams.map((t) => t.meldValue),
    teamScores: game.teams.map((t) => t.score),
    onBoard: game.teams.map((t) => t.onBoard),
    discardTop: game.discard[game.discard.length - 1] ?? null,
    discardCount: game.discard.length,
    discards: game.discard.map((card, i) => ({ seat: game.discardSeats[i] ?? -1, card })),
    pileTakenBy: game.pileTakenBy ?? null,
    stockCount: game.stock.length,
    redThrees: game.redThrees,
    firstTurn: game.firstTurn,
    discardPickupAllowed: canPickUpDiscard(game, game.currentSeat),
    lastAction: game.lastAction,
    scores: game.scores,
    seatTeams: game.seatTeams,
  };
}

export function buildClientView(room: Room, seat: number | null): ClientView {
  const game = room.game;
  return {
    room: buildRoomView(room, seat),
    game: game ? buildGameView(game) : null,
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