# Pile claim — resolved

The claim engine: claiming the pile is a dry run of the real engine, the pile
stays on the table until its top card is laid (or, for a red 3 on top, shown),
and a lay that contains the top card sweeps the cards under it into the hand.

## The old failure, explained

`tests/engine.test.ts` → "laying the top card brings the rest of the pile into
the hand" failed with `4 of C did not come into the hand`. It looked like a
harness or loop-bound problem, but it was two engine bugs:

1. **The sweep read the pile after the top had left it.** Laying the top card
   removes it from `game.discard` before `takeClaimedPile` runs, so the loop
   over "every card but the last" skipped the card that was then last — a
   three-card row under the top handed over only two. The claim now records the
   row it was made from (`GameState.pileClaimed`), and the sweep works from
   that, so the cards under the top come across whatever the table's list
   looks like at that moment.
2. **A claimed pile could not pay for a lay.** When the team was not yet on the
   board, `placeMeld` applied the opening total to the claim lay, so the pile's
   own top card did not count as the opening it is. A claim lay now opens the
   team (the claim itself already required a lay that pays the opening, see
   `canPickUpDiscard`).

Both are covered by `tests/engine.test.ts` (sweep by id, claim-then-lay, and
the refusal paths that put the pile back untouched).