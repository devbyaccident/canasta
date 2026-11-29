import { toast, clearToken } from "./net.js";
import { onState, socket } from "./session.js";
import { cardEl, cardBack, cardView, rankText, rankPlural, describe, sortHand, seatName, runLabel, RUN_RANK_ORDER } from "./cards.js";
import { enablePush, registerServiceWorker } from "./push.js";
import { applyAction, bestMove, gameFromView, multiAction, pileTakeCount, topCardLays } from "../shared/rules/engine.js";
import { takesRunCard } from "../shared/rules/run-slots.js";
import { boardThreshold, sortRun } from "../shared/rules/validate.js";
import { installDrag, installDragStyles } from "./drag.js";
import { applyCardColours, loadPrefs, savePrefs, CARD_COLOURS } from "./rules.js";

const params = new URLSearchParams(location.search);
const roomCode = (params.get("room") || "").toUpperCase();

const $ = (sel) => document.querySelector(sel);
const net = socket();
/**
 * The id the pile's claimed top card is shown under in the hand strip. The
 * card is not in the hand yet, so it carries a placeholder id: the play it is
 * part of carries the card's real id, which the card's dataset keeps.
 */
const BLANK = "__pile__";
const isPileCard = (card) => card?.id === BLANK;

const state = {
  app: null,
  game: null,
  hand: [],
  selected: new Set(),
  mode: "idle", // idle | new-meld | add-to
  targetMeldId: null,
  /** "set" or "run" while the new-lay editor is open. */
  newShape: "set",
  /**
   * Lays confirmed but not sent yet, so a team can open with several. Each is
   * `{ rank, cardIds, shape?, startSuit? }`; they go out in one action.
   */
  draft: [],
  /** Card ids in the player's own preferred order; unknown cards sort in. */
  order: [],
  /** Runs: the rank each selected wild stands for, keyed by card id. */
  runWilds: {},
  /**
   * Set the moment this player claims the pile, so the strip shows its top
   * card during the round trip. After that the view supplies the card.
   */
  pileCard: null,
};

// ---------------------------------------------------------------------------
// Hand order (kept per room, on this device)
// ---------------------------------------------------------------------------

const ORDER_KEY = () => `canasta.hand.${roomCode || localStorage.getItem("canasta.room") || "x"}`;

function loadOrder() {
  try {
    const saved = JSON.parse(localStorage.getItem(ORDER_KEY()) || "[]");
    state.order = Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : [];
  } catch {
    state.order = [];
  }
}

function saveOrder() {
  try {
    localStorage.setItem(ORDER_KEY(), JSON.stringify(state.order));
  } catch {
    // Private mode: order simply resets next time.
  }
}

/** Hand in the player's own order, with new cards in their sorted slot. */
function orderedHand(cards) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const kept = state.order.map((id) => byId.get(id)).filter(Boolean);
  const seen = new Set(kept.map((c) => c.id));
  const fresh = sortHand(cards.filter((c) => !seen.has(c.id)));
  for (const f of fresh) {
    // Place each new card next to its rank neighbours in the kept order.
    let at = kept.length;
    for (let i = kept.length - 1; i >= 0; i--) {
      if (kept[i].rank === f.rank || sortHand([kept[i], f])[0] === kept[i]) {
        at = i + 1;
        break;
      }
    }
    kept.splice(at, 0, f);
  }
  return kept;
}

function game() {
  return state.app?.view.game ?? null;
}
function me() {
  return state.app?.view.me ?? null;
}
function room() {
  return state.app?.view.room ?? null;
}

/** True when this player has claimed the pile and still owes its play. */
function holdsClaim(view = state.app?.view) {
  const g = view?.game;
  return !!g && g.pileTakenBy !== null && g.currentSeat === view?.me?.seat;
}

// ---------------------------------------------------------------------------
// Networking
// ---------------------------------------------------------------------------

function boot() {
  void registerServiceWorker();
  // Colour choice first, before any card is drawn, so nothing flashes.
  const prefs = loadPrefs();
  applyCardColours(prefs.cardColours);
  mountColourChoice(prefs);
  // Resume on every (re)connect, not just the first: a phone that sleeps for
  // ten minutes comes back with a fresh socket and needs its seat again.
  net.onOpen(() => {
    const token = localStorage.getItem("canasta.token") || "";
    if (token) net.send({ t: "resume", token });
  });
}

net.on("error", (msg) => {
  if (/session|rejoin/i.test(msg.message)) {
    // One resend, then treat the seat as truly gone.
    const token = localStorage.getItem("canasta.token") || "";
    if (token && !sessionStorage.getItem("canasta.retried")) {
      sessionStorage.setItem("canasta.retried", "1");
      net.send({ t: "resume", token });
      return;
    }
    clearToken();
    location.href = "/";
    return;
  }
  toast(msg.message);
});
net.onOpen(() => sessionStorage.removeItem("canasta.retried"));
net.on("left", () => {
  clearToken();
  location.href = "/";
});

onState((msg) => {
  const previous = game();
  state.app = msg;
  const current = game();
  if (current) {
    state.hand = msg.view.me?.hand ?? [];
    const ids = new Set(state.hand.map((c) => c.id));
    for (const id of [...state.selected]) if (!ids.has(id)) state.selected.delete(id);
    if (!ids.size) {
      state.selected.clear();
      state.mode = "idle";
      state.targetMeldId = null;
    }
    if (!holdsClaim(msg.view)) {
      // The pile went back (a discard, a pass, or someone else's turn): its
      // top card was never this player's to keep.
      state.pileCard = null;
      state.selected.delete(BLANK);
      delete state.runWilds[BLANK];
    }
  }
  if (msg.view.room.phase === "lobby") {
    location.replace("/");
    return;
  }
  render();
  announceTurn(previous, current);
  if (!seenRules) {
    seenRules = true;
    localStorage.setItem("canasta.seenRules", "1");
    toast("Your turn — tap the stock or the pile, play cards if you can, then discard.");
  }
});

function send(action) {
  net.send({ t: "action", action });
}

// Debug hook for browser tests: lets a test inspect the live engine copy.
globalThis.__canasta = {
  game: () => game(),
  me,
  view: () => state.app?.view ?? null,
  // The table's own transient state, for tests: the draft, the selection and
  // the editor's mode. Not sent to the server and not a player's business.
  ui: () => state,
  // Browser tests patch the view and ask for a redraw through this.
  render,
  // ...and this, through the same door a click uses, so a faked click sends
  // exactly what a player's click would.
  send,
};

// ---------------------------------------------------------------------------
// Turn alerting (in-tab; Web Push covers the closed-tab case)
// ---------------------------------------------------------------------------

let lastAimed = null;
/** AudioContext created lazily; browsers only allow sound after a gesture. */
let audio = null;
function unlockAudio() {
  try {
    audio ??= new (window.AudioContext ?? window.webkitAudioContext)();
    if (audio.state === "suspended") void audio.resume();
  } catch {
    audio = null;
  }
}
document.addEventListener("pointerdown", unlockAudio, { once: true });
document.addEventListener("keydown", unlockAudio, { once: true });

