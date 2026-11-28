import { toast, clearToken } from "./net.js";
import { onState, socket } from "./session.js";
import { cardEl, cardBack, rankText, describe, sortHand, seatName, runLabel, RUN_RANK_ORDER } from "./cards.js";
import { enablePush, registerServiceWorker } from "./push.js";
import { applyAction, bestMove, gameFromView, hasLegalMeld } from "../shared/rules/engine.js";
import { installDrag, installDragStyles } from "./drag.js";
import { loadPrefs } from "./rules.js";

const params = new URLSearchParams(location.search);
const roomCode = (params.get("room") || "").toUpperCase();

const $ = (sel) => document.querySelector(sel);
const net = socket();

const state = {
  app: null,
  game: null,
  hand: [],
  selected: new Set(),
  mode: "idle", // idle | new-meld | add-to
  targetMeldId: null,
  /** "set" or "run" while the new-lay editor is open. */
  newShape: "set",
  /** Card ids in the player's own preferred order; unknown cards sort in. */
  order: [],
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

// ---------------------------------------------------------------------------
// Networking
// ---------------------------------------------------------------------------

function boot() {
  void registerServiceWorker();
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
    toast("Your turn — tap the stock or the pile, lay if you can, then discard.");
  }
});

function send(action) {
  net.send({ t: "action", action });
}

