// Minimal durable store: one JSON file per room, written atomically.
//
// Rooms are small (a lobby plus one game state) so a snapshot after every
// action is cheap. Writes are coalesced per room: at most one write in flight,
// and if more changes land meanwhile exactly one follow-up write is done.

import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Room } from "../shared/types.ts";
import { DEFAULT_RULES, normalizeRules } from "../shared/rules/rules.ts";

export class Store {
  readonly dir: string;
  private inFlight = new Map<string, Promise<void>>();
  private queued = new Set<string>();
  private latest = new Map<string, Room>();

  constructor(dir: string) {
    this.dir = dir;
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  private file(roomId: string): string {
    return join(this.dir, `${roomId}.json`);
  }

  save(room: Room): Promise<void> {
    this.latest.set(room.id, room);
    if (this.inFlight.has(room.id)) {
      this.queued.add(room.id);
      return this.inFlight.get(room.id)!;
    }
    const run = async (): Promise<void> => {
      const current = this.latest.get(room.id)!;
      const tmp = `${this.file(room.id)}.tmp`;
      await writeFile(tmp, JSON.stringify(current), "utf8");
      await rename(tmp, this.file(room.id));
      this.inFlight.delete(room.id);
      if (this.queued.delete(room.id)) await this.save(this.latest.get(room.id)!);
    };
    const p = run();
    this.inFlight.set(room.id, p);
    return p;
  }

  async remove(roomId: string): Promise<void> {
    try {
      await rename(this.file(roomId), `${this.file(roomId)}.deleted`);
    } catch {
      // already gone
    }
  }

  async loadAll(): Promise<Room[]> {
    const rooms: Room[] = [];
    let names: string[] = [];
    try {
      names = await readdir(this.dir);
    } catch {
      return rooms;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const raw = await readFile(join(this.dir, name), "utf8");
        const room = JSON.parse(raw) as Room;
        // Saves from before rules existed (or from a newer client) get sane
        // values rather than breaking the load.
        room.rules = normalizeRules(room.rules).rules;
        if (room.game && !room.game.rules) room.game.rules = room.rules ?? DEFAULT_RULES;
        // Games saved before discards were tagged rebuild that side-table from
        // what is still known (only the top card's owner is unknowable).
        if (room.game && !Array.isArray(room.game.discardSeats)) {
          room.game.discardSeats = (room.game.discard ?? []).map(() => -1);
          room.game.pileTakenBy = null;
        }
        for (const team of room.game?.teams ?? []) {
          for (const meld of team.melds) {
            if (meld.locked === undefined) meld.locked = meld.canasta === true;
            // Saves from before runs existed hold only sets.
            if (meld.shape === undefined) meld.shape = "set";
          }
        }
        rooms.push(room);
      } catch {
        console.warn(`[store] could not load ${name}`);
      }
    }
    return rooms;
  }
}