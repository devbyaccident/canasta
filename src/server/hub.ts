// Server-side orchestration: rooms in memory, sockets, game actions and push.
//
// The HTTP layer (index.ts) owns static files and the API; this file owns the
// realtime protocol. Every mutation ends with `broadcast(room)`, which sends
// each connected player their own redacted view.

import type { WebSocket } from "ws";
import type { ClientMessage, ServerMessage } from "../shared/protocol.ts";
import { encode } from "../shared/protocol.ts";
import type { Room } from "../shared/types.ts";
import { applyAction, createGame, startNextRound } from "../shared/rules/engine.ts";
import { normalizeRules } from "../shared/rules/rules.ts";
import { playBotTurn } from "./bots.ts";
import { buildClientView } from "../shared/view.ts";
import { Store } from "./persistence.ts";
import {
  addBot,
  allPaired,
  autoPair,
  buildTeams,
  createRoom,
  findSeatByToken,
  hostPair,
  hostUnpair,
  isSeated,
  pickOf,
  proposePairing,
  removeBot,
  removeSeat,
  seatPlayer,
  withdrawPairing,
} from "./rooms.ts";
import { addSubscription, notifyTurn, removeSubscriptions } from "./push.ts";

interface Conn {
  socket: WebSocket;
  roomId: string | null;
  seat: number | null;
}

/** How long a disconnected seat is held before it can be reclaimed. */
const GRACE_MS = 5 * 60 * 1000;

export class Hub {
  readonly store: Store;
  private rooms = new Map<string, Room>();
  /** Dev only: hands queued for the next start-game (see DEV_DEAL). */
  private devHands?: Record<number, string[]>;
  private byCode = new Map<string, string>();
  private conns = new Set<Conn>();

  constructor(store: Store) {
    this.store = store;
  }

  async load(): Promise<void> {
    for (const room of await this.store.loadAll()) {
      this.index(room);
    }
  }

  private index(room: Room): void {
    this.rooms.set(room.id, room);
    this.byCode.set(room.code, room.id);
  }

  private persist(room: Room): void {
    room.updatedAt = Date.now();
    this.store.save(room).catch((err) => console.warn("[hub] save failed", err));
  }

  getRoom(id: string): Room | undefined {
    return this.rooms.get(id);
  }

  roomByCode(code: string): Room | undefined {
    const id = this.byCode.get(code.toUpperCase());
    return id ? this.rooms.get(id) : undefined;
  }

  // -------------------------------------------------------------------------
  // Socket lifecycle
  // -------------------------------------------------------------------------

  attach(socket: WebSocket): Conn {
    const conn: Conn = { socket, roomId: null, seat: null };
    this.conns.add(conn);
    socket.on("message", (data) => {
      const text = typeof data === "string" ? data : data.toString();
      this.handle(conn, text).catch((err) => {
        console.warn("[hub] message failed", err);
        this.send(conn, { t: "error", message: "Something went wrong on the server." });
      });
    });
    socket.on("close", () => this.detach(conn));
    return conn;
  }

  private detach(conn: Conn): void {
    this.conns.delete(conn);
    if (!conn.roomId || conn.seat === null) return;
    const room = this.rooms.get(conn.roomId);
    const info = room?.seats[conn.seat];
    if (!room || !info) return;
    const stillHere = [...this.conns].some(
      (c) => c.roomId === room.id && c.seat === conn.seat && c !== conn,
    );
    if (stillHere) return;
    // Keep the seat for the grace period; the reaper decides when to release it.
    info.connected = false;
    info.lastSeen = Date.now();
    (room as Room & { disconnectAt?: number }).disconnectAt ??= Date.now();
    this.broadcast(room);
  }

