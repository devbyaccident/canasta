// Wire protocol shared by client and server. Every message is JSON with a `t`
// discriminator. The server always answers with a full `state` snapshot.

import type { ClientAction, ClientView, GameRules } from "./types.ts";

export type ClientMessage =
  | { t: "hello"; token?: string }
  | { t: "create-room"; name: string; maxPlayers: 4 | 6; rules?: Partial<GameRules> }
  /** Host only, lobby only: change the room's rules before the deal. */
  | { t: "set-rules"; rules: Partial<GameRules> }
  | { t: "join-room"; code: string; name: string }
  | { t: "resume"; token: string }
  | { t: "pick-partner"; seat: number }
  | { t: "withdraw-pick" }
  | { t: "auto-pair" }
  /** Host only, lobby only: seat a bot in `seat` (or the first free seat). */
  | { t: "add-bot"; seat?: number }
  /** Host only, lobby only: unseat a bot. */
  | { t: "remove-bot"; seat: number }
  /** Host only, lobby only: pair two seats (humans or bots) at once. */
  | { t: "pair-seats"; a: number; b: number }
  /** Host only, lobby only: undo a host pairing between two seats. */
  | { t: "unpair-seats"; a: number; b: number }
  | { t: "start-game" }
  /**
   * Development only (server started with DEV_DEAL=1): the hands the next
   * start-game should deal, per seat. Ignored otherwise.
   */
  | { t: "dev-deal"; hands: Record<number, string[]> }
  | { t: "leave" }
  | { t: "action"; action: ClientAction }
  | { t: "next-round" }
  /** Keepalive: Chrome and Firefox both close idle sockets differently. */
  | { t: "ping" }
  /** Registers a Web Push subscription for this seat. */
  | { t: "subscribe"; subscription: unknown };

export type ServerMessage =
  | { t: "state"; view: ClientView; hostSeat: number; inviteCode: string }
  | { t: "error"; message: string }
  | { t: "left" }
  /** The seat's secret token, sent once after joining so a refresh resumes. */
  | { t: "token"; token: string }
  | { t: "pong" };

export function encode(msg: ServerMessage): string {
  return JSON.stringify(msg);
}

export function decode(data: string): ClientMessage | null {
  try {
    const parsed = JSON.parse(data) as ClientMessage;
    return typeof parsed?.t === "string" ? parsed : null;
  } catch {
    return null;
  }
}