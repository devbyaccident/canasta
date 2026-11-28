// Engine simulation: bots play whole games with no server. Catches stuck turns
// and turns that never end. GAMES=26 by default; check/ sim takes a few seconds.
import { createGame, startNextRound } from "../../src/shared/rules/engine.ts";
import { playBotTurn } from "../../src/server/bots.ts";

const GAMES = Number(process.env.GAMES ?? 26);
let failures = 0;
let maxHand = 0;
const log = [];

for (let n = 0; n < GAMES; n++) {
  const four = n % 2 === 0;
  const names = four ? ["A", "B", "C", "D"] : ["A", "B", "C", "D", "E", "F"];
  const teams = four ? [[0, 2], [1, 3]] : [[0, 3], [1, 4], [2, 5]];
  // DECKS=3 or 4 exercises the bigger stock; 2 is the default.
  const decks = Math.min(4, Math.max(2, Number(process.env.DECKS ?? 2)));
  let game = createGame({ names, teams, rules: { targetScore: 500, decks } });
  let steps = 0;
  let rounds = 0;
  while (game.phase !== "gameOver" && steps < 20000) {
    if (game.phase === "roundOver") {
      rounds++;
      game = startNextRound(game);
      continue;
    }
    const seat = game.currentSeat;
    const before = { hand: game.seats[seat].hand.length, stage: game.stage };
    const next = playBotTurn(game, seat);
    if (!next) {
      failures++;
      log.push(`game ${n} step ${steps}: bot made no move (stage ${before.stage}, hand ${before.hand})`);
      break;
    }
    game = next;
    steps++;
    // A bot turn must end with someone else to move or a finished round.
    if (game.phase === "playing" && game.currentSeat === seat && game.stage !== "roundEnd") {
      failures++;
      log.push(`game ${n} step ${steps}: seat ${seat} kept the turn`);
      break;
    }
    for (const p of game.seats) {
      // A hand can legitimately get big (a pile take buys up to 7 cards a
      // turn), but the stock never grows: the deck plus every hand is fixed.
      if (p && p.hand.length + p.heldWilds.length > maxHand) maxHand = p.hand.length + p.heldWilds.length;
    }
  }
  if (game.phase !== "gameOver") {
    failures++;
    log.push(`game ${n}: did not finish in ${steps} steps (phase ${game.phase})`);
  } else {
    const top = Math.max(...game.teams.map((t) => t.score));
    log.push(`game ${n}: ${four ? 4 : 6} players, ${rounds + 1} rounds, ${steps} steps, winner ${top}`);
  }
}

console.log(log.join("\n"));
console.log(`\nlargest hand seen: ${maxHand} cards`);
console.log(`${GAMES} games, ${failures} hard failure(s)`);
process.exit(failures ? 1 : 0);