  /** Release seats that have been gone longer than the grace period. */
  reap(now = Date.now()): void {
    for (const room of this.rooms.values()) {
      const r = room as Room & { disconnectAt?: number };
      const anyDisconnected = room.seats.some((s) => s && !s.connected);
      if (!anyDisconnected) {
        delete r.disconnectAt;
        continue;
      }
      const since = r.disconnectAt ?? now;
      if (now - since < GRACE_MS) continue;
      if (room.phase === "lobby") {
        for (const seat of room.seats) {
          if (seat && !seat.connected) removeSeat(room, seat.seat);
        }
        this.broadcast(room);
        delete r.disconnectAt;
      } else {
        // Mid-game seats are kept so the player can return; the table shows
        // them as offline and play skips them.
        r.disconnectAt = now;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Outbound
  // -------------------------------------------------------------------------

  private send(conn: Conn, msg: ServerMessage): void {
    if (conn.socket.readyState === 1) conn.socket.send(encode(msg));
  }

  sendTo(room: Room, seat: number, msg: ServerMessage): void {
    for (const c of this.conns) {
      if (c.roomId === room.id && c.seat === seat) this.send(c, msg);
    }
  }

  /** Send every connected player of `room` their own view. */
  broadcast(room: Room): void {
    for (const c of this.conns) {
      if (c.roomId !== room.id || c.seat === null) continue;
      this.send(c, {
        t: "state",
        view: buildClientView(room, c.seat),
        hostSeat: room.hostSeat,
        inviteCode: room.code,
      });
    }
  }

  private error(conn: Conn, message: string): void {
    this.send(conn, { t: "error", message });
  }

  // -------------------------------------------------------------------------
  // Inbound
  // -------------------------------------------------------------------------

  async handle(conn: Conn, raw: string): Promise<void> {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      this.error(conn, "Malformed message.");
      return;
    }

    switch (msg.t) {
      case "create-room": {
        const room = createRoom(msg.maxPlayers === 6 ? 6 : 4, msg.rules);
        const info = seatPlayer(room, msg.name);
        if (typeof info === "string") {
          this.error(conn, info);
          return;
        }
        this.index(room);
        this.persist(room);
        this.enter(conn, room, info.seat, info.token);
        this.broadcast(room);
        return;
      }

      case "set-rules": {
        const ctx = this.context(conn);
        if (!ctx) return;
        if (ctx.seat !== ctx.room.hostSeat) {
          this.error(conn, "Only the host can change the rules.");
          return;
        }
        if (ctx.room.phase !== "lobby") {
          this.error(conn, "The rules are locked once the game starts.");
          return;
        }
        ctx.room.rules = normalizeRules(msg.rules).rules;
        this.persist(ctx.room);
        this.broadcast(ctx.room);
        return;
      }

      case "join-room": {
        const room = this.roomByCode(msg.code);
        if (!room) {
          this.error(conn, "No room with that code.");
          return;
        }
        if (room.phase !== "lobby") {
          this.error(conn, "That game has already started.");
          return;
        }
        const info = seatPlayer(room, msg.name);
        if (typeof info === "string") {
          this.error(conn, info);
          return;
        }
        this.persist(room);
        this.enter(conn, room, info.seat, info.token);
        this.broadcast(room);
        return;
      }

      case "resume": {
        const found = this.findByToken(msg.token);
        if (!found) {
          this.error(conn, "Your session has expired. Rejoin with the room code.");
          return;
        }
        this.enter(conn, found.room, found.seat, found.info.token);
        this.broadcast(found.room);
        return;
      }

      case "pick-partner": {
        const ctx = this.context(conn);
        if (!ctx) return;
        const err = proposePairing(ctx.room, ctx.seat, msg.seat);
        if (err) {
          this.error(conn, err);
          return;
        }
        this.persist(ctx.room);
        this.broadcast(ctx.room);
        return;
      }

      case "withdraw-pick": {
        const ctx = this.context(conn);
        if (!ctx) return;
        withdrawPairing(ctx.room, ctx.seat);
        this.persist(ctx.room);
        this.broadcast(ctx.room);
        return;
      }

      case "auto-pair": {
        const ctx = this.context(conn);
        if (!ctx) return;
        if (ctx.seat !== ctx.room.hostSeat) {
          this.error(conn, "Only the host can auto-pair.");
          return;
        }
        autoPair(ctx.room);
        this.persist(ctx.room);
        this.broadcast(ctx.room);
        return;
      }

      case "add-bot": {
        const ctx = this.context(conn);
        if (!ctx) return;
        if (ctx.seat !== ctx.room.hostSeat) {
          this.error(conn, "Only the host can add bots.");
          return;
        }
        if (ctx.room.phase !== "lobby") {
          this.error(conn, "The game has already started.");
          return;
        }
        const info = addBot(ctx.room, msg.seat);
        if (typeof info === "string") {
          this.error(conn, info);
          return;
        }
        this.persist(ctx.room);
        this.broadcast(ctx.room);
        return;
      }

      case "remove-bot": {
        const ctx = this.context(conn);
        if (!ctx) return;
        if (ctx.seat !== ctx.room.hostSeat) {
          this.error(conn, "Only the host can remove bots.");
          return;
        }
        if (ctx.room.phase !== "lobby") {
          this.error(conn, "The game has already started.");
          return;
        }
        const err = removeBot(ctx.room, msg.seat);
        if (err) {
          this.error(conn, err);
          return;
        }
        this.persist(ctx.room);
        this.broadcast(ctx.room);
        return;
      }

      case "pair-seats":
      case "unpair-seats": {
        const ctx = this.context(conn);
        if (!ctx) return;
        if (ctx.seat !== ctx.room.hostSeat) {
          this.error(conn, "Only the host can pair players.");
          return;
        }
        if (ctx.room.phase !== "lobby") {
          this.error(conn, "Pairing is fixed once the game starts.");
          return;
        }
        const pair = msg.t === "pair-seats" ? hostPair : hostUnpair;
        const err = pair(ctx.room, msg.a, msg.b);
        if (err) {
          this.error(conn, err);
          return;
        }
        this.persist(ctx.room);
        this.broadcast(ctx.room);
        return;
      }

      case "dev-deal": {
        // Dev only: the next start-game deals the hands named in `msg.hands`.
        if (process.env.DEV_DEAL !== "1") return;
        const ctx = this.context(conn);
        if (!ctx || ctx.seat !== ctx.room.hostSeat) return;
        this.devHands = (msg.hands ?? {}) as Record<number, string[]>;
        return;
      }

      case "start-game": {
        const ctx = this.context(conn);
        if (!ctx) return;
        if (ctx.seat !== ctx.room.hostSeat) {
          this.error(conn, "Only the host can start the game.");
          return;
        }
        if (ctx.room.phase !== "lobby") {
          this.error(conn, "The game has already started.");
          return;
        }
        if (ctx.room.seats.filter((s) => s !== null).length < 2) {
          this.error(conn, "At least two players are needed.");
          return;
        }
        // Empty seats become bots so the host can test short-handed.
        for (const [seat, info] of ctx.room.seats.entries()) {
          if (info) continue;
          ctx.room.seats[seat] = {
            seat,
            name: `Bot ${seat + 1}`,
            token: "",
            joinedAt: Date.now(),
            connected: false,
            lastSeen: Date.now(),
            isBot: true,
          };
        }
        const teams = buildTeams(ctx.room);
        if (typeof teams === "string") {
          this.error(conn, teams);
          return;
        }
        const names = ctx.room.seats.map((s) => s?.name ?? "");
        ctx.room.teams = teams;
        ctx.room.phase = "playing";
        // DEV_DEAL=1 lets a local browser test choose hands ("{ t: \"dev-deal\" }").
        const devHands = process.env.DEV_DEAL === "1" ? this.devHands : undefined;
        ctx.room.game = createGame({ names, teams, rules: ctx.room.rules, ...(devHands ? { hands: devHands } : {}) });
        this.devHands = undefined;
        // The engine tracks turn order by seat; bots must stay "present" even
        // though they have no connection, or a bot hands the turn to itself.
        for (const [seat, bot] of ctx.room.seats.entries()) {
          const player = ctx.room.game.seats[seat];
          if (bot?.isBot && player) {
            player.isBot = true;
            player.connected = false;
          }
        }
        this.persist(ctx.room);
        this.broadcast(ctx.room);
        await this.turnChanged(ctx.room);
        this.driveBots(ctx.room);
        return;
      }

      case "action": {
        const ctx = this.context(conn);
        if (!ctx) return;
        const game = ctx.room.game;
        if (!game) {
          this.error(conn, "The game has not started.");
          return;
        }
        const result = applyAction(game, ctx.seat, msg.action);
        if (!result.ok || !result.state) {
          this.error(conn, result.error ?? "Illegal move.");
          return;
        }
        // Carry the pairing-derived seat→team map onto the new game state.
        result.state.seatTeams = game.seatTeams;
        ctx.room.game = result.state;
        this.persist(ctx.room);
        this.broadcast(ctx.room);
        await this.turnChanged(ctx.room);
        this.driveBots(ctx.room);
        return;
      }

      case "next-round": {
        const ctx = this.context(conn);
        if (!ctx) return;
        if (ctx.seat !== ctx.room.hostSeat) {
          this.error(conn, "Only the host can start the next round.");
          return;
        }
        const game = ctx.room.game;
        if (!game) return;
        if (game.phase === "roundOver") {
          ctx.room.game = startNextRound(game);
          ctx.room.phase = "playing";
          this.persist(ctx.room);
          this.broadcast(ctx.room);
          await this.turnChanged(ctx.room);
          this.driveBots(ctx.room);
        } else if (game.phase === "gameOver") {
          ctx.room.phase = "gameOver";
          this.persist(ctx.room);
          this.broadcast(ctx.room);
        }
        return;
      }

      case "subscribe": {
        const ctx = this.context(conn);
        if (!ctx) return;
        const err = addSubscription(
          ctx.room,
          ctx.seat,
          msg.subscription as { endpoint?: string; keys?: { p256dh?: string; auth?: string } },
        );
        if (err) {
          this.error(conn, err);
          return;
        }
        this.persist(ctx.room);
        this.send(conn, {
          t: "state",
          view: buildClientView(ctx.room, ctx.seat),
          hostSeat: ctx.room.hostSeat,
          inviteCode: ctx.room.code,
        });
        return;
      }

      case "leave": {
        const ctx = this.context(conn);
        if (!ctx) return;
        const { room, seat } = ctx;
        conn.roomId = null;
        conn.seat = null;
        removeSubscriptions(room, seat);
        if (room.phase === "lobby") {
          removeSeat(room, seat);
          this.persist(room);
          this.broadcast(room);
        } else {
          // Leaving mid-game forfeits the seat.
          const player = room.game?.seats[seat];
          if (player) player.connected = false;
          removeSubscriptions(room, seat);
          this.persist(room);
          this.broadcast(room);
        }
        this.send(conn, { t: "left" });
        return;
      }

      case "ping": {
        this.send(conn, { t: "pong" });
        return;
      }

      default:
        this.error(conn, "Unknown message.");
    }
  }

  private findByToken(token: string): { room: Room; seat: number; info: { token: string } } | null {
    // Tokens are globally unique; search the small set of rooms.
    for (const room of this.rooms.values()) {
      const info = findSeatByToken(room, token);
      if (info) return { room, seat: info.seat, info };
    }
    return null;
  }

  /**
   * Bind a connection to a seat and send its first view. `token` is the seat's
   * secret; the client stores it to resume after a refresh.
   */
  private enter(conn: Conn, room: Room, seat: number, token: string): void {
    conn.roomId = room.id;
    conn.seat = seat;
    const info = room.seats[seat];
    if (info) {
      info.connected = true;
      info.lastSeen = Date.now();
    }
    const r = room as Room & { disconnectAt?: number };
    if (room.seats.every((s) => !s || s.connected)) delete r.disconnectAt;
    if (!this.rooms.has(room.id)) this.index(room);
    this.send(conn, {
      t: "state",
      view: buildClientView(room, seat),
      hostSeat: room.hostSeat,
      inviteCode: room.code,
    });
    this.send(conn, { t: "token", token });
    this.persist(room);
    // A reconnect mid-turn keeps the game moving (a bot may be owed its turn
    // if the socket dropped while the previous driver was ticking).
    this.driveBots(room);
  }

  private context(conn: Conn): { room: Room; seat: number } | null {
    if (!conn.roomId || conn.seat === null) {
      this.error(conn, "You are not in a room.");
      return null;
    }
    const room = this.rooms.get(conn.roomId);
    if (!room || !isSeated(room, conn.seat)) {
      this.error(conn, "Your seat is no longer available. Rejoin with the room code.");
      return null;
    }
    return { room, seat: conn.seat };
  }

  /** Push "your turn" to the seat whose turn it now is, if any. */
  /**
   * Let bot seats play until the turn reaches a human (or the round ends).
   * Kept out of the engine so the rules stay a pure state machine. Each step
   * is broadcast so the table animates rather than jumping.
   */
  driveBots(room: Room): void {
    const tick = () => {
      const game = room.game;
      if (!game || room.phase !== "playing" || game.phase !== "playing") return;
      const seat = game.currentSeat;
      if (!game.seats[seat]?.isBot) return;
      const next = playBotTurn(game, seat);
      if (!next) return;
      room.game = next;
      if (next.phase !== "playing") room.phase = next.phase;
      this.persist(room);
      this.broadcast(room);
      setTimeout(tick, 400);
    };
    setTimeout(tick, 400);
  }

  async turnChanged(room: Room): Promise<void> {
    const game = room.game;
    if (!game || game.phase !== "playing") return;
    const seat = game.currentSeat;
    const info = room.seats[seat];
    if (!info || info.connected || info.isBot) return; // no point pinging an open tab
    await notifyTurn(room, seat, `${info.name}, it is your turn in room ${room.code}.`, `/game.html?room=${room.code}`);
  }
}