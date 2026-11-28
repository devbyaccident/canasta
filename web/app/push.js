// Web Push registration shared by the lobby and the table.
//
// iOS only delivers Web Push to sites added to the Home Screen, so the lobby
// shows an install prompt on iOS Safari before asking for permission.

import { toast } from "./net.js";

export function isIos() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export function isStandalone() {
  return matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
}

function urlBase64ToUint8Array(base64) {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

let configPromise = null;
export function serverConfig() {
  configPromise ??= fetch("/api/config").then((r) => r.json());
  return configPromise;
}

export async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return null;
  try {
    return await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  } catch (err) {
    console.warn("service worker failed", err);
    return null;
  }
}

/** Ask for permission and subscribe, then hand the subscription to `send`. */
export async function enablePush(send) {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    toast("This browser does not support notifications.");
    return false;
  }
  if (isIos() && !isStandalone()) {
    toast("On iPhone: Share → Add to Home Screen, then open Canasta from your Home Screen.");
    return false;
  }
  const config = await serverConfig();
  if (!config.pushPublicKey) {
    toast("Notifications are not configured on the server.");
    return false;
  }
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    toast("Notifications were not allowed. You will still see your turn in the app.");
    return false;
  }
  const reg = (await navigator.serviceWorker.ready) ?? null;
  if (!reg) return false;
  const existing = await reg.pushManager.getSubscription();
  const sub =
    existing ??
    (await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(config.pushPublicKey),
    }));
  send({ t: "subscribe", subscription: sub.toJSON() });
  return true;
}

/** Wire up the iOS install hint element if present. */
export function showInstallHint(el) {
  if (!el) return;
  if (isIos() && !isStandalone()) {
    el.hidden = false;
  }
}