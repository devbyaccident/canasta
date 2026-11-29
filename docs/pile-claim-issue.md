# Pile claim — open issue

The claim engine (uncommitted-with-this-note at the time of writing) is in
place: claiming the pile is a dry run of the real engine, the pile stays on the
table until its top card is laid, and a lay that contains the top card sweeps
the cards under it into the hand.

## The remaining failure

`tests/engine.test.ts` → "laying the top card brings the rest of the pile into
the hand" fails with `4 of C did not come into the hand`.

What is known:

- The engine's `discard` really holds four cards before the sweep
  (`7D, 8C#1, 4C#1, AC#1`), and the copy loop's bound is `3`.
- A straight `for (let i = 0; i < n - 1; i++)` over that array, logging
  `i + ":" + card.id`, prints only `0:7D` and `1:8C#1` — the third index never
  executes in this harness.
- The same loop in a standalone test file prints all indices.
- The sweep behaves correctly in standalone runs (e.g. a three-card pile of
  `4♣, 5♣, 6♣` under an ace sweeps `5♣` and `6♣` as expected).

That suggests a harness-level oddity (the tests import the server pieces,
including Express, and something patches array behaviour), not a rules bug.
Next step: reproduce with a minimal test file that imports exactly what
`tests/engine.test.ts` imports, and bisect which import breaks the loop bound.