/** "Your turn": a vibrate where allowed, a soft two-note chime everywhere. */
function buzz() {
  // Chrome logs an error to the console if vibrate is called before any tap;
  // only reach for it once the page has been interacted with.
  if (navigator.userActivation?.hasBeenActive !== false) {
    try {
      navigator.vibrate?.([90, 60, 90]);
    } catch {
      /* browsers without vibration */
    }
  }
  try {
    if (!audio || audio.state !== "running") return;
    const now = audio.currentTime;
    for (const [freq, at] of [[880, 0], [1320, 0.14]]) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + at);
      gain.gain.exponentialRampToValueAtTime(0.18, now + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.22);
      osc.connect(gain).connect(audio.destination);
      osc.start(now + at);
      osc.stop(now + at + 0.24);
    }
  } catch {
    /* audio unavailable: the title change still shows in the tab */
  }
}
function announceTurn(previous, current) {
  if (!current || current.phase !== "playing") return;
  const mySeat = me()?.seat ?? null;
  if (mySeat === null) return;
  const isMine = current.currentSeat === mySeat && current.stage !== "roundEnd";
  const changed = !previous || previous.currentSeat !== current.currentSeat;
  if (isMine && changed && lastAimed !== current.roundId + current.currentSeat) {
    lastAimed = current.roundId + current.currentSeat;
    buzz();
    document.title = "Your turn — Canasta";
    setTimeout(() => {
      document.title = "Canasta";
    }, 8000);
  } else if (!isMine && current.currentSeat !== mySeat) {
    document.title = `${room()?.seats[current.currentSeat]?.name ?? "Someone"}'s turn — Canasta`;
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Radio buttons for the suit palette, mirrored from the lobby's preference. */
function mountColourChoice(prefs) {
  const box = $("#table-card-colours");
  if (!box) return;
  box.replaceChildren();
  for (const choice of CARD_COLOURS) {
    const label = document.createElement("label");
    label.className = "colour-choice";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "table-card-colours";
    radio.value = choice.key;
    radio.checked = choice.key === prefs.cardColours;
    radio.addEventListener("change", () => {
      prefs.cardColours = choice.key;
      savePrefs(prefs);
      applyCardColours(choice.key);
    });
    const preview = document.createElement("span");
    preview.className = "colour-preview";
    for (const [suit, glyph] of [["S", "\u2660"], ["H", "\u2665"], ["D", "\u2666"], ["C", "\u2663"]]) {
      const pip = document.createElement("span");
      pip.className = `suit-${suit}`;
      pip.textContent = glyph;
      preview.append(pip);
    }
    const name = document.createElement("strong");
    name.textContent = choice.label;
    label.append(radio, preview, name);
    box.append(label);
  }
}

/** Lay cards if you like, then discard: the discard is always available. */
function canDiscard() {
  // The view redacts whose turn it is for the other players, so a state seen
  // here is always this player's own; the stage alone tells the story.
  const g = game();
  if (!g || g.phase !== "playing") return false;
  if (g.stage === "mustMeldOrDiscard") return true;
  // A seat looking at its own turn may hold a view that kept "mustDraw"
  // while a pickup already happened; the server is the judge either way.
  return g.stage === "mustDraw" && g.discardPickupAllowed === false;
}

function render() {
  const g = game();
  const mySeat = me()?.seat ?? null;
  if (!g) return;

  const myTurn = g.currentSeat === mySeat && g.phase === "playing";
  const playing = g.phase === "playing";
  const mustDraw = playing && myTurn && g.stage === "mustDraw";

  $("#round").textContent = `Round ${g.round}`;
  $("#log").textContent = g.lastAction ?? "";
  renderRuleFacts(g);

  // Opponents ring.
  renderOpponents(g, mySeat);

  // Centre: stock + discard.
  const stockBtn = $("#stock");
  stockBtn.innerHTML = "";
  stockBtn.append(cardBack(g.stockCount));
  stockBtn.disabled = !mustDraw;
  stockBtn.classList.toggle("highlight", mustDraw);

  const discardBtn = $("#discard");
  discardBtn.innerHTML = "";
  if (g.discardTop) discardBtn.append(cardEl(g.discardTop));
  else discardBtn.append(cardBack());
  // The pile can be taken only on this player's own draw, and only when a
  // play of its top card exists to pay for it: `takeable()` is both.
  const canTake = mustDraw && takeable();
  // Tapping always opens the pile, so every player can see what was thrown.
  discardBtn.disabled = !playing;
  discardBtn.classList.toggle("highlight", canTake);
  $("#discard-count").textContent = g.discardCount
    ? `${g.discardCount} on the pile — tap to see`
    : "Pile empty";
  discardBtn.setAttribute(
    "aria-label",
    canTake ? "See the pile and play its top card to take it" : "See the cards on the discard pile",
  );

  // Melds.
  renderMelds(g, mySeat);

  // Hand.
  renderHand(g, mySeat);

  // A claimed pile opens on its own play when nobody has started one (this is
  // a one-shot: it only fires when the editor is closed and nothing is picked).
  offerPilePlay(g, mySeat);

  // Controls.
  const controls = $("#controls");
  controls.innerHTML = "";
  if (mustDraw) {
    const help = document.createElement("p");
    help.className = "hint";
    const claim = g.discardTop;
    // Only promise a play of the top card when one actually exists.
    help.textContent = takeable()
      ? `Tap the discard pile to play its ${describe(claim)} and take the rest, or tap the stock to draw.`
      : g.discardPickupAllowed
        ? "The pile needs a play of its top card to come over, and you have none: tap the stock to draw."
        : "Tap the stock to draw.";
    controls.append(help);
  } else if (myTurn && g.stage === "mustMeldOrDiscard") {
    // A claimed pile is on loan: the hint says what pays for it, and what
    // happens if it is not paid.
    if (g.pileTakenBy === mySeat && g.pileClaimTop) {
      const hint = document.createElement("p");
      hint.className = "hint";
      hint.textContent = `Play the ${describe(g.pileClaimTop)} to take the rest of the pile — or discard, and the pile goes back.`;
      controls.append(hint);
    }
    // A hint, not a rule: only appear for players who asked for it.
    const best = button("Best move");
    best.addEventListener("click", () => {
      const seat = me().seat;
      let start = playableState();
      let move = start ? bestMove(start, seat) : null;
      // A pile claim has to be played before the rest of the turn can be
      // planned: taking it is the first step, and the plan follows it.
      let claim = move?.kind === "meld" ? move.claim ?? null : null;
      if (claim && !canTakePile(game())) claim = null;
      if (claim) {
        const claimed = applyAction(start, seat, { type: "draw-discard" });
        if (claimed.ok) {
          start = claimed.state;
          move = bestMove(start, seat);
        } else {
          move = null;
        }
      }
      if (!move) {
        toast("No legal move found.");
        return;
      }
      // A discard move has no meld plan; meld moves carry every meld they lay.
      const plan = move.kind === "meld"
        ? (move.plan?.length ? move.plan : [{ rank: move.rank, meldId: move.meldId, cardIds: move.cardIds }])
        : [];
      // Dry-run the whole turn so the review shows the real final discard.
      // The plan is one action, judged as such: several small plays can open
      // the team together.
      let g = start;
      let failed = null;
      if (plan.length) {
        const res = applyAction(start, seat, multiAction(plan));
        if (res.ok) g = res.state;
        else failed = res.error;
      }
      if (failed) {
        toast(failed);
        return;
      }
      let discard = null;
      if (move.kind === "discard") {
        discard = move.cardId;
      } else if (g.phase === "playing") {
        const pick = bestMove(g, seat);
        if (pick?.kind !== "discard") {
          toast("Cards ready — finish the turn with a discard.");
          return;
        }
        discard = pick.cardId;
      }
      openBestMove(start, seat, plan, discard, claim);
    });
    // Lays go on the table by tapping them; this button is only for new lays.
    const newMeld = button("Play cards", true);
    newMeld.addEventListener("click", () => beginMeld(null));
    const discard = button("Discard");
    discard.id = "discard-sel";
    // Whether a discard is open is all this button asks; there is no lay it
    // has to wait for. Decided before any dry-run so the flag is the live one.
    discard.disabled = canDiscard() !== true;
    discard.addEventListener("click", () => {
      const [id] = [...state.selected];
      send({ type: "discard", cardId: id });
      state.selected.clear();
    });
    controls.append(newMeld, discard);
    if (loadPrefs().bestMove) controls.prepend(best);
    if (state.mode === "new-meld") {
      const head = document.createElement("div");
      head.className = "meld-editor";
      const label = document.createElement("span");
      const shape = state.newShape;
      if (shape === "run") {
        const suit = runShapeSuit();
        label.textContent = suit
          ? `Playing a run ${runLabel(selectedNaturals())} — ${selectedValue()} points`
          : `Playing a run — ${selectedValue()} points`;
      } else {
        const rank = guessedRank();
        label.textContent = `Playing ${rank ? rankPlural(rank) : "…"} — ${selectedValue()} points`;
      }
      head.append(label);
      // A run's wilds need a place. Each one starts on the next free rank and
      // the player can move it to any other open rank (the ends included).
      if (shape === "run" && selectedCards().some((c) => c.rank === "2" || c.rank === "JOKER")) {
        head.append(wildPicker());
      }
      {
        const shapes = document.createElement("div");
        shapes.className = "shape-chips";
        for (const [key, text] of [["set", "Set"], ["run", "Run"]]) {
          const chip = button(text);
          chip.className = shape === key ? "chip on" : "chip";
          chip.setAttribute("aria-pressed", String(shape === key));
          chip.addEventListener("click", () => {
            state.newShape = key;
            render();
          });
          shapes.append(chip);
        }
        head.append(shapes);
      }
      const go = button(state.draft.length ? `Play all ${state.draft.length + 1}` : "Play cards", true);
      go.disabled = shape === "run" ? !runShapeSuit() : !guessedRank();
      go.addEventListener("click", confirmMeld);
      const more = button("Add another play");
      more.disabled = !guessedRank();
      more.addEventListener("click", addAnotherLay);
      const cancel = button("Cancel");
      cancel.addEventListener("click", () => {
        clearDraft();
        render();
      });
      head.append(go, more, cancel);
      controls.append(head);
    } else if (state.mode === "add-to") {
      // The lay was tapped on the table; the cards tapped since go onto it.
      const head = document.createElement("div");
      head.className = "meld-editor";
      const meld = findMeld(state.targetMeldId);
      const what = !meld
        ? "a play"
        : meld.shape === "run"
          ? `the run ${meld.runLabel ?? runLabel(meld.cards)}`
          : rankPlural(meld.rank);
      const label = document.createElement("span");
      label.textContent = state.selected.size
        ? `${selectedValue()} points onto ${what}`
        : `Tap the cards to add to ${what}`;
      head.append(label);
      const go = button("Add cards", true);
      go.disabled = state.selected.size === 0;
      go.addEventListener("click", confirmAdd);
      const cancel = button("Cancel");
      cancel.addEventListener("click", () => {
        state.mode = "idle";
        state.targetMeldId = null;
        state.selected.clear();
        render();
      });
      head.append(go, cancel);
      controls.append(head);
    } else {
      const hint = document.createElement("p");
      hint.className = "hint";
      if (state.selected.size > 0) {
        hint.textContent = "Tap a play on the table to add these cards to it, or play them as new cards with Play cards.";
      } else {
        hint.textContent = "Tap a play on the table to add to it, or Play cards. Then discard.";
      }
      controls.append(hint);
    }
    // The draft: one tile per lay, with the running opening total.
    if (state.draft.length > 0) controls.append(draftPanel());
  } else {
    const p = document.createElement("p");
    p.className = "hint";
    if (playing && g.currentSeat !== mySeat) {
      controls.append(notifyButton());
    }
    if (g.phase === "roundOver" || g.phase === "gameOver") {
      p.textContent = "Round finished.";
    } else if (playing) {
      const name = room()?.seats[g.currentSeat]?.name ?? "Someone";
      p.textContent = `Waiting for ${name}…`;
    }
    controls.append(p);
  }

  renderRoundOver(g);

  // The pile sheet is a list of the table's pile: if it is open when a new
  // state arrives (someone across the table discards, or the pile is taken),
  // it has to show the pile as it is now, not as it was when it was opened.
  if (!$("#discard-sheet").hidden) openPile();
}

function notifyButton() {
  const btn = button("Notify me when it's my turn");
  btn.className = "ghost small";
  btn.addEventListener("click", askForPush);
  return btn;
}

/** Ask for push once the player has interacted (the lobby button does this too). */
async function askForPush() {
  try {
    await enablePush((msg) => net.send(msg));
  } catch (err) {
    console.warn("push unavailable", err);
  }
}

function button(label, primary = false) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  if (primary) b.className = "primary";
  return b;
}

/** The help sheet and a small header note follow the room's own rules. */
function renderRuleFacts(g) {
  const r = g.rules;
  if (!r) return;
  const text = (id, value) => {
    const el = $(id);
    if (el) el.textContent = String(value);
  };
  text("#rule-open", r.boardThresholds.join("/"));
  text("#rule-open-short", boardThreshold(r, 0));
  // The opening number, shown with the score band that asks for it.
  text("#rule-open-low", boardThreshold(r, 0));
  text("#rule-open-mid", boardThreshold(r, 1000));
  text("#rule-open-high", boardThreshold(r, 1500));
  text("#rule-canasta-short", r.canastaSize);
  text("#rule-clean-short", r.cleanCanasta);
  text("#rule-closing-short", r.closingCanasta);
  text("#rule-out-short", r.goingOutBonus);
  text("#rule-target-short", r.targetScore);
  text("#rule-red3-short", r.redThreeBonus);
  text("#rule-canasta", r.canastaSize);
  text("#rule-clean", r.cleanCanasta);
  text("#rule-closing", r.closingCanasta);
  text("#rule-mixed", r.mixedCanasta);
  text("#rule-out", r.goingOutBonus);
  text("#rule-red3", r.redThreeBonus);
  text("#rule-target", r.targetScore);
  const double = $("#rule-red3-double");
  if (double) double.hidden = r.redThreeDoubled !== true;
  const lockHint = $("#discard-count");
  void lockHint;
}

function renderOpponents(g, mySeat) {
  const ring = $("#opponents");
  ring.replaceChildren();
  const total = g.seatCounts.length;
  for (let offset = 1; offset < total; offset++) {
    const seat = (mySeat + offset) % total;
    const info = room()?.seats[seat];
    const el = document.createElement("div");
    el.className = "opponent";
    if (g.currentSeat === seat) el.classList.add("active");
    if (!info?.connected) el.classList.add("offline");
    const myTeam = g.seatTeams[mySeat];
    if (g.seatTeams[seat] === myTeam) el.classList.add("partner");
    el.innerHTML = `
      <span class="who">${info?.name ?? "Empty"}</span>
      <span class="count">${g.seatCounts[seat]} cards</span>
      <span class="team">${g.seatTeams[seat] === myTeam ? "partner" : `team ${g.seatTeams[seat] + 1}`}${info?.connected ? "" : " · offline"}</span>
      <span class="meldline">${meldSummary(g, g.seatTeams[seat])}</span>`;
    el.addEventListener("click", () => toast(info ? `${info.name}: ${g.seatCounts[seat]} cards` : "Empty seat"));
    ring.append(el);
  }
}

function renderMelds(g, mySeat) {
  const wrap = $("#melds");
  wrap.replaceChildren();
  g.melds.forEach((melds, teamIndex) => {
    const section = document.createElement("section");
    section.className = "team-melds";
    const mine = teamIndex === g.seatTeams[mySeat];
    if (mine) section.classList.add("mine");
    const names = room()
      .seats.map((s, i) => (s && g.seatTeams[i] === teamIndex ? s.name : null))
      .filter(Boolean)
      .join(" & ");
    const head = document.createElement("header");
    head.innerHTML = `<span>${names || `Team ${teamIndex + 1}`}</span>
      <span class="score">${g.teamScores[teamIndex]} pts · table ${g.meldValues[teamIndex]}</span>`;
    section.append(head);
    // Red 3s a team has played sit on its strip, in the order they were
    // played. They are not plays on the table: nothing can be added to them,
    // and their 100 never counted towards the team's opening.
    const reds = (g.redThrees ?? []).filter((r) => (g.seatTeams[r.seat] ?? -1) === teamIndex);
    if (reds.length) {
      const strip = document.createElement("div");
      strip.className = "red-three-strip";
      for (const { seat, card } of reds) {
        const view = cardView(card, { size: [32, 44] });
        view.title = `${whoName(seat)} played ${describe(card)}`;
        strip.append(view);
      }
      const label = document.createElement("span");
      label.className = "red-three-label";
      // The bonus is the room's, not a hard 100: the rules sheet says so.
      const each = g.rules?.redThreeBonus ?? 100;
      label.textContent = `Red 3s ×${reds.length} · ${reds.length * each}`;
      strip.append(label);
      section.append(strip);
    }
    const row = document.createElement("div");
    row.className = "meld-row";
    if (melds.length === 0) {
      const none = document.createElement("span");
      none.className = "no-melds";
      none.textContent = "Nothing played yet";
      row.append(none);
    }
    const myTurnNow = g.currentSeat === mySeat && g.stage === "mustMeldOrDiscard";
    for (const meld of melds) {
      const box = document.createElement("div");
      box.className = `meld${meld.canasta ? " canasta" : ""}${meld.locked ? " locked" : ""}${state.targetMeldId === meld.id ? " targeting" : ""}`;
      box.dataset.meldId = meld.id;
      const top = document.createElement("div");
      top.className = "meld-label";
      const isRun = meld.shape === "run";
      const label = isRun ? meld.runLabel ?? runLabel(meld.cards) : rankPlural(meld.rank);
      // A canasta is complete: its cards turn face down on the table and the
      // label says so, since nothing can be taken or added to it any more.
      top.textContent = meld.canasta ? `${label} · canasta 🔒` : label;
      const cards = document.createElement("div");
      cards.className = `meld-cards${meld.canasta ? " face-down" : ""}`;
      if (meld.canasta) {
        box.classList.add("flipped");
        // Only turn over once, the first time this seated player sees it done.
        if (!seenCanastas.has(meld.id)) {
          seenCanastas.add(meld.id);
          box.classList.add("turning");
        }
      } else {
        seenCanastas.delete(meld.id);
      }
      for (const card of meld.cards) {
        if (meld.canasta) {
          cards.append(facedownCard(card));
          continue;
        }
        const el = miniCard(card);
        const wild = card.rank === "2" || card.rank === "JOKER";
        // A wild you could swap for is tappable, so taking one does not need
        // the player to guess the rule.
        const swapCard = wild && !meld.locked && myTurnNow ? swapFor(meld, card) : null;
        if (swapCard) {
          el.classList.add("takeable");
          el.setAttribute("aria-label", `Take ${describe(card)}, swapping in your ${describe(swapCard)}`);
          el.title = `Tap to take this wild (swap in ${describe(swapCard)})`;
          el.addEventListener("click", (event) => {
            event.stopPropagation();
            askTakeWild(meld, card, swapCard);
          });
        }
        cards.append(el);
      }
      box.append(top, cards);
      if (mine && myTurnNow && !meld.locked) {
        box.classList.add("addable");
        box.addEventListener("click", () => {
          // Tapping a lay picks it; cards tapped in the hand go onto it and the
          // editor's button sends them. Tapping the same lay again lets go.
          if (state.mode === "add-to" && state.targetMeldId === meld.id) {
            state.mode = "idle";
            state.targetMeldId = null;
            render();
            return;
          }
          state.targetMeldId = meld.id;
          state.mode = "add-to";
          render();
        });
      }
      row.append(box);
    }
    section.append(row);
    wrap.append(section);
  });
}

function meldSummary(g, teamIndex) {
  const melds = g.melds[teamIndex] ?? [];
  if (melds.length === 0) return "nothing played";
  return melds
    .map((m) =>
      m.shape === "run"
        ? `${m.runLabel ?? runLabel(m.cards)}×${m.cards.length}${m.canasta ? "★" : ""}`
        : `${rankText(m.rank)}×${m.cards.length}${m.canasta ? "★" : ""}`,
    )
    .join(" ");
}

/**
 * The hand card that could take this wild: a same-rank natural for a set, a
 * card of the rank the wild fills for a run. A run's wild may sit at either
 * end (K-Joker-J), so its card is the first rank the run is missing between
 * its lowest and highest.
 */
function swapFor(meld, wild) {
  const hand = me()?.hand ?? [];
  if (meld.shape !== "run") return hand.find((h) => h.rank === meld.rank && h.rank !== "2" && h.rank !== "JOKER") ?? null;
  const naturals = meld.cards.filter((c) => c.rank !== "2" && c.rank !== "JOKER");
  if (naturals.length === 0) return null;
  const suit = meld.startSuit ?? naturals[0].suit;
  const held = new Set(naturals.map((c) => c.rank));
  const low = Math.min(...naturals.map((c) => runIndex(c.rank)));
  const high = Math.max(...naturals.map((c) => runIndex(c.rank)));
  for (let i = low; i <= high; i++) {
    const rank = RUN_RANK_ORDER[i];
    if (!held.has(rank)) return hand.find((h) => h.rank === rank && h.suit === suit) ?? null;
  }
  return null;
}

/** A meld card: the full face at ~30 px so rank and suit stay readable. */
function miniCard(card) {
  const el = cardEl(card, { mini: true, asDiv: true });
  el.classList.add("meld-card");
  el.title = describe(card);
  return el;
}

/** Canastas this player has already seen turned over, so they flip once. */
const seenCanastas = new Set();

/**
 * A canasta's card, face down. It keeps its suit class so the backs still
 * read red or black, and it says what it was so a tap or a reader still knows.
 */
function facedownCard(card) {
  const el = document.createElement("div");
  el.className = "meld-card facedown";
  if (card.suit === "H" || card.suit === "D") el.classList.add("red");
  el.dataset.id = card.id;
  el.setAttribute("aria-label", `${describe(card)}, face down in a canasta`);
  el.title = `${describe(card)} (canasta, face down)`;
  const back = cardBack();
  back.classList.add("small");
  el.append(back);
  return el;
}

// ---------------------------------------------------------------------------
// Confirmation sheet and the discard pile
// ---------------------------------------------------------------------------

let confirmAction = null;

/** Ask before anything irreversible: "open" shows a review, "ok" sends. */
function askConfirm({ title, text, cards = [], ok = "Confirm", open = null }) {
  $("#confirm-title").textContent = title;
  $("#confirm-text").textContent = text;
  const box = $("#confirm-cards");
  box.replaceChildren();
  for (const c of cards) box.append(cardEl(c, { mini: true, asDiv: true }));
  $("#confirm-ok").textContent = ok;
  confirmAction = open;
  $("#confirm-sheet").hidden = false;
}

function closeConfirm() {
  $("#confirm-sheet").hidden = true;
  confirmAction = null;
}

function askTakeWild(meld, wild, swapCard) {
  const where = meld.shape === "run" ? `the ${meld.runLabel ?? "run"}` : `the ${rankPlural(meld.rank)}`;
  askConfirm({
    title: "Take this wild?",
    text: `Swap your ${describe(swapCard)} for the ${describe(wild)} in ${where}.`,
    cards: [swapCard, wild],
    ok: "Take it",
    open: () => {
      send({ type: "take-wild", meldId: meld.id, wildId: wild.id, cardId: swapCard.id });
      state.selected.clear();
    },
  });
}

/** A seat's displayed name, for logs and the pile sheet. */
function whoName(seat) {
  const name = seatName(state.app?.view, seat);
  return name === "Empty" ? "Nobody" : name;
}

/** The Best-move review: show every card the turn would lay, then ask. */
function openBestMove(start, seat, plan, discardId, claim = null) {
  const cards = [];
  const lines = [];
  const rule = game()?.rules;
  const size = rule?.canastaSize ?? 7;
  for (const step of plan) {
    const meldCards = step.cardIds.map((id) => viewCard(id)).filter(Boolean);
    if (meldCards.length === 0) continue;
    cards.push(...meldCards);
    const value = meldCards.reduce((sum, c) => sum + cardValue(c), 0);
    const target = step.meldId
      ? (game().melds.flat().find((m) => m.id === step.meldId)?.cards.length ?? 0) + meldCards.length
      : meldCards.length;
    const canasta = target >= size ? " — makes a canasta" : "";
    const wilds = meldCards.filter((c) => c.rank === "2" || c.rank === "JOKER").length;
    const shape = wilds ? ` — ${meldCards.length - wilds} natural + ${wilds} wild` : "";
    const prefix = step.shape === "run"
      ? `New run ${runLabel(meldCards)}: `
      : step.meldId
        ? `Add to ${rankPlural(step.rank)}: `
        : `New ${rankPlural(step.rank)}: `;
    lines.push(`${prefix}${meldCards.map((c) => describe(c)).join(", ")} (${value} pts${canasta}${shape})`);
  }
  let discardCard = null;
  if (discardId) {
    discardCard = viewCard(discardId);
    if (discardCard) {
      cards.push(discardCard);
      lines.push(`Discard: ${describe(discardCard)}`);
    }
  }
  const onBoard = game().onBoard[me().teamIndex];
  const opens = !onBoard && plan.length > 0;
  const take = claim ? `Take the pile: play the ${describe(game().discardTop)} and the rest comes with it.\n` : "";
  const text = `${take}${lines.join("\n")}${opens ? "\nThis opens your team on the board." : ""}`;
  askConfirm({
    title: plan.length ? "Play this turn?" : "Discard this card?",
    text,
    cards,
    ok: "Play it",
    open: () => {
      if (claim) send({ type: claim });
      // The plan is one action: the engine judges the opening on the whole
      // list, so a turn of several small plays can open the team.
      if (plan.length) sendMeld(multiAction(plan));
      if (discardId) send({ type: "discard", cardId: discardId });
      state.selected.clear();
    },
  });
}

/**
 * Card points, mirroring src/shared/cards.ts (the hand is the player's own).
 * House variation: 4–10 are worth their number, face cards 10.
 */
function cardValue(c) {
  if (c.rank === "JOKER") return 50;
  if (c.rank === "2") return 20;
  if (c.rank === "A") return 20;
  if (c.rank === "3") return c.suit === "H" || c.suit === "D" ? 100 : 3;
  if (c.rank === "K" || c.rank === "Q" || c.rank === "J") return 10;
  return Number(c.rank);
}

function takeable() {
  const g = game();
  // A claim is only the current seat's, and it must pay for itself with a
  // play of its top card, or the pile would come straight back.
  return !!g && !!me() && g.phase === "playing" && canTakePile(g) && !!claimedPileTakes();
}

/** Every card still in the pile, newest first, with who threw it. */
function openPile() {
  const g = game();
  if (!g) return;
  const list = $("#pile-list");
  list.replaceChildren();
  const discards = g.discards ?? [];
  const note = $("#pile-note");
  if (discards.length === 0) {
    note.textContent = g.pileTakenBy !== null
      ? `Taken by ${whoName(g.pileTakenBy)}. Nothing is left on the table.`
      : "The pile is empty.";
  } else {
    const who = (seat) => (seat === -1 ? "Opening card" : whoName(seat));
    note.textContent = g.pileTakenBy !== null
      ? `Taken by ${whoName(g.pileTakenBy)}; these are the cards now on the table.`
      : "Newest at the top.";
    for (let i = discards.length - 1; i >= 0; i--) {
      const entry = discards[i];
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "who";
      name.textContent = who(entry.seat);
      li.append(name, cardEl(entry.card, { mini: true, asDiv: true }));
      list.append(li);
    }
  }
  renderPileTake(g);
  $("#discard-sheet").hidden = false;
}

/**
 * The sheet's primary button: play the top card and take the rest. Shown only
 * when such a play exists right now; the button then turns the sheet into the
 * table's lay editor, so the play is chosen the same way a hand card is.
 * A red 3 on the bottom can be shown for its 100 after the claim instead.
 */
function renderPileTake(g) {
  const btn = $("#pile-take");
  const takes = claimedPileTakes();
  if (!takes || !g.discardTop) {
    btn.hidden = true;
    return;
  }
  // How many cards come along is the pile's size, not the size of the lay
  // that pays for it: every card under the top comes into the hand.
  const mine = g.pileTakenBy === me()?.seat;
  const rest = mine ? g.discardCount : Math.max(0, g.discardCount - 1);
  btn.textContent = `Play the ${describe(g.discardTop)} and take ${rest} card${rest === 1 ? "" : "s"}`;
  btn.hidden = false;
}

/** The game as this player sees it, rebuilt into a state the engine reads. */
function pileState(g) {
  return gameFromView(g, state.hand, me()?.seat ?? 0);
}

function myTurnNow() {
  const g = game();
  return !!g && !!me() && g.currentSeat === me().seat;
}

/**
 * The lays this player could make by playing the pile's top card, or null when
 * the pile is not theirs to take at the moment. Each is dry-run by the engine,
 * so whatever comes back the server will accept.
 */
function claimedPileTakes() {
  const g = game();
  if (!g) return null;
  if (g.pileTakenBy === me()?.seat && claimedTop()) {
    const top = claimedTop();
    const takes = topCardLays(pileState(g), me().seat, top).filter((p) => p.type !== "play-red-three");
    return takes.length ? takes : null;
  }
  if (!canTakePile(g) || !g.discardTop) return null;
  return topCardLays(pileState(g), me().seat, g.discardTop).filter((p) => p.type !== "play-red-three");
}

/** True when this player's turn is waiting on the pile: claim it or draw. */
function canTakePile(g) {
  return !!g && g.phase === "playing" && g.stage === "mustDraw" && g.discardPickupAllowed && g.currentSeat === me()?.seat;
}

/** The claimed pile's top card, as returned by the view, or null. */
function claimedTop() {
  const g = game();
  return g && g.pileTakenBy === me()?.seat ? g.pileClaimTop ?? null : null;
}

/** The card an id names: in hand, the claimed pile top, or on a table lay. */
function viewCard(id) {
  const top = claimedTop();
  return (
    (me()?.hand ?? []).find((c) => c.id === id) ??
    (top?.id === id ? top : null) ??
    game()?.melds?.flat()?.find((m) => m.cards.some((c) => c.id === id))?.cards.find((c) => c.id === id) ??
    null
  );
}

/** Send a meld action, mapping the held placeholder back to the pile card. */
function sendMeld(action) {
  const top = claimedTop();
  const real = (ids) => ids.map((id) => (isPileCard({ id }) && top ? top.id : id));
  const fix = (lay) => ({ ...lay, cardIds: real(lay.cardIds) });
  send({
    ...fix(action),
    ...(action.lays ? { lays: action.lays.map(fix) } : {}),
  });
}

/**
 * Put the claimed pile's top card in the selection, opening the lay editor at
 * the same time: playing it is the whole point of having claimed the pile.
 */
function selectPileCard() {
  state.selected.add(BLANK);
  if (state.mode === "idle") {
    state.mode = "new-meld";
    state.targetMeldId = null;
    state.newShape = "set";
  }
}

/**
 * When a claim is owed to this player and they have not started a play, open
 * the editor on the pile's own card, so the one legal payoff is one tap away.
 */
function offerPilePlay(g, mySeat) {
  if (g.pileTakenBy !== mySeat || !g.pileClaimTop) return;
  if (g.currentSeat !== mySeat || g.stage !== "mustMeldOrDiscard") return;
  if (state.mode !== "idle" || state.selected.size > 0 || state.draft.length > 0) return;
  if (!claimedPileTakes()) return;
  selectPileCard();
  render();
}

/**
 * Take the pile: claim it, then hold its top card in the hand strip as if it
 * were dealt to this player. Playing that card (with Play cards, or by
 * dropping it on a table lay) is what brings the rest of the pile over.
 */
function playPileTop() {
  const g = game();
  if (!g || !myTurnNow()) return;
  if (g.pileTakenBy === me()?.seat) {
    // Already claimed (the sheet is still open): move straight to the play,
    // with the pile's top card already in the selection.
    $("#discard-sheet").hidden = true;
    beginMeld();
    state.selected.add(BLANK);
    render();
    return;
  }
  if (!canTakePile(g)) return;
  state.pileCard = { ...g.discardTop, id: BLANK };
  render();
  send({ type: "draw-discard" });
  $("#discard-sheet").hidden = true;
}

// ---------------------------------------------------------------------------
// Drag and drop
// ---------------------------------------------------------------------------

installDragStyles();
loadOrder();

installDrag($("#hand"), {
  cardFor: (el) =>
    el.dataset.id === BLANK && (claimedTop() ?? state.pileCard)
      ? { ...(claimedTop() ?? state.pileCard), id: BLANK }
      : state.hand.find((c) => c.id === el.dataset.id) ?? null,
  canPick: () => {
    const g = game();
    const my = me();
    return !!g && !!my && g.phase === "playing" && g.currentSeat === my.seat;
  },
  onReorder: (ids) => {
    state.order = ids.filter((id) => id !== BLANK);
    saveOrder();
    render();
  },
  targets: [
    {
      // A meld: drop a natural of its rank (a set) or a card at either end (a
      // run). The server decides legality; the checks here only catch a clear
      // mismatch so the player gets a plain-English reason.
      selectors: ["#melds .meld.addable"],
      accepts: (card) => card.rank !== "3",
      onDrop: (card, el) => {
        const meld = findMeld(el.dataset.meldId);
        if (!meld) return;
        // `fitsLay` already asks `takesRunCard` about a run's squares.
        if (!fitsLay(meld, card)) {
          toast(fitsLayError(meld, card));
          return;
        }
        // A claimed pile card added elsewhere only comes over on a play that
        // takes the top card: adding it to some other lay sends it back.
        if (isPileCard(card) && layProblem({ meldId: meld.id, rank: meld.rank, cardIds: [BLANK] }, [])) {
          toast(`Play the ${describe(card)} to take the pile, or discard to put it back.`);
          return;
        }
        sendMeld({ type: "meld", meldId: meld.id, rank: meld.rank, cardIds: [card.id] });
        state.selected.delete(card.id);
      },
    },
    {
      // A wild on the table: swap it for the natural being dragged.
      selectors: ["#melds .meld-card.takeable"],
      accepts: () => true,
      onDrop: (card, el) => {
        const meld = game()?.melds.flat().find((m) => m.cards.some((c) => c.id === el.dataset.id));
        const wild = meld?.cards.find((c) => c.id === el.dataset.id);
        if (!meld || !wild) return;
        askTakeWild(meld, wild, card);
      },
    },
    {
      // The discard pile: drop a card to discard it.
      selectors: ["#discard"],
      accepts: (card) => {
        const g = game();
        const my = me();
        return !!g && !!my && g.currentSeat === my.seat && g.stage === "mustMeldOrDiscard" &&
          card.rank !== "3";
      },
      onDrop: (card) => {
        send({ type: "discard", cardId: card.id });
        state.selected.delete(card.id);
      },
    },
  ],
});

$("#pile-take").addEventListener("click", playPileTop);
$("#pile-close").addEventListener("click", () => {
  $("#discard-sheet").hidden = true;
});
$("#confirm-cancel").addEventListener("click", closeConfirm);
$("#confirm-ok").addEventListener("click", () => {
  const run = confirmAction;
  closeConfirm();
  run?.();
});

function renderHand(g, mySeat) {
  const el = $("#hand");
  el.replaceChildren();
  const myTurn = g.currentSeat === mySeat && g.stage === "mustMeldOrDiscard";
  // A red 3 can be shown for 100 once the team is on the board; the engine
  // then draws the replacement. It is never laid, so it is a tap of its own.
  const myTeam = g.seatTeams?.[mySeat] ?? 0;
  const canShowRed = g.currentSeat === mySeat && g.phase === "playing" && g.onBoard?.[myTeam] === true;
  // The claimed pile's top card sits at the end of the strip, marked as the
  // pile's: it is played like a held card, and the play draws the rest over.
  const shown = orderedHand(state.hand);
  const pile = claimedTop();
  if (pile) {
    const node = cardEl({ ...pile, id: BLANK }, {
      selected: state.selected.has(BLANK),
      onClick: () => {
        if (!myTurn) return;
        if (state.selected.has(BLANK)) {
          state.selected.delete(BLANK);
          delete state.runWilds[BLANK];
          if (state.mode === "new-meld" && state.selected.size === 0) state.mode = "idle";
        } else {
          selectPileCard();
        }
        render();
      },
    });
    node.classList.add("hand-card", "from-pile");
    node.dataset.id = BLANK;
    const rest = Math.max(0, g.discardCount - 1);
    node.title =
      `From the pile: play it (with Play cards, or drop it on a play) to take the other ${rest} card${rest === 1 ? "" : "s"}`;
    node.setAttribute("aria-label", `From the pile: ${describe(pile)}, play it to take ${rest} more`);
    el.append(node);
  }
  for (const card of shown) {
    const selected = state.selected.has(card.id);
    const red = card.rank === "3" && (card.suit === "H" || card.suit === "D");
    const node = cardEl(card, {
      selected,
      onClick: () => {
        if (red && canShowRed && !selected) {
          send({ type: "play-red-three", cardId: card.id });
          return;
        }
        if (!myTurn) return;
        if (state.selected.has(card.id)) {
          state.selected.delete(card.id);
          delete state.runWilds[card.id];
        } else {
          state.selected.add(card.id);
        }
        render();
      },
    });
    if (red) {
      node.classList.toggle("red-three-showable", canShowRed);
      if (canShowRed) {
        node.title = "Tap to play this red 3 for 100 and draw a replacement";
        node.setAttribute("aria-label", `Play ${describe(card)} for 100`);
      } else {
        node.title = `${describe(card)} — threes never join a set or a run. This one is played on its own, once your team is on the board.`;
      }
    }
    node.classList.add("hand-card");
    el.append(node);
  }
  $("#hand-count").textContent = `${state.hand.length} in hand`;
  const sort = button("Sort", false);
  sort.id = "sort-hand";
  sort.className = "ghost small";
  sort.title = "Back to the default order";
  sort.addEventListener("click", () => {
    state.order = [];
    saveOrder();
    render();
  });
  $("#hand-head-actions").replaceChildren(sort);
  $("#hand-count").parentElement.title = "";
}

function renderRoundOver(g) {
  const sheet = $("#round-over");
  const show = g.phase === "roundOver" || g.phase === "gameOver";
  sheet.hidden = !show;
  if (!show) return;
  const mySeat = me()?.seat ?? null;
  $("#round-title").textContent =
    g.phase === "gameOver" ? "Game over" : `Round ${g.round} complete`;
  const table = $("#score-table");
  table.replaceChildren();
  const teamNames = (teamIndex) =>
    room()
      .seats.map((s, i) => (s && g.seatTeams[i] === teamIndex ? s.name : null))
      .filter(Boolean)
      .join(" & ");
  const winner = g.teamScores.indexOf(Math.max(...g.teamScores));
  g.teamScores.forEach((score, teamIndex) => {
    const row = document.createElement("tr");
    if (teamIndex === winner) row.className = "win";
    const reds = (g.redThrees ?? []).filter((r) => (g.seatTeams[r.seat] ?? -1) === teamIndex).length;
    const redNote = reds
      ? ` <small>(${reds} red 3${reds === 1 ? "" : "s"}${g.rules?.redThreeDoubled && reds >= 4 ? ", doubled" : ""})</small>`
      : "";
    row.innerHTML = `<td>${teamNames(teamIndex)}${redNote}</td><td>${score}</td>`;
    table.append(row);
  });
  const isHost = mySeat === room()?.hostSeat;
  $("#next-round").hidden = g.phase !== "roundOver" || !isHost;
  $("#waiting-host").hidden = g.phase !== "roundOver" || isHost;
}

$("#stock").addEventListener("click", () => send({ type: "draw-stock" }));
$("#discard").addEventListener("click", () => {
  // Always show what is on the pile: it is the one place every card thrown can
  // be read. When a takeover is open, the sheet leads with the play that takes
  // it, rather than spending the draw on a claim nobody asked for.
  openPile();
});
$("#next-round").addEventListener("click", () => net.send({ t: "next-round" }));
// Two sheets: a short "how a turn works" and the full rules with scoring.
// Both open from the table bar and link to each other.
const showSheet = (id, open) => {
  const el = $(id);
  if (el) el.hidden = !open;
};
$("#rules-open").addEventListener("click", () => showSheet("#rules", true));
$("#log-open").addEventListener("click", () => {
  renderLog();
  showSheet("#game-log", true);
});
$("#log-close").addEventListener("click", () => showSheet("#game-log", false));
$("#rules-close").addEventListener("click", () => showSheet("#rules", false));
$("#rules-more").addEventListener("click", () => {
  showSheet("#rules", false);
  showSheet("#help", true);
});
$("#help-open").addEventListener("click", () => showSheet("#help", true));
$("#help-close").addEventListener("click", () => showSheet("#help", false));
$("#help-short").addEventListener("click", () => {
  showSheet("#help", false);
  showSheet("#rules", true);
});
for (const id of ["#rules", "#help", "#game-log"]) {
  $(id).addEventListener("click", (e) => {
    if (e.target.id === id) showSheet(id, false);
  });
}
// Show the quick rules once per player, the first time they see a table; the
// full sheet is one tap away (or the ? button) from then on.
let seenRules = !!localStorage.getItem("canasta.seenRules");
showSheet("#rules", !seenRules);
// Someone may jump a player straight to the table without resuming in the lobby.
if (!localStorage.getItem("canasta.token")) {
  location.replace("/");
}
$("#round-over").addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("#round-over").style.display = "none";
});

