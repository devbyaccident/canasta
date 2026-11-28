import { cardValue, isWild } from "../cards.ts";
import type { Card, GameRules, Meld, RoundScoreLine, TeamRedThrees, TeamState } from "../types.ts";

export function meldPoints(melds: Meld[]): number {
  return melds.reduce((sum, m) => sum + m.cards.reduce((s, c) => s + cardValue(c), 0), 0);
}

/**
 * Canasta bonuses from the room's rules, in the order the melds were laid:
 *
 * - the team's **first** (closing) canasta scores rules.closingCanasta,
 *   whatever its shape;
 * - a canasta with no wilds adds rules.cleanCanasta on top of that;
 * - every further canasta scores rules.mixedCanasta;
 * - a clean canasta always adds rules.cleanCanasta (100 by default), so a
 *   clean first canasta is 200 + 100 = 300 and a clean later one is 200.
 */
export function canastaBonuses(rules: GameRules, melds: Meld[]): number {
  let total = 0;
  let closingAssigned = false;
  for (const meld of melds) {
    if (!meld.canasta) continue;
    const clean = !meld.cards.some(isWild);
    if (!closingAssigned) {
      closingAssigned = true;
      total += rules.closingCanasta;
    } else {
      total += rules.mixedCanasta;
    }
    if (clean) total += rules.cleanCanasta;
  }
  return total;
}

/**
 * A card left in hand is subtracted at face value. A red 3 is worth 100, so
 * leaving one in hand costs 100 — never a bonus.
 */
function handPenaltyValue(card: Card): number {
  return -cardValue(card);
}

/**
 * Red 3s scored per team this round. With rules.redThreeDoubled on, a team
 * that revealed all four scores double for the round.
 */
export function teamRedThrees(
  rules: GameRules,
  teams: TeamState[],
  seatTeams: number[],
  redThrees: Array<{ seat: number; card: Card }>,
): TeamRedThrees[] {
  return teams.map((team) => {
    const count = redThrees.filter((r) => seatTeams[r.seat] === team.index).length;
    const doubled = rules.redThreeDoubled === true && count >= 4;
    return {
      teamIndex: team.index,
      count,
      doubled,
      points: count * rules.redThreeBonus * (doubled ? 2 : 1),
    };
  });
}

export interface RoundResult {
  scores: RoundScoreLine[];
  teamScores: number[];
}

export function scoreRound(args: {
  rules: GameRules;
  seats: Array<{ seat: number; name: string; hand: Card[]; teamIndex: number } | null>;
  teams: TeamState[];
  wentOutSeat: number;
  /** Seat→team map; without it a red-3 bonus cannot be attributed. */
  seatTeams?: number[];
  /** Red 3s turned up this round, each with the seat that turned it up. */
  redThrees?: Array<{ seat: number; card: Card }>;
  /** Cards in hand when the player went out (concealed = no melds or all cards melded). */
  wentOutHand: Card[];
}): RoundResult {
  const lines: RoundScoreLine[] = [];
  // Team-level points (melds, canastas, red threes, going out), before hands.
  const teamPoints = args.teams.map(() => 0);

  for (const seat of args.seats) {
    if (!seat) continue;
    const team = args.teams[seat.teamIndex]!;
    const penalties = seat.hand.reduce((s, c) => s + handPenaltyValue(c), 0);
    lines.push({
      seat: seat.seat,
      name: seat.name,
      meldPoints: 0,
      redThreeBonus: 0,
      handPenalty: penalties,
      canastaBonuses: 0,
      wentOut: seat.seat === args.wentOutSeat,
      total: penalties,
    });
  }

  // Melds, canasta bonuses, red threes and going out are team-level; share
  // each across the team's lines.
  const seatTeams = args.seatTeams ?? args.seats.map((s) => (s ? s.teamIndex : -1));
  const reds = teamRedThrees(args.rules, args.teams, seatTeams, args.redThrees ?? []);
  for (const team of args.teams) {
    const members = args.seats.filter((s) => s && s.teamIndex === team.index);
    const mPoints = meldPoints(team.melds);
    const cBonus = canastaBonuses(args.rules, team.melds);
    const reds3 = reds[team.index]?.points ?? 0;
    const outBonus = members.some((m) => m?.seat === args.wentOutSeat) ? args.rules.goingOutBonus : 0;
    teamPoints[team.index] = mPoints + cBonus + reds3 + outBonus;
    for (const member of members) {
      const line = lines.find((l) => l.seat === member!.seat)!;
      line.meldPoints = Math.round(mPoints / members.length);
      line.canastaBonuses = Math.round((cBonus + outBonus) / members.length);
      line.redThreeBonus = Math.round(reds3 / members.length);
    }
  }

  // Normalise rounding so each team's lines sum exactly to the team delta.
  for (const team of args.teams) {
    const members = args.seats.filter((s) => s && s.teamIndex === team.index);
    if (members.length === 0) continue;
    const current = members.reduce((s, m) => {
      const l = lines.find((x) => x.seat === m!.seat)!;
      return s + l.meldPoints + l.canastaBonuses + l.redThreeBonus;
    }, 0);
    const diff = teamPoints[team.index]! - current;
    if (diff !== 0) {
      const first = lines.find((l) => l.seat === members[0]!.seat)!;
      first.meldPoints += diff;
    }
  }

  for (const line of lines) {
    line.total = line.meldPoints + line.canastaBonuses + line.redThreeBonus + line.handPenalty;
  }

  // Each team's round score is its lines' total (points on the table minus the
  // value of every card still in hand).
  const teamScores = args.teams.map((team) =>
    lines.filter((l) => args.seats.find((s) => s?.seat === l.seat)?.teamIndex === team.index)
      .reduce((sum, l) => sum + l.total, 0),
  );

  return {
    scores: lines,
    teamScores,
  };
}