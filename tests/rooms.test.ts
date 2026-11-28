import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addBot,
  autoPair,
  buildTeams,
  createRoom,
  findSeatByToken,
  hostPair,
  hostUnpair,
  partnerOf,
  pickOf,
  proposePairing,
  removeBot,
  removeSeat,
  seatPlayer,
  slotLabel,
  withdrawPairing,
} from "../src/server/rooms.ts";
import type { Room, SeatInfo } from "../src/shared/types.ts";

function roomOf(n: 4 | 6): Room {
  const room = createRoom(n);
  const names = ["Ann", "Ben", "Cyd", "Dee", "Eve", "Fay"].slice(0, n);
  for (const name of names) {
    const res = seatPlayer(room, name);
    assert.equal(typeof res, "object", String(res));
  }
  return room;
}

/** Empty a seat the way a player leaving would. */
function free(room: Room, seat: number): void {
  removeSeat(room, seat);
}

function pair(room: Room, a: number, b: number) {
  assert.equal(proposePairing(room, a, b), null);
  assert.equal(proposePairing(room, b, a), null);
}

test("slot labels run A..D or A..F", () => {
  assert.equal(slotLabel(0), "A");
  assert.equal(slotLabel(3), "D");
  assert.equal(slotLabel(5), "F");
});

test("seat count is fixed and invite tokens are unique", () => {
  const room = roomOf(4);
  const seats = room.seats.filter((s): s is SeatInfo => s !== null);
  assert.equal(seats.length, 4);
  assert.equal(new Set(seats.map((s) => s.token)).size, 4);
  assert.ok(findSeatByToken(room, seats[2]!.token));
});

test("names are unique and trimmed", () => {
  const room = createRoom(6);
  assert.equal(typeof seatPlayer(room, "  Ann  "), "object");
  assert.match(String(seatPlayer(room, "ann")), /already/);
  assert.equal(room.seats[0]!.name, "Ann");
});

test("a full room refuses more players", () => {
  const room = roomOf(4);
  assert.match(String(seatPlayer(room, "Zed")), /full/);
});

test("a one-sided pick is not yet a pair", () => {
  const room = roomOf(4);
  proposePairing(room, 0, 2);
  assert.equal(pickOf(room, 0), 2);
  assert.equal(partnerOf(room, 0), null);
});

test("mutual picks make an accepted pair", () => {
  const room = roomOf(4);
  proposePairing(room, 0, 2);
  proposePairing(room, 2, 0);
  assert.equal(partnerOf(room, 0), 2);
  assert.equal(partnerOf(room, 2), 0);
});

test("changing your pick withdraws the old one", () => {
  const room = roomOf(4);
  proposePairing(room, 0, 2);
  proposePairing(room, 0, 1);
  assert.equal(pickOf(room, 0), 1);
  assert.equal(partnerOf(room, 0), null);
});

test("withdrawing a pick is allowed until cards are dealt", () => {
  const room = roomOf(4);
  proposePairing(room, 0, 2);
  withdrawPairing(room, 0);
  assert.equal(pickOf(room, 0), null);
});

test("buildTeams refuses a human who has not picked anyone", () => {
  const room = roomOf(4);
  pair(room, 0, 2);
  assert.match(String(buildTeams(room)), /Ben has not been paired/);
});

test("buildTeams refuses an unpaired human but lets leftover bots team up", () => {
  const room = roomOf(4);
  // Seats 2 and 3 are bots (short-handed start), nobody picked anyone.
  for (const seat of [2, 3]) room.seats[seat]!.isBot = true;
  assert.match(String(buildTeams(room)), /Ann has not been paired/);
  pair(room, 0, 1);
  assert.deepEqual(buildTeams(room), [[0, 1], [2, 3]]);
});

test("a human paired with a bot starts even without full seats", () => {
  const room = roomOf(4);
  free(room, 2);
  free(room, 3);
  addBot(room, 2);
  addBot(room, 3);
  pair(room, 0, 1);
  proposePairing(room, 0, 2);
  proposePairing(room, 1, 2); // bot 2 is now taken by seat 0
  proposePairing(room, 1, 3);
  assert.deepEqual(buildTeams(room), [[0, 2], [1, 3]]);
});

test("six seats with two bots form three teams including the bots", () => {
  const room = roomOf(6);
  for (const seat of [4, 5]) room.seats[seat]!.isBot = true;
  autoPair(room);
  const teams = buildTeams(room) as number[][];
  assert.equal(teams.length, 3);
  assert.deepEqual(teams.flat().sort(), [0, 1, 2, 3, 4, 5]);
  assert.ok(teams.some((t) => t.includes(4)), "a bot is on a team");
});

test("four players form two teams of two", () => {
  const room = roomOf(4);
  pair(room, 0, 2);
  pair(room, 1, 3);
  assert.deepEqual(buildTeams(room), [[0, 2], [1, 3]]);
});

test("six players form three teams of two", () => {
  const room = roomOf(6);
  autoPair(room);
  const teams = buildTeams(room);
  assert.ok(Array.isArray(teams), String(teams));
  assert.equal((teams as number[][]).length, 3);
  assert.deepEqual((teams as number[][]).flat().sort(), [0, 1, 2, 3, 4, 5]);
});