/** The log sheet: events grouped under the round they happened in. */
function renderLog() {
  const list = $("#log-list");
  if (!list) return;
  const entries = game()?.log ?? [];
  list.replaceChildren();
  if (entries.length === 0) {
    const none = document.createElement("li");
    none.className = "hint";
    none.textContent = "Nothing has happened yet.";
    list.append(none);
    return;
  }
  let shown = null;
  for (const entry of entries) {
    if (entry.round !== shown) {
      shown = entry.round;
      const head = document.createElement("li");
      head.className = "log-round";
      head.textContent = `Round ${entry.round}`;
      list.append(head);
    }
    const line = document.createElement("li");
    line.textContent = entry.text;
    list.append(line);
  }
  // Newest event first on screen when the sheet opens.
  requestAnimationFrame(() => {
    list.scrollTop = list.scrollHeight;
  });
}

// ---------------------------------------------------------------------------
// Lay helpers
// ---------------------------------------------------------------------------

function selectedCards() {
  const top = claimedTop();
  return [...state.hand, ...(top && state.selected.has(BLANK) ? [{ ...top, id: BLANK }] : [])].filter((c) =>
    state.selected.has(c.id),
  );
}

function selectedNaturals() {
  return selectedCards().filter((c) => c.rank !== "2" && c.rank !== "JOKER");
}

