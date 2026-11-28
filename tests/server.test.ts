import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/server/persistence.ts";
import { createRoom, seatPlayer } from "../src/server/rooms.ts";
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