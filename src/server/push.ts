// Web Push (VAPID) for "it's your turn" notifications.
//
// Keys are generated once and kept in <dataDir>/vapid.json. Subscriptions are
// stored per room on the room record itself (see pushSubs), so they survive
// restarts together with everything else.

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import webpush from "web-push";
import type { Room } from "../shared/types.ts";

export interface PushKeys {
  publicKey: string;
  privateKey: string;
}

export interface PushSubscriptionRecord {
  seat: number;
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

let keys: PushKeys | null = null;

export async function initPush(dataDir: string, subject: string): Promise<PushKeys> {
  const file = join(dataDir, "vapid.json");
  await mkdir(dataDir, { recursive: true });
  if (existsSync(file)) {
    keys = JSON.parse(await readFile(file, "utf8")) as PushKeys;
  } else {
    const generated = webpush.generateVAPIDKeys();
    keys = { publicKey: generated.publicKey, privateKey: generated.privateKey };
    await writeFile(file, JSON.stringify(keys), { mode: 0o600 });
  }
  webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
  return keys;
}

export function publicKey(): string {
  return keys?.publicKey ?? "";
}

function subStore(room: Room): PushSubscriptionRecord[] {
  const r = room as Room & { pushSubs?: PushSubscriptionRecord[] };
  r.pushSubs ??= [];
  return r.pushSubs;
}

export function addSubscription(
  room: Room,
  seat: number,
  subscription: { endpoint?: string; keys?: { p256dh?: string; auth?: string } },
): string | null {
  if (!subscription?.endpoint || !subscription.keys?.p256dh || !subscription.keys.auth) {
    return "Invalid push subscription.";
  }
  const subs = subStore(room);
  const record: PushSubscriptionRecord = {
    seat,
    endpoint: subscription.endpoint,
    keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth },
  };
  const existing = subs.findIndex((s) => s.endpoint === record.endpoint);
  if (existing >= 0) subs[existing] = record;
  else subs.push(record);
  return null;
}

export function removeSubscriptions(room: Room, seat: number): void {
  const r = room as Room & { pushSubs?: PushSubscriptionRecord[] };
  r.pushSubs = (r.pushSubs ?? []).filter((s) => s.seat !== seat);
}

/**
 * Notify a seat that it is their turn. Returns true if at least one push was
 * accepted. Expired subscriptions are pruned.
 */
export async function notifyTurn(room: Room, seat: number, body: string, url: string): Promise<boolean> {
  if (!keys) return false;
  const subs = subStore(room).filter((s) => s.seat === seat);
  let delivered = false;
  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: sub.keys },
        JSON.stringify({ title: "Your turn — Canasta", body, url, tag: `room-${room.code}` }),
        { TTL: 600 },
      );
      delivered = true;
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        const all = subStore(room);
        const i = all.findIndex((s) => s.endpoint === sub.endpoint);
        if (i >= 0) all.splice(i, 1);
      } else {
        console.warn("[push] send failed", status ?? err);
      }
    }
  }
  return delivered;
}

export function exportSubscriptions(room: Room): PushSubscriptionRecord[] {
  return subStore(room);
}