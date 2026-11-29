// Core domain types shared by the rules engine, server and client.
// Everything in this file is plain data so it can be serialised to JSON.

export interface GameRules {
  /** Score a team must reach to win the game. */
  targetScore: number;
  /** Cards dealt to each player at the start of a round. */
  handSize: number;
  /** Points a team must lay to get on the board, by score band. */
  boardThresholds: [number, number, number];
  /** Extra bonus on top of the closing canasta when it has no wilds. */
  cleanCanasta: number;
  /** Bonus for the first (closing) canasta a team lays, clean or not. */
  closingCanasta: number;
  /** Bonus for any further canasta. */
  mixedCanasta: number;
  /** Points for each red 3 a team revealed. */
  redThreeBonus: number;
  /**
   * Double the red-three bonus for a team that revealed all four in the round.
   * Off by default; a red 3 still in hand at the end always costs its value.
   */
  redThreeDoubled?: boolean;
  /** Bonus for going out. */
  goingOutBonus: number;
  /** Most cards a single meld may hold. */
  maxMeldSize: number;
  /** Cards in a meld for it to count as a canasta. */
  canastaSize: number;
  /** Standard decks in play (each with two jokers). Minimum 2. */
  decks: number;
  /**
   * Replace other players' names with their seat label at the table and in
   * the log. The lobby always shows real names so players can pair up.
   */
  hideNames?: boolean;
}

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
  /** Which copy of the card this is: 0, 1, 2… with one copy per deck. */
  deck: number;
}

export type Color = "black" | "red" | "joker";

export type Phase = "lobby" | "playing" | "roundOver" | "gameOver";

export type TurnStage =
  | "mustDraw"
  | "mustMeldOrDiscard"
  | "roundEnd";

/** How a meld is built: a same-rank set or a same-suit run. */
export type MeldShape = "set" | "run";

export interface Meld {
  id: string;
  /** The natural rank of the meld. Aces are the rank; wilds are attached. */
  rank: Rank;
  /**
   * A same-rank set or a same-suit run. Older saves have no shape and are
   * read as sets.
   */
  shape?: MeldShape;
  /** Runs: the lowest card of the run is its rank/suit; wilds fill gaps. */
  startSuit?: Suit;
  /**
   * Runs: the rank each wild fills, keyed by card id. Absent on old saves and
   * on lays made before this field, where the rank is worked out from the
   * naturals (interior holes first, then the ends).
   */
  wildSlots?: Record<string, Rank>;
  /** Card ids in display order (wilds are ordered after naturals). */
  cards: Card[];
  /** True once the meld holds 7+ cards. */
  canasta: boolean;
  /**
   * True once the meld has reached the room's canasta size. Such a meld is
   * closed for good: its wilds can no longer be taken.
   */
  locked?: boolean;
  /** True if the meld is an all-wild "canasta" — not used by these rules. */
  closed: boolean;
}

