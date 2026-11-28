// One pointer-drag engine for the whole table: hand reorder, hand → meld,
// hand → wild (swap), hand → discard pile.
//
// Uses pointer events only (mouse, touch, pen). HTML5 drag-and-drop is avoided
// entirely because Firefox's touch implementation is unreliable.

const PRESS_MS = 180;
const MOVE_PX = 6;

/**
 * Wire dragging for the `.hand-card` elements inside `container`.
 *
 * opts:
 *  - cardFor(el) → the card object for a hand element, or null
 *  - canPick(el) → may this card be dragged right now?
 *  - onReorder(ids) → the hand's card ids in their new visual order
 *  - targets: [{ selectors, accepts(card, el), onDrop(card, el) }]
 *
 * Reordering is per room and saved by the caller.
 */
export function installDrag(container, opts) {
  let pending = null; // { el, card, startX, startY, timer }
  let drag = null; // { el, card, x, y, ghost }
  let lastDrop = 0; // guards the click a drag leaves behind

  const clearHover = () => {
    for (const t of document.querySelectorAll(".drag-over, .drop-after, .drop-before")) {
      t.classList.remove("drag-over", "drop-after", "drop-before");
    }
  };

  const targetAt = (card, x, y) => {
    for (const group of opts.targets ?? []) {
      for (const sel of group.selectors) {
        for (const el of document.querySelectorAll(sel)) {
          const r = el.getBoundingClientRect();
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
            const hit = el.closest(sel) ?? el;
            if (group.accepts(card, hit)) return { group, el: hit };
          }
        }
      }
    }
    return null;
  };

  /** Where in the hand a drop at `x` belongs. */
  const insertIndex = (x) => {
    const cards = [...container.querySelectorAll(".hand-card")];
    for (let i = 0; i < cards.length; i++) {
      const r = cards[i].getBoundingClientRect();
      if (x < r.left + r.width / 2) return i;
    }
    return cards.length;
  };

  const clearPending = () => {
    if (pending?.timer) clearTimeout(pending.timer);
    pending?.el?.classList.remove("ask");
    pending = null;
  };

  const startDrag = (event) => {
    const p = pending;
    drag = { el: p.el, card: p.card, x: event.clientX, y: event.clientY, ghost: null, moved: 0 };
    clearPending();
    const rect = p.el.getBoundingClientRect();
    const ghost = p.el.cloneNode(true);
    ghost.classList.add("drag-ghost");
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.left = `${drag.x}px`;
    ghost.style.top = `${drag.y}px`;
    document.body.append(ghost);
    drag.ghost = ghost;
    p.el.classList.add("drag-origin");
    document.body.classList.add("dragging");
  };

  const move = (event) => {
    if (pending && !drag) {
      if (Math.hypot(event.clientX - pending.startX, event.clientY - pending.startY) < MOVE_PX) return;
      if (!opts.canPick(pending.el)) {
        clearPending();
        return;
      }
      startDrag(event);
    }
    if (!drag) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    drag.moved++;
    drag.ghost.style.left = `${drag.x}px`;
    drag.ghost.style.top = `${drag.y}px`;
    clearHover();
    const hit = targetAt(drag.card, drag.x, drag.y);
    if (hit) hit.el.classList.add("drag-over");
    else container.classList.add("drop-before");
  };

  const finish = (cancelled) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    d.ghost.remove();
    d.el.classList.remove("drag-origin");
    container.classList.remove("drop-before");
    clearHover();
    document.body.classList.remove("dragging");
    // A press that never moved is a tap: leave it to the click handler.
    if (cancelled || d.moved < 2) return;
    const hit = targetAt(d.card, d.x, d.y);
    if (hit) {
      hit.group.onDrop(d.card, hit.el);
      return;
    }
    lastDrop = Date.now();
    if (container.contains(d.el)) {
      const cards = [...container.querySelectorAll(".hand-card")].filter((c) => c !== d.el);
      cards.splice(insertIndex(d.x), 0, d.el);
      opts.onReorder?.(cards.map((c) => c.dataset.id));
    }
  };

  container.addEventListener("pointerdown", (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    const el = event.target.closest(".hand-card");
    if (!el || !container.contains(el)) return;
    const card = opts.cardFor(el);
    if (!card) return;
    lastDrop = 0;
    pending = { el, card, startX: event.clientX, startY: event.clientY, timer: null };
    // Long-press feedback: the card lifts slightly and stops scrolling under
    // the finger, so a slow start to a drag is never read as a page scroll.
    pending.timer = setTimeout(() => {
      if (pending && opts.canPick(pending.el)) {
        pending.el.classList.add("ask");
        pending.el.style.touchAction = "none";
      }
    }, PRESS_MS);
  });

  document.addEventListener("pointermove", move, { passive: true });
  document.addEventListener("pointerup", () => {
    if (drag) finish(false);
    else clearPending();
  });
  document.addEventListener("pointercancel", () => {
    if (drag) finish(true);
    clearPending();
  });
  // A drag ends with a click on the source card; do not also select it.
  container.addEventListener(
    "click",
    (event) => {
      if (lastDrop && Date.now() - lastDrop < 150) {
        event.stopPropagation();
        event.preventDefault();
      }
    },
    true,
  );
}

/** Add the small style rules the engine needs (idempotent). */
export function installDragStyles() {
  if (document.getElementById("drag-styles")) return;
  const style = document.createElement("style");
  style.id = "drag-styles";
  style.textContent = `
    .dragging { user-select: none; }
    .drag-ghost { position: fixed; z-index: 60; pointer-events: none;
      transform: translate(-50%, -50%) scale(1.08); opacity: 0.95;
      filter: drop-shadow(0 10px 18px rgba(0,0,0,0.55)); }
    .drag-origin { opacity: 0.25; }
    .drag-over { outline: 2px dashed var(--accent); outline-offset: 2px; border-radius: 8px; }
    .hand.drop-before { box-shadow: inset 3px 0 0 var(--accent); }
    .hand-card.ask { transform: translateY(-3px); }
  `;
  document.head.append(style);
}