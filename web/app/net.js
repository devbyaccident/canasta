// Shared browser helpers: the websocket client, a tiny view store and toast.

const TOKEN_KEY = "canasta.token";
const NAME_KEY = "canasta.name";

export function savedName() {
  return localStorage.getItem(NAME_KEY) || "";
}
export function saveName(name) {
  localStorage.setItem(NAME_KEY, name);
}
export function savedToken() {
  return localStorage.getItem(TOKEN_KEY) || "";
}
export function saveToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
}
export function clearToken() {
  localStorage.removeItem(TOKEN_KEY);
}

const PING_MS = 25_000;
/** No traffic for this long means the socket is dead even if it looks open. */
const DEAD_MS = 60_000;

/**
 * Connect to the game server. Returns a small event-emitter wrapper.
 *
 * The wrapper owns reconnection: Chrome and Firefox both let a backgrounded
 * tab's socket die silently, so it pings every 25s, declares the socket dead
 * after a minute of silence, and reconnects with backoff. On every fresh open
 * it emits "open" so the page can resume its seat with the saved token.
 */
export function connect() {
  const listeners = new Map();
  const queue = [];
  let ws = null;
  let closedByUs = false;
  let attempts = 0;
  let pingTimer = 0;
  let watchTimer = 0;
  let lastHeard = Date.now();
  const opened = [];

  const emit = (type, msg) => {
    for (const fn of listeners.get(type) ?? []) fn(msg);
  };

  const schedule = (fn, ms) => {
    const id = setTimeout(fn, ms);
    return id;
  };

  const attach = (socket) => {
    socket.addEventListener("message", (ev) => {
      lastHeard = Date.now();
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.t === "token") saveToken(msg.token);
      if (msg.t === "pong") return;
      // A "not in a room" error while resuming means this socket arrived
      // before its resume did, not that the seat is gone.
      if (msg.t === "error" && /not in a room/i.test(msg.message ?? "")) return;
      emit(msg.t, msg);
      emit("*", msg);
    });
    socket.addEventListener("open", () => {
      lastHeard = Date.now();
      attempts = 0;
      while (queue.length) socket.send(JSON.stringify(queue.shift()));
      emit("open", {});
      for (const fn of opened) fn();
    });
    socket.addEventListener("close", () => {
      if (ws !== socket) return;
      ws = null;
      clearInterval(pingTimer);
      if (!closedByUs) schedule(reconnect, backoff());
    });
    socket.addEventListener("error", () => {
      // `close` follows; nothing to do here.
    });
  };

  const backoff = () => Math.min(15000, 800 * 2 ** Math.min(attempts++, 4));

  const reconnect = () => {
    if (ws || closedByUs) return;
    openSocket();
  };

  function openSocket() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${proto}//${location.host}/ws`);
    ws = socket;
    attach(socket);
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      // Silence past the deadline: abandon the socket and dial again.
      if (Date.now() - lastHeard > DEAD_MS) {
        try {
          ws.close();
        } catch {
          /* already gone */
        }
        return;
      }
      ws.send(JSON.stringify({ t: "ping" }));
    }, PING_MS);
    clearInterval(watchTimer);
    watchTimer = setInterval(() => {
      if (!ws && !closedByUs) reconnect();
    }, 5000);
  }

  openSocket();

  // A tab coming back from the background is the commonest place a socket is
  // found dead; check it immediately instead of waiting for the next ping.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || closedByUs) return;
    if (!ws || ws.readyState > WebSocket.OPEN) {
      reconnect();
    } else if (ws.readyState === WebSocket.OPEN) {
      lastHeard = Math.min(lastHeard, Date.now() - DEAD_MS + 10_000);
      ws.send(JSON.stringify({ t: "ping" }));
    }
  });
  window.addEventListener("online", reconnect);

  return {
    get ws() {
      return ws;
    },
    on(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    /** Called after every (re)connect: the place to resume the seat. */
    onOpen(fn) {
      opened.push(fn);
    },
    send(msg) {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
      else queue.push(msg);
    },
    ready() {
      if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve();
      return new Promise((resolve) => opened.push(resolve));
    },
    close() {
      closedByUs = true;
      clearInterval(pingTimer);
      clearInterval(watchTimer);
      ws?.close();
    },
  };
}

let toastTimer = 0;
export function toast(message) {
  let el = document.querySelector(".toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    document.body.append(el);
  }
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
}