function guessedRank() {
  const naturals = selectedNaturals();
  if (naturals.length === 0) return null;
  return naturals[0].rank;
}

function selectedValue(cards = selectedCards()) {
  return cards.reduce((sum, c) => sum + cardValue(c), 0);
}

/** The game the player can see, rebuilt into a state the engine can dry-run. */
function playableState() {
  const g = game();
  const my = me();
  return g && my ? gameFromView(g, my.hand, my.seat) : null;
}


function beginMeld() {
  state.mode = "new-meld";
  state.targetMeldId = null;
  state.newShape = "set";
  // A new play starts before the team opens: anything drafted earlier was
  // drafted for the opening and has to join it, or a lone play would be
  // judged on its own. Drafted plays ask for the button again, like the table.
  state.selected.clear();
  state.runWilds = {};
  render();
}

/** Rank order used to lay selected cards as a run (ace low, no wrap to the ace). */
const runIndex = (rank) => RUN_RANK_ORDER.indexOf(rank);

/**
 * The suit a run would be laid in, or null when the selection is not one
 * suit. Wilds are left out: they fill whatever gap the naturals leave.
 */
function runShapeSuit() {
  const naturals = selectedNaturals();
  if (naturals.length === 0) return null;
  const suit = naturals[0].suit;
  if (naturals.some((c) => c.suit !== suit)) return null;
  if (naturals.some((c) => c.rank === "3")) return null;
  return suit;
}

