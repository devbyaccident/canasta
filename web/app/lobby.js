import { savedName, saveName, savedToken, clearToken, toast } from "./net.js";
import { onState, socket } from "./session.js";
import { enablePush, registerServiceWorker, showInstallHint } from "./push.js";
import { loadRules, saveRules, loadPrefs, savePrefs, applyCardColours, CARD_COLOURS, DEFAULT_RULES } from "./rules.js";
import { mountRuleFields, describeRules } from "./rules-form.js";

const params = new URLSearchParams(location.search);
const inviteCode = (params.get("room") || "").toUpperCase();

const $ = (sel, root = document) => root.querySelector(sel);
const view = { app: null, room: null, me: null };
const net = socket();

let attemptedResume = false;
let leaving = false;
let createForm = null;
let lobbyForm = null;
let lobbyRulesSignature = "";

/** Radio buttons for the suit palette, with a live preview of four cards. */
function mountColourChoice(prefs) {
  const box = $("#pref-card-colours");
  if (!box) return;
  box.replaceChildren();
  for (const choice of CARD_COLOURS) {
    const label = document.createElement("label");
    label.className = "colour-choice";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "card-colours";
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
    const text = document.createElement("span");
    text.className = "colour-text";
    const name = document.createElement("strong");
    name.textContent = choice.label;
    const hint = document.createElement("small");
    hint.className = "hint";
    hint.textContent = choice.hint;
    text.append(name, hint);
    label.append(radio, preview, text);
    box.append(label);
  }
}

