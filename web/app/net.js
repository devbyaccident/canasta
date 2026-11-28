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

/** Connect to the game server. Returns a small event-emitter wrapper. */
export function connect() {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  const listeners = new Map();
  ws.addEventListener("message", (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.t === "token") saveToken(msg.token);
    for (const fn of listeners.get(msg.t) ?? []) fn(msg);
    for (const fn of listeners.get("*") ?? []) fn(msg);
  });
  return {
    ws,
    on(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    send(msg) {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
      else ws.addEventListener("open", () => ws.send(JSON.stringify(msg)), { once: true });
    },
    ready() {
      return new Promise((resolve) => {
        if (ws.readyState === WebSocket.OPEN) resolve();
        else ws.addEventListener("open", resolve, { once: true });
      });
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