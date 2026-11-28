import { toast, clearToken } from "./net.js";
import { onState, socket } from "./session.js";
import { cardEl, cardBack, rankText, describe, sortHand } from "./cards.js";
import { enablePush, registerServiceWorker } from "./push.js";
import { applyAction, bestMove, gameFromView, hasLegalMeld } from "../shared/rules/engine.js";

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
};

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

let resumed = false;
function boot() {
  void registerServiceWorker();
  if (!resumed) {
    resumed = true;
    net.ready().then(() => net.send({ t: "resume", token: localStorage.getItem("canasta.token") || "" }));
  }
}

net.on("error", (msg) => {
  toast(msg.message);
  if (/session|rejoin/i.test(msg.message)) {
    clearToken();
    location.href = "/";
  }
});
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
function announceTurn(previous, current) {
  if (!current || current.phase !== "playing") return;
  const mySeat = me()?.seat ?? null;
  if (mySeat === null) return;
  const isMine = current.currentSeat === mySeat && current.stage !== "roundEnd";
  const changed = !previous || previous.currentSeat !== current.currentSeat;
  if (isMine && changed && lastAimed !== current.roundId + current.currentSeat) {
    lastAimed = current.roundId + current.currentSeat;
    try {
    navigator.vibrate?.([90, 60, 90]);
  } catch {
    /* some browsers need a gesture first */
  }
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
  discardBtn.disabled = !(myTurn && g.stage === "mustDraw" && g.discardPickupAllowed);
  discardBtn.classList.toggle("highlight", !discardBtn.disabled);
  $("#discard-count").textContent = g.discardCount ? `${g.discardCount} on the pile` : "Pile empty";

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
      if (move.kind === "discard") {
        send({ type: "discard", cardId: move.cardId });
        return;
      }
      // Lay every meld in the plan the engine found, then discard.
      const plan = move.plan?.length ? move.plan : [{ rank: move.rank, meldId: move.meldId, cardIds: move.cardIds }];
      let g = start;
      for (const step of plan) {
        const res = applyAction(g, seat, { type: "meld", meldId: step.meldId, rank: step.rank, cardIds: step.cardIds });
        if (!res.ok) break;
        g = res.state;
      }
      if (g.phase === "playing") {
        const pick = bestMove(g, seat);
        if (pick?.kind !== "discard") {
          toast("Meld ready — finish the turn with a discard.");
          return;
        }
        for (const step of plan) send({ type: "meld", meldId: step.meldId, rank: step.rank, cardIds: step.cardIds });
        send({ type: "discard", cardId: pick.cardId });
        return;
      }
      // Melding everything goes out: the melds settle the round server-side.
      for (const step of plan) send({ type: "meld", meldId: step.meldId, rank: step.rank, cardIds: step.cardIds });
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
    for (const meld of melds) {
      const box = document.createElement("button");
      box.type = "button";
      box.className = `meld${meld.canasta ? " canasta" : ""}${state.targetMeldId === meld.id ? " targeting" : ""}`;
      const top = document.createElement("div");
      top.className = "meld-label";
      top.textContent = `${rankText(meld.rank)}s${meld.canasta ? " · canasta" : ""}`;
      const cards = document.createElement("div");
      cards.className = "meld-cards";
      for (const card of meld.cards) cards.append(miniCard(card));
      box.append(top, cards);
      const myTurnNow = g.currentSeat === mySeat && g.stage === "mustMeldOrDiscard";
      if (mine && myTurnNow) {
        box.disabled = false;
        box.addEventListener("click", () => {
          state.targetMeldId = meld.id;
          state.mode = "add-to";
          state.selected.clear();
          render();
          toast(`Tap the ${rankText(meld.rank)}s in your hand, then "Add cards".`);
        });
      } else {
        box.disabled = true;
        box.style.cursor = "default";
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

function miniCard(card) {
  const el = document.createElement("span");
  el.className = `mini${card.suit === "H" || card.suit === "D" ? " red" : ""}${card.rank === "JOKER" ? " joker" : ""}`;
  el.textContent = card.rank === "JOKER" ? "★" : card.rank;
  el.title = describe(card);
  return el;
}

function renderHand(g, mySeat) {
  const el = $("#hand");
  el.replaceChildren();
  const myTurn = g.currentSeat === mySeat && g.stage === "mustMeldOrDiscard";
  for (const card of sortHand(state.hand)) {
    const selected = state.selected.has(card.id);
    el.append(
      cardEl(card, {
        selected,
        onClick: () => {
          if (!myTurn) return;
          if (state.selected.has(card.id)) state.selected.delete(card.id);
          else state.selected.add(card.id);
          render();
        },
      }),
    );
  }
  $("#hand-count").textContent = `${state.hand.length} in hand`;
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
    row.innerHTML = `<td>${teamNames(teamIndex)}</td><td>${score}</td>`;
    table.append(row);
  });
  const isHost = mySeat === room()?.hostSeat;
  $("#next-round").hidden = g.phase !== "roundOver" || !isHost;
  $("#waiting-host").hidden = g.phase !== "roundOver" || isHost;
}

$("#stock").addEventListener("click", () => send({ type: "draw-stock" }));
$("#discard").addEventListener("click", () => send({ type: "draw-discard" }));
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