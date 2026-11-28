import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/server/persistence.ts";
import { buildTeams, createRoom, proposePairing, seatPlayer } from "../src/server/rooms.ts";
import { playBotTurn } from "../src/server/bots.ts";
import { createGame } from "../src/shared/rules/engine.ts";
import { buildDeck } from "../src/shared/cards.ts";
import { DEFAULT_RULES } from "../src/shared/rules/rules.ts";
import { addSubscription, exportSubscriptions, initPush, notifyTurn, removeSubscriptions } from "../src/server/push.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "canasta-test-"));
}

test("store saves a room atomically and loads it back", async () => {
  const dir = await tempDir();
  try {
    const store = new Store(join(dir, "rooms"));
    await store.init();
    const room = createRoom(4);
    seatPlayer(room, "Ann");
    await store.save(room);
    const loaded = await store.loadAll();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]!.code, room.code);
    assert.equal(loaded[0]!.seats[0]!.name, "Ann");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rapid saves coalesce without leaving temp files behind", async () => {
  const dir = await tempDir();
  try {
    const store = new Store(join(dir, "rooms"));
    await store.init();
    const room = createRoom(4);
    seatPlayer(room, "Ann");
    await Promise.all([1, 2, 3, 4, 5].map(() => store.save(room)));
    const files = await readdir(join(dir, "rooms"));
    assert.deepEqual(files, [`${room.id}.json`]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("push keys are generated once and reused", async () => {
  const dir = await tempDir();
  try {
    const first = await initPush(dir, "mailto:test@example.com");
    const second = await initPush(dir, "mailto:test@example.com");
    assert.ok(first.publicKey.length > 40);
    assert.equal(first.publicKey, second.publicKey);
    assert.notEqual(first.publicKey, first.privateKey);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("subscriptions are stored per seat, deduplicated and removable", async () => {
  const dir = await tempDir();
  try {
    await initPush(dir, "mailto:test@example.com");
    const room = createRoom(4);
    const sub = { endpoint: "https://push.example/1", keys: { p256dh: "a", auth: "b" } };
    assert.equal(addSubscription(room, 0, sub), null);
    assert.equal(addSubscription(room, 0, sub), null);
    addSubscription(room, 1, { endpoint: "https://push.example/2", keys: { p256dh: "c", auth: "d" } });
    assert.equal(exportSubscriptions(room).length, 2);
    removeSubscriptions(room, 0);
    assert.deepEqual(
      exportSubscriptions(room).map((s) => s.seat),
      [1],
    );
    assert.match(String(addSubscription(room, 2, { endpoint: "x" })), /Invalid/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("notifying a seat without subscriptions is a no-op", async () => {
  const dir = await tempDir();
  try {
    await initPush(dir, "mailto:test@example.com");
    const room = createRoom(4);
    seatPlayer(room, "Ann");
    assert.equal(await notifyTurn(room, 0, "your turn", "/game.html"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("room rules survive create, save and load; old saves fall back to defaults", async () => {
  const dir = await tempDir();
  try {
    const store = new Store(join(dir, "rooms"));
    await store.init();
    const room = createRoom(4, { targetScore: 3000, handSize: 9 });
    seatPlayer(room, "Ann");
    await store.save(room);

    const loaded = await store.loadAll();
    assert.equal(loaded[0]!.rules.targetScore, 3000);
    assert.equal(loaded[0]!.rules.handSize, 9);
    assert.equal(loaded[0]!.rules.canastaSize, 7);

    // A save written before rules existed: no rules key at all.
    const legacy = JSON.parse(JSON.stringify(room));
    delete legacy.rules;
    await writeFile(join(dir, "rooms", `${room.id}.json`), JSON.stringify(legacy));
    const reread = await store.loadAll();
    assert.deepEqual(reread[0]!.rules, DEFAULT_RULES);

    // A save from before runs existed keeps its melds as sets.
    const older = JSON.parse(JSON.stringify(room));
    older.rules = { runsAllowed: true };
    older.game = createGame({ names: ["A", "B", "C", "D"], teams: [[0, 2], [1, 3]], deck: buildDeck() });
    older.game.teams[0]!.melds = [{ id: "k", rank: "K", cards: [], canasta: false, closed: true }];
    delete older.game.teams[0]!.melds[0].shape;
    await writeFile(join(dir, "rooms", `${room.id}.json`), JSON.stringify(older));
    const shaped = await store.loadAll();
    assert.equal(shaped[0]!.game!.teams[0]!.melds[0]!.shape, "set", "legacy meld should load as a set");
    assert.equal("runsAllowed" in shaped[0]!.rules, false, "a dropped rule key is normalised away");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a bot plays its whole turn and never stalls", () => {
  // Two humans, two bots: seat 0 draws for each bot turn and checks progress.
  const game = createGame({ names: ["A", "B", "Bot 3", "Bot 4"], teams: [[0, 2], [1, 3]], deck: buildDeck() });
  game.seats[0]!.isBot = true;
  game.seats[1]!.isBot = true;
  game.seats[2]!.isBot = true;
  game.seats[3]!.isBot = true;
  let state = game;
  let turns = 0;
  for (let i = 0; i < 400 && state.phase === "playing"; i++) {
    const seat = state.currentSeat;
    const next = playBotTurn(state, seat);
    assert.ok(next, `bot at seat ${seat} could not act on turn ${i}`);
    state = next!;
    turns++;
    if (state.phase === "playing") {
      assert.notEqual(state.currentSeat, seat, "a bot turn must hand the turn on");
    }
  }
  assert.ok(turns > 20, `only ${turns} bot turns ran`);
});

test("short-handed start fills empty seats with bots and deals", () => {
  const room = createRoom(4);
  seatPlayer(room, "Ann");
  seatPlayer(room, "Ben");
  for (const [seat, info] of room.seats.entries()) {
    if (info) continue;
    room.seats[seat] = { seat, name: `Bot ${seat + 1}`, token: "", joinedAt: 0, connected: false, lastSeen: 0, isBot: true };
  }
  // The two humans must pick each other; the bots team up on their own.
  assert.equal(proposePairing(room, 0, 1), null);
  assert.equal(proposePairing(room, 1, 0), null);
  const teams = buildTeams(room);
  assert.ok(Array.isArray(teams), String(teams));
  assert.deepEqual(teams, [[0, 1], [2, 3]]);
  const game = createGame({ names: room.seats.map((s) => s!.name), teams: teams as number[][], rules: room.rules });
  assert.equal(game.seats.length, 4);
  for (const seat of game.seats) assert.equal(seat?.hand.length, room.rules.handSize);
});