function boot() {
  $("#name").value = savedName();
  createForm = mountRuleFields($("#rules-fields"), loadRules());
  const prefs = loadPrefs();
  applyCardColours(prefs.cardColours);
  const bestSwitch = $("#pref-best-move");
  bestSwitch.checked = prefs.bestMove;
  bestSwitch.addEventListener("change", () => {
    prefs.bestMove = bestSwitch.checked;
    savePrefs(prefs);
  });
  mountColourChoice(prefs);
  if (inviteCode) {
    $("#code").value = inviteCode;
  }
  // Prefer an existing seat if we have one, on every (re)connect.
  net.onOpen(() => {
    if (!savedToken()) return;
    attemptedResume = true;
    net.send({ t: "resume", token: savedToken() });
  });
  if (savedToken() && !attemptedResume) {
    attemptedResume = true;
    setTimeout(() => {
      if (!view.room) $("#home-panel").hidden = false;
    }, 2000);
  } else {
    $("#home-panel").hidden = false;
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

onState((msg) => {
  view.app = msg;
  view.room = msg.view.room;
  view.me = msg.view.me;
  if (!view.room) return;
  if (view.room.phase !== "lobby") {
    // Leave the socket open and hand over to the table page.
    if (!leaving) {
      leaving = true;
      setTimeout(() => location.assign(`/game.html?room=${view.room.code}`), 30);
    }
    return;
  }
  render();
});

net.on("error", (msg) => {
  toast(msg.message);
  if (/session|rejoin/i.test(msg.message)) {
    clearToken();
    $("#home-panel").hidden = false;
    $("#lobby").hidden = true;
  }
});

net.on("left", () => {
  clearToken();
  location.href = "/";
});

$("#create").addEventListener("click", async () => {
  const name = commitName();
  if (!name) return;
  const max = Number($("input[name=size]:checked")?.value ?? 4);
  const rules = createForm?.read() ?? loadRules();
  if ($("#rules-save").checked) saveRules(rules);
  await net.ready();
  net.send({ t: "create-room", name, maxPlayers: max, rules });
});

$("#rules-reset").addEventListener("click", () => {
  createForm?.set(DEFAULT_RULES);
  $("#rules-save").checked = true;
});

$("#join").addEventListener("click", async () => {
  const name = commitName();
  const code = ($("#code").value || "").trim().toUpperCase();
  if (!name) return;
  if (code.length !== 6) {
    toast("Enter the 6-character room code.");
    return;
  }
  await net.ready();
  net.send({ t: "join-room", code, name });
});

$("#copy-code").addEventListener("click", async () => {
  const link = `${location.origin}/?room=${view.room?.code ?? ""}`;
  try {
    await navigator.clipboard.writeText(link);
    toast("Invite link copied.");
  } catch {
    $("#invite-link").select();
    toast("Copy the link above.");
  }
});
$("#withdraw").addEventListener("click", () => net.send({ t: "withdraw-pick" }));
$("#auto-pair").addEventListener("click", () => net.send({ t: "auto-pair" }));
$("#start").addEventListener("click", async () => {
  await requestNotifications();
  net.send({ t: "start-game" });
});
// Host pairing mode: tap one seat, then another, to pair (or unpair) them.
let pairMode = false;
let pairFirst = null;
function setPairMode(on) {
  pairMode = on;
  pairFirst = null;
  render();
}
$("#pair-toggle").addEventListener("click", () => setPairMode(!pairMode));

$("#add-bot-any").addEventListener("click", () => {
  const empty = view.room?.seats.findIndex((s) => !s) ?? -1;
  if (empty < 0) {
    toast("Every seat is taken.");
    return;
  }
  net.send({ t: "add-bot", seat: empty });
});

$("#notify").addEventListener("click", () => requestNotifications());
$("#leave-room").addEventListener("click", () => {
  net.send({ t: "leave" });
  clearToken();
  location.href = "/";
});

function commitName() {
  const name = ($("#name").value || "").trim();
  if (name.length < 1) {
    toast("Choose a name first.");
    $("#name").focus();
    return null;
  }
  saveName(name);
  return name;
}

async function requestNotifications() {
  try {
    await registerServiceWorker();
    await enablePush((msg) => net.send(msg));
  } catch (err) {
    console.warn("notifications unavailable", err);
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** The seat this seat is paired with, or null. */
function partnerSeatOf(room, seat) {
  const p = room.pairing.find((x) => x.status === "accepted" && (x.fromSeat === seat || x.toSeat === seat));
  if (!p) return null;
  return p.fromSeat === seat ? p.toSeat : p.fromSeat;
}

/** Can the current player pick this seat as a partner right now? */
function okToPickMe(info, seat, mySeat, paired, picked) {
  return !!info && mySeat !== null && seat !== mySeat && !paired && !picked;
}

function render() {
  const room = view.room;
  $("#home-panel").hidden = true;
  $("#lobby").hidden = false;

  const mySeat = view.me?.seat ?? null;
  const isHost = mySeat !== null && mySeat === room.hostSeat;
  const filled = room.seats.filter(Boolean).length;
  const ready = filled === room.maxPlayers;

  $("#room-code").textContent = room.code;
  $("#invite-link").value = `${location.origin}/?room=${room.code}`;
  $("#seat-count").textContent = `${filled} of ${room.maxPlayers}`;

  // Seats: names stay masked until the two players have picked each other.
  const list = $("#seats");
  list.replaceChildren();
  for (let i = 0; i < room.maxPlayers; i++) {
    const info = room.seats[i];
    const paired = room.myPartner === i;
    const picked = room.myPick === i;
    const row = document.createElement("li");
    const partnerSeat = partnerSeatOf(room, i);
    row.className = `seat${info ? "" : " empty"}${info?.isBot ? " bot" : ""}${paired ? " paired" : ""}${mySeat === i ? " me" : ""}${partnerSeat !== null ? " partnered" : ""}${pairFirst === i ? " pair-first" : ""}`;
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = room.labels[i];
    const name = document.createElement("span");
    name.className = "name";
    name.textContent =
      paired || mySeat === i
        ? info?.name ?? "Empty"
        : info?.isBot
        ? info.name
        : info
          ? `${info.name.slice(0, 1)}${"•".repeat(Math.max(2, Math.min(8, info.name.length - 1)))}`
          : "Empty";
    const tag = document.createElement("span");
    tag.className = "tag";
    if (mySeat === i) tag.textContent = isHost ? "you · host" : "you";
    else if (info?.isBot) tag.textContent = paired ? "your bot partner" : "bot";
    else if (paired) tag.textContent = "partner ✓";
    else if (info && partnerSeat !== null) tag.textContent = `with ${room.labels[partnerSeat]}`;
    else if (picked) tag.textContent = "picked";
    else if (info && !info.connected) tag.textContent = "offline";
    row.append(label, name, tag);

    // An empty seat's bot button disappears the moment a real player takes it
    // or a bot fills it.
    if (!info && isHost && !pairMode) {
      row.classList.add("can-add-bot");
      const add = document.createElement("button");
      add.type = "button";
      add.className = "add-bot";
      add.textContent = "Add bot";
      add.setAttribute("aria-label", `Add a bot to seat ${room.labels[i]}`);
      add.addEventListener("click", (event) => {
        event.stopPropagation();
        net.send({ t: "add-bot", seat: i });
      });
      row.append(add);
    }

    if (info?.isBot && isHost && !pairMode) {
      row.classList.add("can-remove-bot");
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove-bot";
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", `Remove ${info.name} from seat ${room.labels[i]}`);
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        net.send({ t: "remove-bot", seat: i });
      });
      row.append(remove);
    }

    // Host pairing mode: any two seated players, human or bot.
    if (pairMode && isHost && info) {
      row.classList.add("pair-target");
      row.addEventListener("click", () => {
        if (pairFirst === null) {
          pairFirst = i;
          render();
          return;
        }
        if (pairFirst === i) {
          pairFirst = null;
          render();
          return;
        }
        const a = pairFirst;
        pairFirst = null;
        if (partnerSeatOf(room, a) === i) {
          net.send({ t: "unpair-seats", a, b: i });
        } else if (partnerSeatOf(room, a) !== null || partnerSeatOf(room, i) !== null) {
          toast("One of them already has a partner. Unpair them first.");
        } else {
          net.send({ t: "pair-seats", a, b: i });
        }
        render();
      });
    }

    // Picking: a human pick waits for them to pick back; a bot pairs at once.
    if (!pairMode && okToPickMe(info, i, mySeat, paired, picked)) {
      row.classList.add("pickable");
      row.addEventListener("click", () => net.send({ t: "pick-partner", seat: i }));
    }
    list.append(row);
  }

  const status = $("#pair-status");
  const bots = room.seats.filter((s) => s?.isBot).length;
  if (!ready) {
    const missing = room.maxPlayers - filled;
    status.textContent = isHost
      ? `Waiting for ${missing} more player${missing === 1 ? "" : "s"} — share the link, or tap Add bot on an empty seat to play now.`
      : `Waiting for ${missing} more player${missing === 1 ? "" : "s"}… Share the link above.`;
  } else if (room.myPartner !== null) {
    status.textContent = `You're partnered with ${room.seats[room.myPartner]?.name}.`;
  } else if (room.myPick !== null) {
    status.textContent = `You picked ${room.labels[room.myPick]}. Waiting for them to pick you back…`;
  } else {
    status.textContent = "Tap someone to ask them to be your partner.";
  }

  const toggle = $("#pair-toggle");
  toggle.hidden = !isHost;
  toggle.setAttribute("aria-pressed", String(pairMode));
  toggle.textContent = pairMode ? "Done pairing" : "Pair players";
  if (!isHost) pairMode = false;

  if (pairMode && isHost) {
    const first = pairFirst !== null ? room.labels[pairFirst] : null;
    status.textContent = first
      ? `Tap who pairs with ${first}. Tap ${first} again to cancel.`
      : "Pairing mode: tap two players to make them partners. Tap a pair to undo it.";
  }
  $("#withdraw").hidden = room.myPick === null || room.myPartner !== null || pairMode;
  $("#auto-pair").hidden = !isHost;
  $("#add-bot-any").hidden = !isHost || ready;
  $("#start").hidden = !isHost;

  renderLobbyRules(isHost);

  // Bots count as readied: they never pick, but leftover bots team up.
  const humans = room.seats.filter((s) => s && !s.isBot).length;
  const humansPaired = room.seats.every(
    (s, i) => !s || s.isBot || room.pairing.some((p) => p.fromSeat === i || p.toSeat === i),
  );
  const teamsReady = humansPaired && (humans <= 2 || bots > 0 || ready);
  $("#start").disabled = !ready || !teamsReady;
  $("#start").textContent = !ready
    ? "Waiting for players…"
    : teamsReady
      ? "Deal the cards"
      : "Everyone needs a partner";
  if (!ready && filled >= 2 && isHost) {
    $("#start").textContent = "Add bots to fill the table";
  }
}

showInstallHint($("#install-hint"));
void registerServiceWorker();
boot();
/** The lobby's rules panel: editable for the host, a summary for everyone. */
function renderLobbyRules(isHost) {
  const room = view.room;
  const panel = $("#lobby-rules");
  if (!room?.rules) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const summary = describeRules(room.rules);
  panel.querySelector("summary").textContent = `Game rules — ${summary}`;
  $("#rules-readonly").hidden = isHost;
  $("#rules-readonly").textContent = isHost ? "" : summary;

  const fields = $("#lobby-rules-fields");
  if (!isHost) {
    fields.hidden = true;
    return;
  }
  fields.hidden = false;
  // Rebuild only when the room's rules actually changed (someone else's edit
  // or a save round-trip), so typing is never interrupted.
  const signature = JSON.stringify(room.rules);
  if (!lobbyForm) {
    lobbyForm = mountRuleFields(fields, room.rules);
    fields.addEventListener("change", () => {
      net.send({ t: "set-rules", rules: lobbyForm.read() });
    });
    fields.addEventListener("input", () => {
      clearTimeout(fields._saveTimer);
      fields._saveTimer = setTimeout(() => net.send({ t: "set-rules", rules: lobbyForm.read() }), 600);
    });
  } else if (signature !== lobbyRulesSignature) {
    lobbyForm.set(room.rules);
  }
  lobbyRulesSignature = signature;
}