/**
 * Cards in run order, wilds where they fill the gaps. A wild the player has
 * placed goes on the rank it was told to; the rest fill interior holes first,
 * then hang on the low end, then the high end. `wildSlots` may be partial: the
 * editor fills it in as the player chooses.
 */
function selectedRun() {
  const naturals = selectedNaturals().sort((a, b) => runIndex(a.rank) - runIndex(b.rank) || a.id.localeCompare(b.id));
  // Wilds are tried in the order the free places are taken: the hole first,
  // then the low end, then the high end. That keeps each wild's default place
  // the one it would give up, never one it has to be moved off.
  const wilds = selectedCards().filter((c) => c.rank === "2" || c.rank === "JOKER").sort((a, b) => (a.rank === "JOKER" ? -1 : 1) - (b.rank === "JOKER" ? -1 : 1));
  const out = [];
  const placed = [];
  const free = [];
  for (const w of wilds) {
    const rank = state.runWilds[w.id];
    if (rank) placed.push(w);
    else free.push(w);
  }
  const used = new Set(naturals.map((c) => c.rank));
  out.push(...naturals);
  // Stated wilds first: each must sit on a rank no natural holds.
  for (const w of placed) {
    const rank = state.runWilds[w.id];
    if (used.has(rank)) continue;
    used.add(rank);
    out.push(w);
  }
  // Then the gaps: one rank between two cards of the run.
  const sorted = [...naturals, ...placed.filter((w) => used.has(state.runWilds[w.id]))];
  sorted.sort((a, b) => runIndex(a.rank) - runIndex(b.rank));
  for (let i = 0; i < sorted.length; i++) {
    const next = sorted[i + 1];
    if (!next) continue;
    const gap = runIndex(next.rank) - runIndex(sorted[i].rank);
    if (gap > 2) continue;
    if (gap === 2) {
      const hole = RUN_RANK_ORDER[runIndex(sorted[i].rank) + 1];
      if (used.has(hole)) continue;
      const wild = free.shift();
      if (!wild) continue;
      used.add(hole);
      out.push(wild);
    }
  }
  // An ace only plays on the king: a free wild goes under it, and nowhere
  // else if that is the whole hole between the selection and the ace.
  const kIndex = RUN_RANK_ORDER.indexOf("K");
  const aceTop = used.has("A") && !used.has("K") && out.find((c) => c.rank === "A") && free.length > 0;
  if (aceTop) {
    used.add("K");
    out.push(free.shift());
  }
  // Then the ends: below the low card, then above the high one. A wild never
  // goes below the 3 or above the king — those places are the 2 and the ace.
  const ranks = [...used].map((r) => runIndex(r)).filter((i) => i >= 0);
  let low = ranks.length ? Math.min(...ranks) : 0;
  let high = ranks.length ? Math.max(...ranks) : 0;
  while (free.length && low > 0) {
    low--;
    used.add(RUN_RANK_ORDER[low]);
    out.push(free.shift());
  }
  while (free.length && high < kIndex) {
    high++;
    used.add(RUN_RANK_ORDER[high]);
    out.push(free.shift());
  }
  if (aceTop) high = Math.max(high, kIndex);
  out.sort((a, b) => runIndex(a.rank) - runIndex(b.rank));
  return { cards: out, wildsLeft: free, placed };
}