test("auto-pair accepts every player", () => {
  for (const n of [4, 6] as const) {
    const room = roomOf(n);
    autoPair(room);
    for (let s = 0; s < n; s++) assert.notEqual(partnerOf(room, s), null, `seat ${s} of ${n}`);
  }
});

test("leaving frees the seat and drops that player's picks", () => {
  const room = roomOf(4);
  proposePairing(room, 0, 2);
  proposePairing(room, 3, 2);
  removeSeat(room, 2);
  assert.equal(room.seats[2], null);
  assert.equal(room.pairing.length, 0);
});

test("host moves when the host leaves", () => {
  const room = roomOf(4);
  assert.equal(room.hostSeat, 0);
  removeSeat(room, 0);
  assert.equal(room.hostSeat, 1);
});
test("a bot added to the lobby picks no partner; a human who picks it pairs at once", () => {
  const room = roomOf(4);
  free(room, 2);
  const bot = addBot(room, 2);
  if (typeof bot === "string") assert.fail(bot);
  assert.equal(typeof bot, "object");
  assert.equal(room.seats[2]!.isBot, true);
  assert.equal(room.seats[2]!.connected, false);
  assert.equal(room.seats[2]!.name, "Bot 1");
  assert.equal(partnerOf(room, 2), null, "bots never pick on their own");

  proposePairing(room, 0, 2);
  assert.equal(partnerOf(room, 0), 2);
  assert.equal(partnerOf(room, 2), 0);
});

test("bots take the lowest free bot name and refuse a full room", () => {
  const room = roomOf(4);
  free(room, 1);
  const first = addBot(room);
  if (typeof first === "string") assert.fail(first);
  assert.equal(first.name, "Bot 1");
  free(room, 2);
  const second = addBot(room);
  if (typeof second === "string") assert.fail(second);
  assert.equal(second.name, "Bot 2");
  const full = addBot(room);
  assert.equal(typeof full, "string");
});

test("removing a bot frees the seat and drops the human's pick", () => {
  const room = roomOf(4);
  free(room, 1);
  addBot(room, 1);
  proposePairing(room, 3, 1);
  assert.equal(partnerOf(room, 3), 1);
  assert.equal(removeBot(room, 1), null);
  assert.equal(room.seats[1], null);
  assert.equal(partnerOf(room, 3), null);
  assert.equal(pickOf(room, 3), null);
  // A real player cannot be removed as a bot.
  assert.match(String(removeBot(room, 0)), /Only bots/);
});

test("bots pair with each other; an unpaired human still blocks the start", () => {
  const room = roomOf(4);
  for (const seat of [2, 3]) {
    free(room, seat);
    addBot(room, seat);
  }
  // Seats 0 and 1 are humans who never picked anyone: refused.
  assert.match(String(buildTeams(room)), /has not been paired/);
  pair(room, 0, 1);
  assert.deepEqual(buildTeams(room), [[0, 1], [2, 3]]);
});

// ---------------------------------------------------------------------------
// Host pairing (the toggle beside "Add bot")
// ---------------------------------------------------------------------------

test("host pairing binds two humans without either picking", () => {
  const room = roomOf(4);
  assert.equal(hostPair(room, 0, 1), null);
  assert.equal(partnerOf(room, 0), 1);
  assert.equal(partnerOf(room, 1), 0);
  // Neither player tapped anything, yet both reads as an accepted pick.
  assert.equal(pickOf(room, 0), 1);
  assert.equal(pickOf(room, 1), 0);
  // The host can finish the rest of the table the same way.
  assert.equal(hostPair(room, 2, 3), null);
  assert.deepEqual(buildTeams(room), [[0, 1], [2, 3]]);
});

test("host pairing works the same for bots", () => {
  const room = roomOf(4);
  free(room, 2);
  free(room, 3);
  addBot(room, 2);
  addBot(room, 3);
  assert.equal(hostPair(room, 0, 3), null);
  assert.equal(hostPair(room, 2, 1), null);
  assert.equal(partnerOf(room, 3), 0);
  assert.equal(partnerOf(room, 2), 1);
});

test("host pairing refuses bad seats and players who already have a partner", () => {
  const room = roomOf(4);
  const empty = roomOf(4);
  free(empty, 2);
  assert.match(String(hostPair(empty, 0, 2)), /Both seats/);
  assert.match(String(hostPair(room, 0, 0)), /different/);
  assert.equal(hostPair(room, 0, 1), null);
  assert.match(String(hostPair(room, 1, 2)), /already has a partner/);
  assert.equal(partnerOf(room, 1), 0, "the existing pair is untouched");
});

test("host unpairing drops both sides and any pending pick", () => {
  const room = roomOf(4);
  hostPair(room, 0, 1);
  assert.match(String(hostUnpair(room, 0, 2)), /not partners/);
  assert.equal(hostUnpair(room, 1, 0), null);
  assert.equal(partnerOf(room, 0), null);
  assert.equal(partnerOf(room, 1), null);
  assert.equal(pickOf(room, 0), null);
  // Freed players can be paired again, either by the host or by each other.
  assert.equal(hostPair(room, 0, 2), null);
  assert.equal(proposePairing(room, 1, 3), null);
  assert.equal(partnerOf(room, 1), null, "a human pick still waits for a reply");
});