/** One card in the discard pile, with the seat that threw it. */
export interface DiscardEntry {
  seat: number;
  card: Card;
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
  /** True for a seat filled by the server so short-handed test games can run. */
  isBot?: boolean;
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

/** Red 3s a team turned up this round, and whether they doubled. */
export interface TeamRedThrees {
  teamIndex: number;
  count: number;
  doubled: boolean;
  points: number;
}

export interface GameState {
  /** "r" + timestamp-ish random; stable for the life of the round. */
  roundId: string;
  phase: Phase;
  round: number;
  rules: GameRules;
  seats: Array<PlayerState | null>;
  teams: TeamState[];
  /** Deck; top is the last element. */
  stock: Card[];
  /** Discard pile; top is the last element. Empty pile = no pickups. */
  discard: Card[];
  /** Seat that threw each card in `discard`, same order. */
  discardSeats: number[];
  /** Seat that took the pile most recently, until the next card is discarded. */
  pileTakenBy: number | null;
  /**
   * The row of the pile as it stood when a seat claimed it, so the cards under
   * the top can be handed over even after the top has left the table's list.
   */
  pileClaimed?: Card[] | null;
  /** Red 3s flipped this round, with the seat that flipped them. */
  redThrees: Array<{ seat: number; card: Card }>;
  currentSeat: number;
  stage: TurnStage;
  /**
   * True when the current player drew from the stock this turn and therefore
   * must place a meld before discarding.
   */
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
  /** Human-readable description of the last action, for the table bar. */
  lastAction: string | null;
  /** Every event this game, oldest first, capped at MAX_LOG entries. */
  log: GameLogEntry[];
}

/** One line of the game log. `round` lets the sheet group events by round. */
export interface GameLogEntry {
  round: number;
  text: string;
}

export type ClientAction =
  | { type: "draw-stock" }
  | { type: "draw-discard" }
  /**
   * Lay cards as a new meld or add to one. `shape` picks a run instead of a
   * set (`startSuit` is the run's suit); both default to a set.
   */
  | {
    type: "meld";
    meldId: string | null;
    rank: Rank;
    cardIds: string[];
    shape?: MeldShape;
    startSuit?: Suit;
    /**
     * Runs: the rank each wild in `cardIds` fills, keyed by card id. Without
     * it the engine fills interior holes first, then the ends.
     */
    wildSlots?: Record<string, Rank>;
    /**
     * More lays to make in the same action, after this one. Used to open with
     * several lays at once; the whole list is applied or nothing is.
     */
    lays?: Array<{ meldId: string | null; rank: Rank; cardIds: string[]; shape?: MeldShape; startSuit?: Suit; wildSlots?: Record<string, Rank> }>;
  }
  | { type: "discard"; cardId: string }
  /**
   * Show a red 3 from the hand and score it: 100 for the team, which must be
   * on the board. Not a lay, and legal on the player's turn; a replacement
   * card comes from the stock straight away.
   */
  | { type: "play-red-three"; cardId: string }
  | { type: "go-out" }
  /**
   * End the turn with no discard. Only legal while holding a single card the
   * player cannot lay: otherwise the normal meld/discard flow applies.
   */
  | { type: "pass" }
  /**
   * Take a wild off a meld that has not closed as a canasta, paying for it
   * with a natural card of that meld's rank from the hand.
   */
  | { type: "take-wild"; meldId: string; wildId: string; cardId: string };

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
  /** Chosen by the host at creation and editable until the game starts. */
  rules: GameRules;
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
  /** True when the server filled this seat so a short-handed test game can run. */
  isBot?: boolean;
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
  rules: GameRules;
  phase: Phase;
  seats: Array<{ seat: number; name: string; connected: boolean; isBot: boolean } | null>;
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
  /** The room's rules, so the table can show the real numbers. */
  rules: GameRules;
  currentSeat: number;
  stage: TurnStage;
  pendingRedThreeDraw: number;
  /** Per-seat hand counts and foot. */
  seatCounts: Array<number>;
  /** Public melds per team. */
  melds: Array<MeldView[]>;
  meldValues: number[];
  teamScores: number[];
  onBoard: boolean[];
  discardTop: Card | null;
  discardCount: number;
  /** Every card still in the pile, oldest first, with who threw it. */
  discards: DiscardEntry[];
  /**
   * Seat that has claimed the pile and still owes the lay that pays for it:
   * the pile stays on the table until that top card is laid.
   */
  pileTakenBy: number | null;
  /** The top card a pending claim must lay before the rest comes into hand. */
  pileClaimTop: Card | null;
  stockCount: number;
  redThrees: Array<{ seat: number; card: Card }>;
  firstTurn: boolean;
  /** True if the current player may pick up the discard pile. */
  discardPickupAllowed: boolean;
  lastAction: string | null;
  /** The game log, oldest first, with seated names already applied. */
  log: GameLogEntry[];
  scores: RoundScoreLine[] | null;
  /** Team index of each seat, for drawing partner/opponent marks. */
  seatTeams: number[];
}

export interface MeldView {
  id: string;
  rank: Rank;
  shape: MeldShape;
  /** Runs: the lowest natural's suit, for the table label. */
  startSuit?: Suit;
  /** Runs: a short "5–9 ♥" label; sets leave this undefined. */
  runLabel?: string;
  cards: Card[];
  canasta: boolean;
  /** A meld that has closed as a canasta; its wilds can no longer be taken. */
  locked?: boolean;
}