/**
 * Every wild in the selection, with the rank it stands for. A wild the player
 * chose keeps that rank; an unplaced one takes the next free place, so the
 * editor reads Joker as Q straight away and the player only has to change it
 * when they want it somewhere else.
 */
function runWildPlan() {
  const naturals = selectedNaturals();
  const wilds = selectedCards().filter((c) => c.rank === "2" || c.rank === "JOKER");
  const used = new Set(naturals.map((c) => c.rank));
  const plan = [];
  for (const w of wilds) {
    const want = state.runWilds[w.id];
    if (want && !used.has(want)) {
      used.add(want);
      plan.push({ wild: w, rank: want, chosen: true });
    }
  }
  for (const w of wilds) {
    if (plan.some((p) => p.wild.id === w.id)) continue;
    plan.push({ wild: w, rank: null, chosen: false });
  }
  return { plan, used };
}

/** The ranks a wild could stand in for: every rank no natural already holds. */
function openRunRanks() {
  const { used } = runWildPlan();
  const ranks = [];
  for (let i = 0; i < RUN_RANK_ORDER.length; i++) {
    if (!used.has(RUN_RANK_ORDER[i])) ranks.push(RUN_RANK_ORDER[i]);
  }
  return ranks;
}

/** The lay the editor currently describes, or a message saying why it can't. */
function layFromSelection() {
  if (state.newShape === "run") {
    const suit = runShapeSuit();
    if (!suit) return { error: "A run is one suit — select cards of a single suit." };
    const { cards, wildsLeft } = selectedRun();
    if (wildsLeft.length) return { error: "Those wilds do not fit in the run." };
    const low = cards.find((c) => c.rank !== "2" && c.rank !== "JOKER");
    if (!low) return { error: "Select at least one natural card for a run." };
    const wildSlots = wildSlotsFor(cards);
    return {
      lay: {
        rank: low.rank,
        cardIds: cards.map((c) => c.id),
        shape: "run",
        startSuit: suit,
        ...(Object.keys(wildSlots).length ? { wildSlots } : {}),
      },
    };
  }
  const rank = guessedRank();
  if (!rank) return { error: "Select at least one card." };
  if (rank === "3") {
    return {
      error: "Threes never join a set or a run. Tap a red 3 on its own to play it — once your team is on the board — and a black 3 can only be discarded.",
    };
  }
  return { lay: { rank, cardIds: [...state.selected] } };
}

