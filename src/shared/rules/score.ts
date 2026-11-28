import { cardValue, isRedThree, isWild } from "../cards.ts";
import type { Card, GameRules, Meld, RoundScoreLine, TeamState } from "../types.ts";

export function meldPoints(melds: Meld[]): number {
  return melds.reduce((sum, m) => sum + m.cards.reduce((s, c) => s + cardValue(c), 0), 0);
}

/**
 * Canasta bonuses from the room's rules. A "clean" canasta (no wilds, i.e.
 * all real cards) scores rules.cleanCanasta; the first canasta laid by the
 * team ("closing") scores rules.closingCanasta; any further canasta scores
 * rules.mixedCanasta.
 */
export function canastaBonuses(rules: GameRules, melds: Meld[]): number {
  let total = 0;
  let closingAssigned = false;
  for (const meld of melds) {
    if (!meld.canasta) continue;
    const clean = !meld.cards.some(isWild);
    if (clean) {
      total += rules.cleanCanasta;
    } else if (!closingAssigned) {
      closingAssigned = true;
      total += rules.closingCanasta;
    } else {
      total += rules.mixedCanasta;
    }
  }
  return total;
}

/** A card left in hand. Red 3s score rules.redThreeBonus instead of their card value. */
function handPenaltyValue(rules: GameRules, card: Card): number {
  if (isRedThree(card)) return -rules.redThreeBonus;
  return -cardValue(card);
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
  /** Cards in hand when the player went out (concealed = no melds or all cards melded). */
  wentOutHand: Card[];
}): RoundResult {
  const lines: RoundScoreLine[] = [];
  const teamDeltas = args.teams.map(() => 0);

  for (const seat of args.seats) {
    if (!seat) continue;
    const team = args.teams[seat.teamIndex]!;
    const penalties = seat.hand.reduce((s, c) => s + handPenaltyValue(args.rules, c), 0);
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
    const cBonus = canastaBonuses(args.rules, team.melds);
    const outBonus = members.some((m) => m?.seat === args.wentOutSeat) ? args.rules.goingOutBonus : 0;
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