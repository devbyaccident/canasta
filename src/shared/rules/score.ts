import { cardValue, isRedThree, isWild } from "../cards.ts";
import type { Card, Meld, Rank, RoundScoreLine, TeamState } from "../types.ts";

/**
 * Canasta bonuses. A "clean" canasta (no wilds, i.e. all real cards) scores
 * 300; the first canasta laid by the team ("closing") scores 200; any further
 * canasta scores 100.
 */
export const CLEAN_CANASTA_BONUS = 300;
export const CLOSING_CANASTA_BONUS = 200;
export const CANASTA_BONUS = 100;
export const RED_THREE_BONUS = 100;
export const GOING_OUT_BONUS = 100;
export const CONCEALED_BONUS = 100;

export function meldPoints(melds: Meld[]): number {
  return melds.reduce((sum, m) => sum + m.cards.reduce((s, c) => s + cardValue(c), 0), 0);
}

export function canastaBonuses(melds: Meld[]): number {
  let total = 0;
  let closingAssigned = false;
  for (const meld of melds) {
    if (!meld.canasta) continue;
    const clean = !meld.cards.some(isWild);
    if (clean) {
      total += CLEAN_CANASTA_BONUS;
    } else if (!closingAssigned) {
      closingAssigned = true;
      total += CLOSING_CANASTA_BONUS;
    } else {
      total += CANASTA_BONUS;
    }
  }
  return total;
}

/** A card that was left in hand (or foot). Red 3s score +100 instead of their card value. */
function handPenaltyValue(card: Card): number {
  if (isRedThree(card)) return -RED_THREE_BONUS;
  return -cardValue(card);
}

export interface RoundResult {
  scores: RoundScoreLine[];
  teamScores: number[];
}

export function scoreRound(args: {
  seats: Array<{ seat: number; name: string; hand: Card[]; teamIndex: number } | null>;
  teams: TeamState[];
  wentOutSeat: number;
  /** Cards in hand when the player went out (concealed = no melds or all cards melded). */
  wentOutHand: Card[];
}): RoundResult {
  const lines: RoundScoreLine[] = [];
  const teamDeltas = args.teams.map(() => 0);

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

  // Melds and canasta bonuses are team-level; attribute to the first seat of the team.
  for (const team of args.teams) {
    const members = args.seats.filter((s) => s && s.teamIndex === team.index);
    const mPoints = meldPoints(team.melds);
    const cBonus = canastaBonuses(team.melds);
    const outBonus = members.some((m) => m?.seat === args.wentOutSeat) ? GOING_OUT_BONUS : 0;
    teamDeltas[team.index] = mPoints + cBonus + outBonus;
    for (const member of members) {
      const line = lines.find((l) => l.seat === member!.seat)!;
      line.meldPoints = Math.round(mPoints / members.length);
      line.canastaBonuses = Math.round((cBonus + outBonus) / members.length);
    }
  }

  // Normalise rounding so each team's lines sum exactly to the team delta.
  for (const team of args.teams) {
    const members = args.seats.filter((s) => s && s.teamIndex === team.index);
    if (members.length === 0) continue;
    const current = members.reduce((s, m) => {
      const l = lines.find((x) => x.seat === m!.seat)!;
      return s + l.meldPoints + l.canastaBonuses;
    }, 0);
    const diff = teamDeltas[team.index]! - current;
    if (diff !== 0) {
      const first = lines.find((l) => l.seat === members[0]!.seat)!;
      first.meldPoints += diff;
    }
  }

  for (const line of lines) {
    line.total = line.meldPoints + line.canastaBonuses + line.handPenalty;
    const teamIndex = args.seats.find((s) => s?.seat === line.seat)!.teamIndex;
    teamDeltas[teamIndex]! += line.total;
  }

  return {
    scores: lines,
    teamScores: teamDeltas,
  };
}