/**
 * The rank each wild of a run stands for, keyed by card id. Wilds the player
 * placed keep their choice; the rest take the hole the run leaves them.
 */
function wildSlotsFor(cards) {
  const out = {};
  const naturals = new Set(cards.filter((c) => c.rank !== "2" && c.rank !== "JOKER").map((c) => c.rank));
  for (const c of cards) {
    if (c.rank !== "2" && c.rank !== "JOKER") continue;
    const chosen = state.runWilds[c.id];
    if (chosen && !naturals.has(chosen)) out[c.id] = chosen;
  }
  // A wild without a choice fills a hole between two cards of the run. An ace
  // is only reachable through the king, so a wild under an ace is the king.
  const kIndex = RUN_RANK_ORDER.indexOf("K");
  for (const c of cards) {
    if (c.rank !== "2" && c.rank !== "JOKER") continue;
    if (out[c.id]) continue;
    const at = cards.indexOf(c);
    const before = cards.slice(0, at).reverse().find((k) => k.rank !== "2" && k.rank !== "JOKER");
    const after = cards.slice(at + 1).find((k) => k.rank !== "2" && k.rank !== "JOKER");
    if (after && after.rank === "A" && !naturals.has("K")) {
      out[c.id] = "K";
      continue;
    }
    if (!before || !after) continue;
    const from = runIndex(before.rank);
    const to = runIndex(after.rank);
    if (to - from === 2 && to <= kIndex) out[c.id] = RUN_RANK_ORDER[from + 1];
  }
  return out;
}

/**
 * Where the drafted lays leave the team's table. Used only to show a running
 * total; the server re-checks every value before it accepts anything.
 */
function draftValue() {
  const g = game();
  const my = me();
  if (!g || !my) return 0;
  // What the team already has laid, plus every card in the draft.
  const teamIndex = g.seatTeams[my.seat];
  let value = g.meldValues[teamIndex] ?? 0;
  for (const lay of state.draft) {
    for (const id of lay.cardIds) value += cardValue(me().hand.find((c) => c.id === id));
  }
  return value;
}

function draftNeeds() {
  const g = game();
  const my = me();
  if (!g || !my) return 0;
  const teamIndex = g.seatTeams[my.seat];
  return boardThreshold(g.rules, g.teamScores[teamIndex] ?? 0);
}

/** The score band that asks for this opening number, e.g. "once you have 1000". */
function draftBand() {
  const g = game();
  const my = me();
  if (!g || !my) return "";
  const score = g.teamScores[g.seatTeams[my.seat]] ?? 0;
  if (score >= 1500) return "from 1500 points";
  if (score >= 1000) return "from 1000 points";
  return "under 1000 points";
}

/** The drafted lays: a tile each you can drop, plus the opening total so far. */
function draftPanel() {
  const box = document.createElement("div");
  box.className = "draft";
  const head = document.createElement("div");
  head.className = "draft-head";
  const need = draftNeeds();
  const total = draftValue();
  const teamIndex = game().seatTeams[me().seat];
  const onBoard = game().onBoard[teamIndex];
  // The lay being chosen now counts too, so the total moves as cards are
  // tapped. Cards already in the draft are in `draftValue` and not counted twice.
  const drafted = new Set(state.draft.flatMap((lay) => lay.cardIds));
  const now = draftValue() + selectedValue(selectedCards().filter((c) => !drafted.has(c.id)));
  head.textContent = onBoard
    ? `Draft: ${state.draft.length} play${state.draft.length === 1 ? "" : "s"}, ${total} points`
    : `Opening total ${now} / ${need} (${draftBand()})${now >= need ? " ✓ on the board" : " — keep going"}`;
  if (!onBoard && total >= need) head.classList.add("ok");
  box.append(head);
  const row = document.createElement("div");
  row.className = "draft-row";
  for (const [i, lay] of state.draft.entries()) {
    // The play and its remove button sit in one wrapper, so the ✕ is a target
    // of its own and nobody takes a play off the draft by tapping its name.
    const tile = document.createElement("div");
    tile.className = "draft-tile";
    const cards = lay.cardIds.map((id) => me().hand.find((c) => c.id === id)).filter(Boolean);
    const what = lay.shape === "run" ? `Run ${runLabel(cards)}` : `${rankPlural(lay.rank)} ×${cards.length}`;
    const label = document.createElement("span");
    label.className = "draft-name";
    label.textContent = what;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "draft-remove";
    remove.textContent = "×";
    remove.title = `Remove this play (${what})`;
    remove.setAttribute("aria-label", `Remove this play: ${what}`);
    remove.addEventListener("click", () => {
      state.draft.splice(i, 1);
      render();
    });
    tile.append(label, remove);
    row.append(tile);
  }
  box.append(row);
  return box;
}

