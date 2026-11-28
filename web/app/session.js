// Page-to-page socket register.
//
// Navigating from the lobby to the table would normally drop the websocket and
// mark the player offline for a moment. Keeping one socket in a module shared
// by both pages (they are loaded as modules in the same tab, but a full page
// load creates a new module graph) is not magic either — so instead we simply
// reconnect immediately on load with the seat token, and the server treats a
// resume within the grace period as the same player.
//
// What this file does provide is a tiny pub/sub so each page re-renders from
// the latest snapshot it has seen.

import { connect, savedToken } from "./net.js";

let net = null;
let lastState = null;
const listeners = new Set();

export function socket() {
  if (net) return net;
  net = connect();
  net.on("state", (msg) => {
    lastState = msg;
    for (const fn of listeners) fn(msg);
  });
  return net;
}

/** Subscribe to state snapshots. The listener also gets the last one. */
export function onState(fn) {
  listeners.add(fn);
  if (lastState) fn(lastState);
}

export function latest() {
  return lastState;
}

/** Resume the saved seat, or fail so the caller can show the join screen. */
export function resume(fallback) {
  const token = savedToken();
  const sock = socket();
  if (token) {
    sock.ready().then(() => sock.send({ t: "resume", token }));
    fallback?.();
  } else {
    fallback?.();
  }
  return sock;
}