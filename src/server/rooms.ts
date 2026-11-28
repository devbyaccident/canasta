// Room lifecycle: creation, invite codes, seating, partner pairing and the
// transition into a game. All mutations go through these helpers so the
// server can snapshot state after each change.
//
// Partner pairing is a hidden "draft": when the host creates the room each
// player picks the code (A–D for 4 seats, A–F for 6) of the person they want
// as partner.

import { randomId } from "../shared/util.ts";
import type { GameRules, PairingProposal, Room, SeatInfo } from "../shared/types.ts";
import { normalizeRules } from "../shared/rules/rules.ts";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Code labels shown in the lobby: A, B, C, D (4 seats) or A–F (6). */
export function slotLabel(slot: number): string {
  return String.fromCharCode("A".charCodeAt(0) + slot);
}

export function makeCode(): string {
  let code = "";
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return code;
}

export function createRoom(maxPlayers: 4 | 6, rules?: Partial<GameRules>): Room {
  const now = Date.now();
  return {
    id: randomId(),
    code: makeCode(),
    hostSeat: 0,
    seats: Array.from({ length: maxPlayers }, () => null),
    maxPlayers,
    rules: normalizeRules(rules).rules,
    phase: "lobby",
    pairing: [],
    teams: [],
    game: null,
    createdAt: now,
    updatedAt: now,
  };
}

/** Seat a player at the next free seat (or a requested one). */
export function seatPlayer(room: Room, name: string, seat?: number, isBot = false): SeatInfo | string {
  const trimmed = name.trim().slice(0, 20);
  if (trimmed.length === 0) return "Please enter a name.";
  if (room.seats.some((s) => s && s.name.toLowerCase() === trimmed.toLowerCase())) {
    return "That name is already in this room.";
  }
  const free = room.seats.map((s, i) => (s === null ? i : -1)).filter((i) => i >= 0);
  if (free.length === 0) return "This room is full.";
  const target = seat !== undefined && room.seats[seat] === null ? seat : free[0]!;
  const info: SeatInfo = {
    seat: target,
    name: trimmed,
    token: randomId(),
    joinedAt: Date.now(),
    connected: !isBot,
    lastSeen: Date.now(),
  };
  if (isBot) info.isBot = true;
  room.seats[target] = info;
  if (room.seats[room.hostSeat] === null) room.hostSeat = target;
  room.updatedAt = Date.now();
  return info;
}

export function removeSeat(room: Room, seat: number): void {
  room.seats[seat] = null;
  if (room.hostSeat === seat) {
    const next = room.seats.findIndex((s) => s !== null);
    room.hostSeat = next === -1 ? 0 : next;
  }
  room.pairing = room.pairing.filter((p) => p.fromSeat !== seat && p.toSeat !== seat);
  room.updatedAt = Date.now();
}

/** Names "Bot 1", "Bot 2", … skipping numbers already in the room. */
function nextBotName(room: Room): string {
  const taken = new Set(room.seats.filter((s) => s?.isBot).map((s) => s!.name));
  for (let n = 1; n <= 99; n++) {
    const name = `Bot ${n}`;
    if (!taken.has(name)) return name;
  }
  return "Bot";
}

/**
 * Host action: seat a bot in `seat` (or the first free seat). Bots never pick
 * partners, so their pairing only happens when a human picks them.
 */
export function addBot(room: Room, seat?: number): SeatInfo | string {
  const free = room.seats.map((s, i) => (s === null ? i : -1)).filter((i) => i >= 0);
  if (free.length === 0) return "This room is full.";
  const target = seat !== undefined && room.seats[seat] === null ? seat : free[0]!;
  const info = seatPlayer(room, nextBotName(room), target, true);
  if (typeof info === "string") return info;
  room.updatedAt = Date.now();
  return info;
}

/**
 * Host action: unseat a bot. Any pick involving it is dropped, so the human
 * who picked it is free to choose someone else.
 */
export function removeBot(room: Room, seat: number): string | null {
  const info = room.seats[seat];
  if (!info) return "That seat is empty.";
  if (!info.isBot) return "Only bots can be removed.";
  room.seats[seat] = null;
  room.pairing = room.pairing.filter((p) => p.fromSeat !== seat && p.toSeat !== seat);
  room.updatedAt = Date.now();
  return null;
}

/** True when every seated player has a partner. */
export function allPaired(room: Room): boolean {
  const seats = room.seats.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);
  return seats.length >= 2 && seats.every((s) => partnerOf(room, s) !== null);
}

export function findSeatByToken(room: Room, token: string): SeatInfo | null {
  return room.seats.find((s) => s?.token === token) ?? null;
}

export function isSeated(room: Room, seat: number): boolean {
  return !!room.seats[seat];
}

/**
 * Record this player's partner pick. A proposal only becomes a pair when two
 * players pick each other (`status: "proposed"` → mutual → `"accepted"`).
 */
export function proposePairing(room: Room, fromSeat: number, toSeat: number): string | null {
  if (fromSeat === toSeat) return "Pick someone else.";
  if (!room.seats[fromSeat] || !room.seats[toSeat]) return "That slot is empty.";
  room.pairing = room.pairing.filter((p) => p.fromSeat !== fromSeat);
  // A bot never picks anyone back, so tapping one is an instant partnership
  // (and the bot must drop any pick it would otherwise have made).
  if (room.seats[toSeat]!.isBot) {
    room.pairing = room.pairing.filter((p) => p.fromSeat !== toSeat);
    forcePair(room, fromSeat, toSeat);
    return null;
  }
  const proposal: PairingProposal = { fromSeat, toSeat, status: "proposed" };
  room.pairing.push(proposal);
  resolvePairs(room);
  room.updatedAt = Date.now();
  return null;
}