/**
 * A row of rank pickers, one per wild in the run being built. Each chip shows
 * the rank that wild takes, so Q-J-Joker reads "Joker as K" and one tap moves
 * it to the other end.
 */
function wildPicker() {
  const box = document.createElement("div");
  box.className = "wild-picker";
  const { plan } = runWildPlan();
  const ranks = openRunRanks();
  const { cards } = selectedRun();
  for (const entry of plan) {
    const row = document.createElement("div");
    row.className = "wild-row";
    const name = document.createElement("span");
    name.className = "wild-name";
    // Which place this wild actually ends up in, after gaps take priority.
    const at = cards.findIndex((c) => c.id === entry.wild.id);
    const asRank = at >= 0 ? runRankAfter(cards, at) : entry.rank;
    name.textContent = `${rankText(entry.wild.rank === "2" ? "2" : "JOKER")} as ${asRank ? rankText(asRank) : "?"}`;
    row.append(name);
    const chips = document.createElement("div");
    chips.className = "wild-chips";
    for (const rank of ranks) {
      const chip = button(rankText(rank));
      const on = entry.chosen ? state.runWilds[entry.wild.id] === rank : false;
      chip.className = on ? "chip on" : "chip";
      chip.setAttribute("aria-pressed", String(on));
      chip.addEventListener("click", () => {
        state.runWilds[entry.wild.id] = rank;
        render();
      });
      chips.append(chip);
    }
    row.append(chips);
    box.append(row);
  }
  return box;
}

/** The rank a wild fills once the run is built, with the editor's choices. */
function runRankAfter(cards, at) {
  const card = cards[at];
  if (card.rank !== "2" && card.rank !== "JOKER") return card.rank;
  return runRankInBuilt(sortRun(cards, wildSlotsFor(cards)), card.id);
}

/** The place a wild holds in a sorted run, read from its rank slot. */
function runRankInBuilt(built, id) {
  // sortRun puts each wild where it fills: the index tells us the rank if we
  // know the run's low end.
  const idx = built.findIndex((c) => c.id === id);
  if (idx < 0) return null;
  const low = built.find((c) => c.rank !== "2" && c.rank !== "JOKER");
  if (!low) return null;
  const start = runIndex(low.rank) - built.indexOf(low);
  return RUN_RANK_ORDER[start + idx] ?? null;
}

function sendLays(lays) {
  const [first, ...rest] = lays;
  sendMeld({
    type: "meld",
    meldId: null,
    rank: first.rank,
    cardIds: first.cardIds,
    ...(first.shape ? { shape: first.shape } : {}),
    ...(first.startSuit ? { startSuit: first.startSuit } : {}),
    ...(first.wildSlots ? { wildSlots: first.wildSlots } : {}),
    ...(rest.length ? { lays: rest.map((l) => ({ meldId: null, rank: l.rank, cardIds: l.cardIds, ...(l.shape ? { shape: l.shape } : {}), ...(l.startSuit ? { startSuit: l.startSuit } : {}), ...(l.wildSlots ? { wildSlots: l.wildSlots } : {}) })) } : {}),
  });
}

function clearDraft() {
  state.draft = [];
  state.selected.clear();
  state.runWilds = {};
  state.mode = "idle";
  state.newShape = "set";
}

/**
 * Run one lay through the engine, from the table as this player sees it, after
 * the lays already drafted. This is what catches a play the server would
 * refuse (a pile top that does not pay for the pile, mostly) before it is sent.
 *
 * The draft is judged the way it is sent: as one action, with `lay` last. The
 * engine judges the opening on the whole list of plays at once, so a draft of
 * two small sets is accepted while their points are still short, and refused
 * when the action would leave the team short of its minimum; `error` is a
 * string when the draft is refused.
 */
function layProblem(lay, before = null) {
  const start = playableState();
  if (!start) return null;
  const seat = me().seat;
  const lays = [...(before ?? []), lay];
  const [first, ...rest] = lays;
  const action = { ...meldAction(first), lays: rest.map(meldAction) };
  const res = applyAction(start, seat, action);
  return res.ok ? null : res.error;
}

/** A lay in the form the engine takes it, with the pile card's real id. */
function meldAction(lay) {
  const top = claimedTop();
  const ids = lay.cardIds.map((id) => (id === BLANK && top ? top.id : id));
  return {
    type: "meld",
    meldId: lay.meldId ?? null,
    rank: lay.rank,
    cardIds: ids,
    ...(lay.shape ? { shape: lay.shape } : {}),
    ...(lay.startSuit ? { startSuit: lay.startSuit } : {}),
    ...(lay.wildSlots ? { wildSlots: lay.wildSlots } : {}),
  };
}

/** Confirm the current editor lay into the draft, then lay everything. */
function confirmMeld() {
  const { lay, error } = layFromSelection();
  if (!lay) {
    toast(error);
    return;
  }
  // This play is the last of the action: the opening total is judged now,
  // against everything drafted before it.
  const problem = layProblem(lay, state.draft);
  if (problem) {
    toast(problem);
    return;
  }
  sendLays([...state.draft, lay]);
  clearDraft();
}

/** Keep this lay in the draft and start another one. */
function addAnotherLay() {
  const { lay, error } = layFromSelection();
  if (!lay) {
    toast(error);
    return;
  }
  // Another play will follow this one, so the opening total waits for it.
  const problem = layProblem(lay, state.draft);
  if (problem) {
    toast(problem);
    return;
  }
  state.draft.push(lay);
  state.selected.clear();
  state.newShape = "set";
  state.mode = "new-meld";
  render();
}

function confirmAdd() {
  const meld = findMeld(state.targetMeldId);
  if (!meld) {
    toast("Tap a play on the table first.");
    return;
  }
  const cards = selectedCards().sort((a, b) => runIndex(a.rank) - runIndex(b.rank));
  // Say plainly when a card cannot go on this lay, before the server does.
  const wrong = cards.find((c) => !fitsLay(meld, c));
  if (wrong) {
    // Drop the card that cannot go there and keep the lay picked.
    state.selected.delete(wrong.id);
    toast(fitsLayError(meld, wrong));
    render();
    return;
  }
  // Both ends may go in one message; the server checks each card against the
  // run's final span, so the order here only has to be stable.
  sendMeld({ type: "meld", meldId: meld.id, rank: meld.rank, cardIds: cards.map((c) => c.id) });
  state.selected.clear();
  state.mode = "idle";
  state.targetMeldId = null;
}

/** A rough client-side check: naturals must match the lay and its squares. */
function fitsLay(meld, card) {
  if (meld.locked) return false;
  if (card.rank === "3") return false;
  if (meld.shape === "run") {
    if (card.rank === "2" || card.rank === "JOKER") return true;
    return takesRunCard(meld, card);
  }
  return card.rank === "2" || card.rank === "JOKER" || card.rank === meld.rank;
}

const SUIT_WORD = { S: "spades", H: "hearts", D: "diamonds", C: "clubs" };

function fitsLayError(meld, card) {
  const what = meld.shape === "run" ? `the run ${meld.runLabel ?? ""}` : rankPlural(meld.rank);
  if (meld.locked) return "That canasta is closed.";
  if (card.rank === "3") {
    return `Threes never join a set or a run: a red 3 is played on its own, and a black 3 is only discarded.`;
  }
  if (meld.shape === "run") {
    const suit = meld.startSuit ?? meld.cards.find((c) => c.rank !== "2" && c.rank !== "JOKER")?.suit;
    if (card.suit !== suit) {
      return `A run is all one suit: ${describe(card)} cannot join ${what}, which is all ${SUIT_WORD[suit] ?? ""}.`;
    }
    return `${describe(card)} does not sit at either end of ${what} or fill a gap in it. A run grows one card at a time, in its own suit.`;
  }
  return `That play is ${what}; only ${rankPlural(meld.rank)} (or a wild) can go on it.`;
}

function findMeld(id) {
  const g = game();
  if (!g) return null;
  for (const team of g.melds) {
    const found = team.find((m) => m.id === id);
    if (found) return found;
  }
  return null;
}

boot();