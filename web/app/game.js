import { toast, clearToken } from "./net.js";
import { onState, socket } from "./session.js";
import { cardEl, cardBack, rankText, describe, sortHand, seatName } from "./cards.js";
import { enablePush, registerServiceWorker } from "./push.js";
import { applyAction, bestMove, gameFromView, hasLegalMeld } from "../shared/rules/engine.js";
import { installDrag, installDragStyles } from "./drag.js";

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
    $("#help").hidden = true;
    toast("Your turn — tap the stock or the pile, meld if you can, then discard.");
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
        const res = applyAction(g, seat, { type: "meld", meldId: step.meldId, rank: step.rank, cardIds: step.cardIds });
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
          toast("Meld ready — finish the turn with a discard.");
          return;
        }
        discard = pick.cardId;
      }
      openBestMove(start, seat, plan, discard);
    });
    const newMeld = button("New meld", true);
    newMeld.addEventListener("click", () => beginMeld(null));
    const add = button("Add to meld");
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
    controls.append(best, newMeld, add, discard);
    if (state.mode === "new-meld") {
      const head = document.createElement("div");
      head.className = "meld-editor";
      const rank = guessedRank();
      head.innerHTML = `<span>Melding ${rank ? `${rankText(rank)}s` : "…"} — ${selectedValue()} points</span>`;
      const go = button("Place meld", true);
      go.disabled = !rank;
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
      head.innerHTML = `<span>Adding to ${meld ? `${rankText(meld.rank)}s` : "meld"}</span>`;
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
        ? "Nothing to meld in this hand — discard one card."
        : !canDiscard() && g.mustMeldAfterDraw
          ? "You drew from the stock: meld (or add to a meld) before discarding."
          : "Meld if you like, then discard one card.";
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
      <span class="score">${g.teamScores[teamIndex]} pts · melds ${g.meldValues[teamIndex]}</span>`;
    section.append(head);
    const row = document.createElement("div");
    row.className = "meld-row";
    if (melds.length === 0) {
      const none = document.createElement("span");
      none.className = "no-melds";
      none.textContent = "No melds yet";
      row.append(none);
    }
    const myTurnNow = g.currentSeat === mySeat && g.stage === "mustMeldOrDiscard";
    for (const meld of melds) {
      const box = document.createElement("div");
      box.className = `meld${meld.canasta ? " canasta" : ""}${meld.locked ? " locked" : ""}${state.targetMeldId === meld.id ? " targeting" : ""}`;
      box.dataset.meldId = meld.id;
      const top = document.createElement("div");
      top.className = "meld-label";
      top.textContent = `${rankText(meld.rank)}s${meld.locked ? " · canasta 🔒" : ""}`;
      const cards = document.createElement("div");
      cards.className = "meld-cards";
      const hand = state.hand;
      for (const card of meld.cards) {
        const el = miniCard(card);
        const wild = card.rank === "2" || card.rank === "JOKER";
        // A wild you could swap for is tappable, so taking one does not need
        // the player to guess the rule.
        const swapCard = wild && !meld.locked && myTurnNow ? hand.find((h) => h.rank === meld.rank) : null;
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
          toast(`Tap the ${rankText(meld.rank)}s in your hand, then "Add cards".`);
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
  if (melds.length === 0) return "no melds";
  return melds.map((m) => `${rankText(m.rank)}×${m.cards.length}${m.canasta ? "★" : ""}`).join(" ");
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
  askConfirm({
    title: "Take this wild?",
    text: `Swap your ${describe(swapCard)} for the ${describe(wild)} in the ${rankText(meld.rank)}s.`,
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
    lines.push(`${step.meldId ? "Add" : "New"}: ${step.rank}s ${meldCards.map((c) => describe(c)).join(", ")} (${value} pts${canasta}${shape})`);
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
      for (const step of plan) send({ type: "meld", meldId: step.meldId, rank: step.rank, cardIds: step.cardIds });
      if (discardId) send({ type: "discard", cardId: discardId });
      state.selected.clear();
    },
  });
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
      // A meld: drop naturals of its rank into it (the server decides legality).
      selectors: ["#melds .meld.addable"],
      accepts: (card) => card.rank !== "2" && card.rank !== "JOKER" && card.rank !== "3",
      onDrop: (card, el) => {
        const meld = game()?.melds.flat().find((m) => m.id === el.dataset.meldId);
        if (!meld) return;
        if (card.rank !== meld.rank) {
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
$("#help-open").addEventListener("click", () => {
  $("#help").hidden = false;
});
$("#help-close").addEventListener("click", () => {
  $("#help").hidden = true;
});
// Show the rules once per player, the first time they see a table.
let seenRules = !!localStorage.getItem("canasta.seenRules");
$("#help").hidden = seenRules;
// Someone may jump a player straight to the table without resuming in the lobby.
if (!localStorage.getItem("canasta.token")) {
  location.replace("/");
}
$("#round-over").addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("#round-over").style.display = "none";
});

// ---------------------------------------------------------------------------
// Meld helpers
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
  render();
}

function beginAddTo() {
  const g = game();
  if (!g) return;
  const rank = guessedRank();
  if (!rank) {
    toast("Select the matching cards in your hand first.");
    return;
  }
  const teamIndex = g.seatTeams[me().seat];
  const meld = g.melds[teamIndex].find((m) => m.rank === rank);
  if (!meld) {
    toast(`You have no ${rankText(rank)} meld on the table.`);
    return;
  }
  state.targetMeldId = meld.id;
  state.mode = "add-to";
  render();
}

function confirmMeld() {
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

function confirmAdd() {
  const meld = findMeld(state.targetMeldId);
  if (!meld) return;
  send({ type: "meld", meldId: meld.id, rank: meld.rank, cardIds: [...state.selected] });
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