// Debug hook for browser tests: lets a test inspect the live engine copy.
globalThis.__canasta = { game: () => game(), me };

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
  // Always tappable: it takes the pile when the rules allow, and otherwise
  // opens the pile so every player can see what was thrown.
  discardBtn.disabled = !playing;
  discardBtn.classList.toggle("highlight", myTurn && g.stage === "mustDraw" && g.discardPickupAllowed);
  $("#discard-count").textContent = g.discardCount
    ? `${g.discardCount} on the pile — tap to see`
    : "Pile empty";
  discardBtn.setAttribute(
    "aria-label",
    myTurn && g.stage === "mustDraw" && g.discardPickupAllowed
      ? "Take the discard pile"
      : "See the cards on the discard pile",
  );

  // Melds.
  renderMelds(g, mySeat);

  // Hand.
  renderHand(g, mySeat);

  // Controls.
  const controls = $("#controls");
  controls.innerHTML = "";
  if (mustDraw) {
    const help = document.createElement("p");
    help.className = "hint";
    help.textContent = g.discardPickupAllowed
      ? "Tap the discard pile to take it, or the stock to draw."
      : "Tap the stock to draw.";
    controls.append(help);
  } else if (myTurn && g.stage === "mustMeldOrDiscard") {
    // A hint, not a rule: only appear for players who asked for it.
    const best = button("Best move");
    best.addEventListener("click", () => {
      const seat = me().seat;
      const start = playableState();
      const move = start ? bestMove(start, seat) : null;
      if (!move) {
        toast("No legal move found.");
        return;
      }
      // A discard move has no meld plan; meld moves carry every meld they lay.
      const plan = move.kind === "meld"
        ? (move.plan?.length ? move.plan : [{ rank: move.rank, meldId: move.meldId, cardIds: move.cardIds }])
        : [];
      // Dry-run the whole turn so the review shows the real final discard.
      let g = start;
      let failed = null;
      for (const step of plan) {
        const res = applyAction(g, seat, stepAction(step));
        if (!res.ok) {
          failed = res.error;
          break;
        }
        g = res.state;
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
          toast("Lay ready — finish the turn with a discard.");
          return;
        }
        discard = pick.cardId;
      }
      openBestMove(start, seat, plan, discard);
    });
    const newMeld = button("Lay cards", true);
    newMeld.addEventListener("click", () => beginMeld(null));
    const add = button(runToExtend() ? "Add to run" : "Add to a lay");
    add.disabled = selectedNaturals().length === 0;
    add.addEventListener("click", () => beginAddTo());
    const discard = button("Discard");
    discard.id = "discard-sel";
    discard.disabled = state.selected.size !== 1 || !canDiscard();
    discard.addEventListener("click", () => {
      const [id] = [...state.selected];
      send({ type: "discard", cardId: id });
      state.selected.clear();
    });
    controls.append(newMeld, add, discard);
    if (loadPrefs().bestMove) controls.prepend(best);
    if (state.mode === "new-meld") {
      const head = document.createElement("div");
      head.className = "meld-editor";
      const label = document.createElement("span");
      const shape = state.newShape;
      if (shape === "run") {
        const suit = runShapeSuit();
        label.textContent = suit
          ? `Laying a run ${runLabel(selectedNaturals())} — ${selectedValue()} points`
          : `Laying a run — ${selectedValue()} points`;
      } else {
        const rank = guessedRank();
        label.textContent = `Laying ${rank ? `${rankText(rank)}s` : "…"} — ${selectedValue()} points`;
      }
      head.append(label);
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
      const go = button("Lay cards", true);
      go.disabled = shape === "run" ? !runShapeSuit() : !guessedRank();
      go.addEventListener("click", confirmMeld);
      const cancel = button("Cancel");
      cancel.addEventListener("click", () => {
        state.mode = "idle";
        state.selected.clear();
        render();
      });
      head.append(go, cancel);
      controls.append(head);
    } else if (state.mode === "add-to") {
      const head = document.createElement("div");
      head.className = "meld-editor";
      const meld = findMeld(state.targetMeldId);
      const what = !meld ? "a lay" : meld.shape === "run" ? `the run ${meld.runLabel ?? ""}` : `${rankText(meld.rank)}s`;
      head.innerHTML = `<span>Adding to ${what}</span>`;
      const go = button("Add cards", true);
      go.disabled = state.selected.size === 0;
      go.addEventListener("click", confirmAdd);
      const cancel = button("Cancel");
      cancel.addEventListener("click", () => {
        state.mode = "idle";
        state.selected.clear();
        render();
      });
      head.append(go, cancel);
      controls.append(head);
    } else {
      const hint = document.createElement("p");
      hint.className = "hint";
      hint.textContent = canDiscard() && g.mustMeldAfterDraw
        ? "Nothing to lay in this hand — discard one card."
        : !canDiscard() && g.mustMeldAfterDraw
          ? "You drew from the stock: lay cards (or add to a lay) before discarding."
          : "Lay cards if you like, then discard one card.";
      controls.append(hint);
    }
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
  text("#rule-open-short", r.boardThresholds.join("/"));
  text("#rule-naturals-short", r.minNaturals);
  text("#rule-canasta-short", r.canastaSize);
  text("#rule-clean-short", r.cleanCanasta);
  text("#rule-closing-short", r.closingCanasta);
  text("#rule-out-short", r.goingOutBonus);
  text("#rule-target-short", r.targetScore);
  text("#rule-red3-short", r.redThreeBonus);
  text("#rule-naturals", r.minNaturals);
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
    const row = document.createElement("div");
    row.className = "meld-row";
    if (melds.length === 0) {
      const none = document.createElement("span");
      none.className = "no-melds";
      none.textContent = "Nothing laid yet";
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
      top.textContent = isRun
        ? `${meld.runLabel ?? runLabel(meld.cards)}${meld.locked ? " · canasta 🔒" : ""}`
        : `${rankText(meld.rank)}s${meld.locked ? " · canasta 🔒" : ""}`;
      const cards = document.createElement("div");
      cards.className = "meld-cards";
      const hand = state.hand;
      for (const card of meld.cards) {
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
      if (mine && myTurnNow) {
        box.classList.add("addable");
        box.addEventListener("click", () => {
          state.targetMeldId = meld.id;
          state.mode = "add-to";
          state.selected.clear();
          render();
          toast(
            isRun
              ? `Tap cards that sit at either end of ${meld.runLabel ?? "this run"}, then "Add cards".`
              : `Tap the ${rankText(meld.rank)}s in your hand, then "Add cards".`,
          );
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
  if (melds.length === 0) return "nothing laid";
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
 * card of the rank the wild fills for a run.
 */
function swapFor(meld, wild) {
  const hand = me()?.hand ?? [];
  if (meld.shape !== "run") return hand.find((h) => h.rank === meld.rank && h.rank !== "2" && h.rank !== "JOKER") ?? null;
  const ordered = meld.cards;
  const at = ordered.findIndex((c) => c.id === wild.id);
  const before = [...ordered.slice(0, at)].reverse().find((c) => c.rank !== "2" && c.rank !== "JOKER");
  const after = ordered.slice(at + 1).find((c) => c.rank !== "2" && c.rank !== "JOKER");
  if (!before || !after) return null;
  const rank = RUN_RANK_ORDER[runIndex(before.rank) + 1];
  if (rank !== RUN_RANK_ORDER[runIndex(after.rank) - 1]) return null;
  return hand.find((h) => h.rank === rank && h.suit === (meld.startSuit ?? after.suit)) ?? null;
}

/** The run on the table the current selection would extend, if any. */
function runToExtend() {
  const g = game();
  const my = me();
  if (!g || !my) return null;
  return (g.melds[g.seatTeams[my.seat]] ?? []).find((m) => m.shape === "run" && canExtendRun(m)) ?? null;
}

/** A meld card: the full face at ~30 px so rank and suit stay readable. */
function miniCard(card) {
  const el = cardEl(card, { mini: true, asDiv: true });
  el.classList.add("meld-card");
  el.title = describe(card);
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
  const where = meld.shape === "run" ? `the ${meld.runLabel ?? "run"}` : `the ${rankText(meld.rank)}s`;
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
  const name = seatName(room(), seat);
  return name === "Empty" ? "Nobody" : name;
}

/** The Best-move review: show every card the turn would lay, then ask. */
function openBestMove(start, seat, plan, discardId) {
  const cards = [];
  const lines = [];
  const rule = game()?.rules;
  const size = rule?.canastaSize ?? 7;
  for (const step of plan) {
    const meldCards = step.cardIds.map((id) => me().hand.find((c) => c.id === id)).filter(Boolean);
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
        ? `Add to ${step.rank}s: `
        : `New ${step.rank}s: `;
    lines.push(`${prefix}${meldCards.map((c) => describe(c)).join(", ")} (${value} pts${canasta}${shape})`);
  }
  let discardCard = null;
  if (discardId) {
    discardCard = me().hand.find((c) => c.id === discardId) ?? null;
    if (discardCard) {
      cards.push(discardCard);
      lines.push(`Discard: ${describe(discardCard)}`);
    }
  }
  const onBoard = game().onBoard[me().teamIndex];
  const opens = !onBoard && plan.length > 0;
  const text = `${lines.join("\n")}${opens ? "\nThis opens your team on the board." : ""}`;
  askConfirm({
    title: plan.length ? "Play this turn?" : "Discard this card?",
    text,
    cards,
    ok: "Play it",
    open: () => {
      for (const step of plan) send(stepAction(step));
      if (discardId) send({ type: "discard", cardId: discardId });
      state.selected.clear();
    },
  });
}

/** Translate one best-move plan step into the action a player would send. */
function stepAction(step) {
  return step.shape === "run"
    ? { type: "meld", meldId: null, rank: step.rank, cardIds: step.cardIds, shape: "run", startSuit: step.startSuit }
    : { type: "meld", meldId: step.meldId, rank: step.rank, cardIds: step.cardIds };
}

/** Card points, mirroring src/shared/cards.ts (the hand is the player's own). */
function cardValue(c) {
  if (c.rank === "JOKER") return 50;
  if (c.rank === "2") return 20;
  if (c.rank === "A") return 20;
  if (c.rank === "3") return c.suit === "H" || c.suit === "D" ? 100 : 5;
  if (c.rank === "K" || c.rank === "Q" || c.rank === "J") return 5;
  if (c.rank === "10" || c.rank === "9" || c.rank === "8") return 10;
  return 5;
}

function takeable() {
  const g = game();
  const my = me();
  return !!g && !!my && g.currentSeat === my.seat && g.phase === "playing" &&
    g.stage === "mustDraw" && g.discardPickupAllowed;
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
  $("#discard-sheet").hidden = false;
}

// ---------------------------------------------------------------------------
// Drag and drop
// ---------------------------------------------------------------------------

installDragStyles();
loadOrder();

installDrag($("#hand"), {
  cardFor: (el) => state.hand.find((c) => c.id === el.dataset.id) ?? null,
  canPick: () => {
    const g = game();
    const my = me();
    return !!g && !!my && g.phase === "playing" && g.currentSeat === my.seat;
  },
  onReorder: (ids) => {
    state.order = ids;
    saveOrder();
    render();
  },
  targets: [
    {
      // A meld: drop a natural of its rank (a set) or a card at either end (a
      // run). The server decides legality; the checks here only catch a clear
      // mismatch so the player gets a plain-English reason.
      selectors: ["#melds .meld.addable"],
      accepts: (card) => card.rank !== "2" && card.rank !== "JOKER" && card.rank !== "3",
      onDrop: (card, el) => {
        const meld = game()?.melds.flat().find((m) => m.id === el.dataset.meldId);
        if (!meld) return;
        if (meld.shape === "run" && !canExtendRunWith(meld, card)) {
          toast(`That card does not sit at either end of ${meld.runLabel ?? "the run"}.`);
          return;
        }
        if (meld.shape !== "run" && card.rank !== meld.rank) {
          toast(`That meld is ${rankText(meld.rank)}s.`);
          return;
        }
        send({ type: "meld", meldId: meld.id, rank: meld.rank, cardIds: [card.id] });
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
  for (const card of orderedHand(state.hand)) {
    const selected = state.selected.has(card.id);
    const node = cardEl(card, {
      selected,
      onClick: () => {
        if (!myTurn) return;
        if (state.selected.has(card.id)) state.selected.delete(card.id);
        else state.selected.add(card.id);
        render();
      },
    });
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
  // Tapping the pile takes it when the rules allow; otherwise show what is
  // there, so everyone can see every card that is actually on the table.
  if (!takeable()) {
    openPile();
    return;
  }
  send({ type: "draw-discard" });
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
  return state.hand.filter((c) => state.selected.has(c.id));
}

function selectedNaturals() {
  return selectedCards().filter((c) => c.rank !== "2" && c.rank !== "JOKER");
}

function guessedRank() {
  const naturals = selectedNaturals();
  if (naturals.length === 0) return null;
  return naturals[0].rank;
}

function selectedValue() {
  const values = { A: 20, "2": 20, "3": 5, "4": 5, "5": 5, "6": 5, "7": 5, "8": 10, "9": 10, "10": 10, J: 5, Q: 5, K: 5, JOKER: 50 };
  return selectedCards().reduce((sum, c) => sum + (c.rank === "3" && (c.suit === "H" || c.suit === "D") ? 100 : values[c.rank]), 0);
}

/**
 * Whether the server would accept any meld from this hand. Built from the
 * view with full team scores, then handed to the real engine rules so the
 * client's "can I discard?" answer never disagrees with the server.
 */
function handHasLegalMeld() {
  const g = game();
  const my = me();
  if (!g || !my) {
    return false;
  }
  return hasLegalMeld(gameFromView(g, my.hand, my.seat), my.seat);
}

/** The game the player can see, rebuilt into a state the engine can dry-run. */
function playableState() {
  const g = game();
  const my = me();
  return g && my ? gameFromView(g, my.hand, my.seat) : null;
}

/** After a stock draw the player must meld first when anything can be melded. */
function needMeld() {
  const g = game();
  return !!g?.mustMeldAfterDraw && !canDiscard();
}

function canDiscard() {
  const g = game();
  if (!g) return false;
  if (!g.mustMeldAfterDraw) return true;
  // The server also waives the rule when the hand holds no legal meld at all;
  // without that check the button would stay dead on such hands.
  return !handHasLegalMeld();
}

function beginMeld() {
  state.mode = "new-meld";
  state.targetMeldId = null;
  state.newShape = "set";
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

/** Cards in run order, wilds where they fill the gaps. */
function selectedRun() {
  const naturals = selectedNaturals().sort((a, b) => runIndex(a.rank) - runIndex(b.rank));
  const wilds = selectedCards().filter((c) => c.rank === "2" || c.rank === "JOKER").sort((a, b) => (a.rank === "2" ? -1 : 1) - (b.rank === "2" ? -1 : 1));
  const out = [];
  for (let i = 0; i < naturals.length; i++) {
    out.push(naturals[i]);
    const next = naturals[i + 1];
    if (!next) continue;
    // A gap of one rank takes a wild; a bigger gap is not a run.
    const gap = runIndex(next.rank) - runIndex(naturals[i].rank);
    if (gap === 2 && wilds.length) out.push(wilds.shift());
  }
  return { cards: out, wildsLeft: wilds };
}

function beginAddTo() {
  const g = game();
  if (!g) return;
  const teamIndex = g.seatTeams[me().seat];
  const melds = g.melds[teamIndex] ?? [];
  // A run is the only meld worth extending when the selection fits one end.
  const runMeld = melds.find((m) => m.shape === "run" && canExtendRun(m));
  if (runMeld) {
    state.targetMeldId = runMeld.id;
    state.mode = "add-to";
    render();
    return;
  }
  const rank = guessedRank();
  if (!rank) {
    toast("Select the matching cards in your hand first.");
    return;
  }
  const meld = melds.find((m) => m.shape !== "run" && m.rank === rank);
  if (!meld) {
    toast(`You have no ${rankText(rank)} meld on the table.`);
    return;
  }
  state.targetMeldId = meld.id;
  state.mode = "add-to";
  render();
}

function confirmMeld() {
  if (state.newShape === "run") {
    const suit = runShapeSuit();
    if (!suit) {
      toast("A run is one suit — select three or more cards of one suit.");
      return;
    }
    const { cards, wildsLeft } = selectedRun();
    if (cards.length < 3) {
      toast("Select at least three cards for a run.");
      return;
    }
    if (wildsLeft.length) {
      toast("Those wilds do not slot into the run.");
      return;
    }
    const low = cards.find((c) => c.rank !== "2" && c.rank !== "JOKER");
    if (!low) return;
    send({
      type: "meld",
      meldId: null,
      rank: low.rank,
      cardIds: cards.map((c) => c.id),
      shape: "run",
      startSuit: suit,
    });
    state.selected.clear();
    state.mode = "idle";
    state.newShape = "set";
    return;
  }
  const rank = guessedRank();
  if (!rank) return;
  if (rank === "3") {
    toast("Threes cannot be melded.");
    return;
  }
  send({ type: "meld", meldId: null, rank, cardIds: [...state.selected] });
  state.selected.clear();
  state.mode = "idle";
}

/** True when every selected natural sits directly below or above the run. */
function canExtendRun(meld) {
  const naturals = selectedNaturals();
  return naturals.length > 0 && naturals.every((c) => canExtendRunWith(meld, c));
}

function canExtendRunWith(meld, card) {
  if (card.rank === "2" || card.rank === "JOKER" || card.rank === "3") return false;
  const idx = meld.cards.filter((c) => c.rank !== "2" && c.rank !== "JOKER").map((c) => runIndex(c.rank));
  const low = Math.min(...idx);
  const high = Math.max(...idx);
  const suit = meld.startSuit ?? meld.cards.find((c) => c.rank !== "2" && c.rank !== "JOKER")?.suit;
  return card.suit === suit && (runIndex(card.rank) === low - 1 || runIndex(card.rank) === high + 1);
}

function confirmAdd() {
  const meld = findMeld(state.targetMeldId);
  if (!meld) return;
  // Both ends may go in one message; the server checks each card against the
  // run's final span, so the order here only has to be stable.
  const cards = [...state.selected]
    .map((id) => me().hand.find((c) => c.id === id))
    .filter(Boolean)
    .sort((a, b) => runIndex(a.rank) - runIndex(b.rank));
  send({ type: "meld", meldId: meld.id, rank: meld.rank, cardIds: cards.map((c) => c.id) });
  state.selected.clear();
  state.mode = "idle";
  state.targetMeldId = null;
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