/** A pick that is returned by both players becomes an accepted pair. */
function resolvePairs(room: Room): void {
  for (const p of room.pairing) {
    const back = room.pairing.find((q) => q.fromSeat === p.toSeat && q.toSeat === p.fromSeat);
    if (back && p.status === "proposed" && back.status === "proposed") {
      p.status = "accepted";
      back.status = "accepted";
    }
  }
  // A mutual pair is final; the other side of it no longer needs its own entry.
  for (const p of room.pairing) {
    if (p.status === "accepted") {
      const back = room.pairing.find((q) => q.fromSeat === p.toSeat && q.toSeat === p.fromSeat);
      if (back && back !== p) back.status = "accepted";
    }
  }
}

/** Pair two players directly (host action / testing). */
export function forcePair(room: Room, a: number, b: number): void {
  room.pairing = room.pairing.filter((p) => p.fromSeat !== a && p.fromSeat !== b);
  room.pairing.push({ fromSeat: a, toSeat: b, status: "accepted" });
  room.pairing.push({ fromSeat: b, toSeat: a, status: "accepted" });
  room.updatedAt = Date.now();
}

/**
 * Host pairing: bind two seated players together, or undo it. Both picks are
 * written as accepted, so the pair stands without either player tapping.
 */
export function hostPair(room: Room, a: number, b: number): string | null {
  if (a === b) return "Pick two different seats.";
  if (!room.seats[a] || !room.seats[b]) return "Both seats need a player first.";
  if (partnerOf(room, a) !== null || partnerOf(room, b) !== null) {
    return "One of those players already has a partner.";
  }
  forcePair(room, a, b);
  return null;
}

/** Host unpairing: drop both sides of a pair and any pending pick. */
export function hostUnpair(room: Room, a: number, b: number): string | null {
  if (partnerOf(room, a) !== b) return "Those two are not partners.";
  room.pairing = room.pairing.filter(
    (p) => !((p.fromSeat === a && p.toSeat === b) || (p.fromSeat === b && p.toSeat === a)),
  );
  room.updatedAt = Date.now();
  return null;
}

/** Drop this player's own pick (re-draft). */
export function withdrawPairing(room: Room, seat: number): void {
  room.pairing = room.pairing.filter((p) => p.fromSeat !== seat);
  room.updatedAt = Date.now();
}

/** The accepted partner of a seat, or null. */
export function partnerOf(room: Room, seat: number): number | null {
  const p = room.pairing.find((x) => x.fromSeat === seat && x.status === "accepted");
  return p ? p.toSeat : null;
}

/** The seat this seat picked, regardless of whether it was returned. */
export function pickOf(room: Room, seat: number): number | null {
  return room.pairing.find((p) => p.fromSeat === seat)?.toSeat ?? null;
}

/**
 * Hidden draft: randomly assign each player's pick to a recipient so the picks
 * form a permutation, then resolve it. Useful for "auto-pair" and as the
 * basis for tests.
 */
export function autoPair(room: Room): void {
  const seats = room.seats.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);
  const shuffled = seats.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = tmp;
  }
  room.pairing = shuffled.map((from, i) => ({
    fromSeat: from,
    toSeat: shuffled[(i + 1) % shuffled.length]!,
    status: "proposed" as const,
  }));
  resolvePairs(room);
  // If the random permutation is not an involution, reset to a simple pairing.
  const allAccepted = seats.every((s) => partnerOf(room, s) !== null);
  if (!allAccepted || seats.length % 2 !== 0) {
    room.pairing = [];
    for (let i = 0; i + 1 < seats.length; i += 2) {
      forcePair(room, seats[i]!, seats[i + 1]!);
    }
  }
  room.updatedAt = Date.now();
}

/**
 * Turn the lobby into teams. Partners are one "team". A team of 2 for a
 * 4-player game, a team of 2 for a 6-player game (three pairs play against
 * each other). Any unpaired seat is an error the host must fix.
 */
export function buildTeams(room: Room): number[][] | string {
  const seats = room.seats.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);
  if (seats.length !== room.maxPlayers) return "All seats must be filled before starting.";
  const isBot = (seat: number) => room.seats[seat]?.isBot === true;
  const teams: number[][] = [];
  const seen = new Set<number>();
  for (const seat of seats) {
    if (seen.has(seat)) continue;
    const partner = partnerOf(room, seat);
    if (partner !== null && !seen.has(partner)) {
      teams.push([seat, partner]);
      seen.add(seat);
      seen.add(partner);
      continue;
    }
    // Short-handed start (the server filled empty seats with bots): pair with
    // the nearest free seat, preferring another bot so a lone human does not
    // get two robot partners while bots team up with each other.
    // Left-over bots team up with each other; a left-over human needs a
    // partner (pick someone, or add a bot to play with).
    if (!isBot(seat)) {
      return `${room.seats[seat]!.name} has not been paired with anyone.`;
    }
    const mate = seats.find((s) => !seen.has(s) && s !== seat && isBot(s));
    if (mate === undefined) {
      return `${room.seats[seat]!.name} has not been paired with anyone.`;
    }
    teams.push([seat, mate]);
    seen.add(seat);
    seen.add(mate);
  }
  return teams;
}