// Core domain types shared by the rules engine, server and client.
// Everything in this file is plain data so it can be serialised to JSON.

export type Suit = "S" | "H" | "D" | "C";
/** Jokers use the pseudo-suit "J". */
export type CardSuit = Suit | "J";
export type Rank =
  | "A" | "2" | "3" | "4" | "5" | "6" | "7"
  | "8" | "9" | "10" | "J" | "Q" | "K" | "JOKER";

/** A physical card. `id` is unique across both decks, e.g. "S7#0". */
export interface Card {
  id: string;
  rank: Rank;
  suit: CardSuit;
  /** 1 for red suits / red jokers. Used for wild-red 3s? No: 3s are not wild. */
  deck: 0 | 1;
}

export type Color = "black" | "red" | "joker";

export type Phase = "lobby" | "playing" | "roundOver" | "gameOver";

export type TurnStage =
  | "mustDraw"
  | "mustMeldOrDiscard"
  | "roundEnd";

export interface Meld {
  id: string;
  /** The natural rank of the meld. Aces are the rank; wilds are attached. */
  rank: Rank;
  /** Card ids in display order (wilds are ordered after naturals). */
  cards: Card[];
  /** True once the meld holds 7+ cards. */
  canasta: boolean;
  /** True if the meld is an all-wild "canasta" — not used by these rules. */
  closed: boolean;
}

export interface TeamState {
  index: 0 | 1 | 2;
  melds: Meld[];
  /** Running total of card points in melds (used for the 60-point minimum). */
  meldValue: number;
  /** Whether this team has satisfied the on-the-board threshold this game. */
  onBoard: boolean;
  /** Cumulative score across rounds. */
  score: number;
}

export interface PlayerState {
  seat: number;
  name: string;
  hand: Card[];
  /** Wilds that were blocked from a meld; returned to hand at round end. */
  heldWilds: Card[];
  connected: boolean;
  /** Epoch ms when the player last disconnected, or null. */
  disconnectedAt: number | null;
}

export interface RoundScoreLine {
  seat: number;
  name: string;
  meldPoints: number;
  redThreeBonus: number;
  handPenalty: number;
  canastaBonuses: number;
  wentOut: boolean;
  total: number;
}

export interface GameState {
  /** "r" + timestamp-ish random; stable for the life of the round. */
  roundId: string;
  phase: Phase;
  round: number;
  targetScore: number;
  seats: Array<PlayerState | null>;
  teams: TeamState[];
  /** Deck; top is the last element. */
  stock: Card[];
  /** Discard pile; top is the last element. Empty pile = no pickups. */
  discard: Card[];
  /** Red 3s flipped this round, with the seat that flipped them. */
  redThrees: Array<{ seat: number; card: Card }>;
  currentSeat: number;
  stage: TurnStage;
  /**
   * True when the current player drew from the stock this turn and therefore
   * must place a meld before discarding.
   */
  mustMeldAfterDraw: boolean;
  /** True while this is the round's first turn: nobody may pick up the pile yet. */
  firstTurn: boolean;
  /** True once the current player has taken a card from the stock this turn. */
  drewFromStock: boolean;
  /** True once the current player has melded or added to a meld this turn. */
  meldedThisTurn: boolean;
  /** teamIndex for each seat, fixed at game creation. */
  seatTeams: number[];
  /** Seat (if any) that ended the round by going out. */
  wentOutSeat: number | null;
  scores: RoundScoreLine[] | null;
  /** Human-readable description of the last action, for the table log. */
  lastAction: string | null;
}

export type ClientAction =
  | { type: "draw-stock" }
  | { type: "draw-discard" }
  | { type: "meld"; meldId: string | null; rank: Rank; cardIds: string[] }
  | { type: "discard"; cardId: string }
  | { type: "go-out" };

export interface ActionResult {
  ok: boolean;
  error?: string;
  state?: GameState;
}

export type PairingStatus = "pending" | "proposed" | "accepted" | "declined";

export interface PairingProposal {
  fromSeat: number;
  toSeat: number;
  status: PairingStatus;
}

export interface Room {
  id: string;
  code: string;
  hostSeat: number;
  seats: Array<SeatInfo | null>;
  maxPlayers: 4 | 6;
  phase: Phase;
  pairing: PairingProposal[];
  teams: Array<number[]>;
  game: GameState | null;
  createdAt: number;
  updatedAt: number;
}

export interface SeatInfo {
  seat: number;
  name: string;
  token: string;
  joinedAt: number;
  connected: boolean;
  lastSeen: number;
}

export interface ClientView {
  room: RoomView;
  game: GameView | null;
  me: {
    seat: number;
    hand: Card[];
    teamIndex: number | null;
  } | null;
}

export interface RoomView {
  id: string;
  code: string;
  hostSeat: number;
  maxPlayers: number;
  phase: Phase;
  seats: Array<{ seat: number; name: string; connected: boolean } | null>;
  /** Accepted pairs, shown with names once both players have picked each other. */
  pairing: PairingProposal[];
  teams: Array<number[]>;
  /** Code label (A, B, …) for each seat, as shown in the lobby. */
  labels: string[];
  /** This player's own pick (hidden from everyone else). */
  myPick: number | null;
  /** Partners of the current player, if the pick was returned. */
  myPartner: number | null;
}

export interface GameView {
  roundId: string;
  phase: Phase;
  round: number;
  currentSeat: number;
  stage: TurnStage;
  pendingRedThreeDraw: number;
  mustMeldAfterDraw: boolean;
  /** Per-seat hand counts and foot. */
  seatCounts: Array<number>;
  /** Public melds per team. */
  melds: Array<MeldView[]>;
  meldValues: number[];
  teamScores: number[];
  onBoard: boolean[];
  discardTop: Card | null;
  discardCount: number;
  stockCount: number;
  redThrees: Array<{ seat: number; card: Card }>;
  firstTurn: boolean;
  /** True if the current player may pick up the discard pile. */
  discardPickupAllowed: boolean;
  lastAction: string | null;
  scores: RoundScoreLine[] | null;
  /** Team index of each seat, for drawing partner/opponent marks. */
  seatTeams: number[];
}

export interface MeldView {
  id: string;
  rank: Rank;
  cards: Card[];
  canasta: boolean;
}