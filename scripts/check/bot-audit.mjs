// Bot audit. Bots play whole turns inside playBotTurn, so we cannot look
// between their actions. Instead, this replays the engine's own decisions at
// every point a *bot* is about to decide by walking the same state machine:
//
//  - for each turn, ask the engine what it can do: can the pile be taken,
//    is there a legal meld (`hasLegalMeld`), does `bestMove` return something
//  - apply the bot's own choice (from bots.ts) so the game progresses
//  - flag any point where the bot would have had a move but found none
import { createGame, startNextRound, bestMove, hasLegalMeld, canPickUpDiscard } from "../../src/shared/rules/engine.ts";
import { botAction } from "../../src/server/bots.ts";
import { applyAction } from "../../src/shared/rules/engine.ts";

const stats = { turns: 0, meldTurns: 0, discardPlans: 0, noPlan: 0, pileTaken: 0, wildSwaps: 0, runs: 0, refused: 0 };
const problems = [];

for (let n = 0; n < 10; n++) {
  const four = n % 2 === 0;
  const names = four ? ["A", "B", "C", "D"] : ["A", "B", "C", "D", "E", "F"];
  const teams = four ? [[0, 2], [1, 3]] : [[0, 3], [1, 4], [2, 5]];
  const decks = Math.min(4, Math.max(2, Number(process.env.DECKS ?? 2)));
  let game = createGame({ names, teams, rules: { targetScore: 500, decks } });
  for (let steps = 0; steps < 2000 && game.phase !== "gameOver"; steps++) {
    if (game.phase === "roundOver") {
      game = startNextRound(game);
      continue;
    }
    const seat = game.currentSeat;
    if (game.stage === "mustDraw") {
      // The pile decision is the one thing a human sees differently.
      const canTake = canPickUpDiscard(game, seat);
      const action = botAction(game, seat);
      if (canTake && action?.type === "draw-discard") stats.pileTaken++;
      const res = applyAction(game, seat, action);
      if (!res.ok) {
        problems.push(`game ${n}: draw ${action?.type} refused: ${res.error}`);
        break;
      }
      game = res.state;
      continue;
    }
    stats.turns++;
    const meldable = hasLegalMeld(game, seat);
    const plan = bestMove(game, seat);
    if (meldable) stats.meldTurns++;
    if (!plan) stats.noPlan++;
    else if (plan.kind === "discard") stats.discardPlans++;
    // Wild swaps the UI would offer: an unlocked meld with a wild and a natural
    // of the meld's rank in hand.
    for (const team of game.teams) {
      for (const meld of team.melds) {
        if (meld.canasta || meld.locked) continue;
        const wild = meld.cards.find((c) => c.rank === "2" || c.rank === "JOKER");
        const pay = game.seats[seat]?.hand.find((c) => c.rank === meld.rank && c.rank !== "2" && c.rank !== "JOKER");
        if (wild && pay) stats.wildSwaps++;
      }
    }
    const action = botAction(game, seat);
    if (!action) {
      problems.push(`game ${n}: no bot action at ${game.stage}`);
      break;
    }
    // Runs are the newest shape: count them so a silent regression (runs
    // never proposed) shows up in the audit line rather than passing quietly.
    if (action.type === "meld" && action.shape === "run") stats.runs++;
    const res = applyAction(game, seat, action);
    if (!res.ok) {
      stats.refused++;
      problems.push(`game ${n}: ${action.type} refused: ${res.error}`);
      break;
    }
    game = res.state;
  }
}

console.log(JSON.stringify(stats));
console.log(problems.length ? problems.slice(0, 6).join("\n") : "bot audit: ok");
process.exit(problems.length ? 1 : 0);