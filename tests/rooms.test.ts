import { test } from "node:test";
import assert from "node:assert/strict";
import {
  autoPair,
  buildTeams,
  createRoom,
  findSeatByToken,
  partnerOf,
  pickOf,
  proposePairing,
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

test("buildTeams falls back to an unpicked seat only when it can complete", () => {
  // One mutual pair plus a host who never picked: everyone still gets a
  // partner to pair with, in seat order.
  const room = roomOf(4);
  pair(room, 0, 2);
  assert.deepEqual(buildTeams(room), [[0, 2], [1, 3]]);
});

test("buildTeams pairs humans with each other before bots", () => {
  const room = roomOf(4);
  // Seats 2 and 3 are bots (short-handed start), nobody picked anyone.
  for (const seat of [2, 3]) room.seats[seat]!.isBot = true;
  assert.deepEqual(buildTeams(room), [[0, 1], [2, 3]]);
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