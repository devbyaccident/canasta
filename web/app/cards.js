// Card rendering and shared bits of the table UI.

const SUIT_GLYPH = { S: "♠", H: "♥", D: "♦", C: "♣" };

/**
 * Card faces are generated here, so their styles live in one place. The
 * table's card rules are copied into each card's shadow root (see `cardView`),
 * which keeps a small card's `.face` and `.pip` rules off every other face on
 * the page. Rules inside `@media` blocks are left out on purpose: they resize
 * the full table cards, and a shadow card is sized by its host instead.
 */
const CARD_CSS_ATTR = "data-card-css";
function cardFaceCss() {
  for (const sheet of document.styleSheets) {
    let rules;
    try {
      rules = sheet.cssRules;
    } catch {
      continue; // a cross-origin sheet: nothing of ours
    }
    if (sheet[CARD_CSS_ATTR]) return sheet[CARD_CSS_ATTR];
    const out = [];
    for (const rule of rules) {
      // Only the card rules (`.card …`, `.card-back`) and what recolours
      // them: the suit-colour classes land on <html>, which a shadow root
      // still sees through inheritance.
      if (!(rule instanceof CSSStyleRule)) continue;
      const sel = rule.selectorText;
      if (/^\.(card|card-back)(?![\w-])/.test(sel) || /(^|,)\s*\.suit-colours-[\w-]+/.test(sel)) {
        out.push(rule.cssText);
      }
    }
    // Our own stylesheet: the first one that holds card rules.
    if (!out.length) continue;
    const css = new CSSStyleSheet();
    css.replaceSync(out.join("\n"));
    sheet[CARD_CSS_ATTR] = css;
    return css;
  }
  return null;
}

/**
 * A card face inside its own shadow root, so the table's `.card` rules do not
 * bleed into every other face on the page. Pass `size: [w, h]` for a small
 * card: the host and the face are pinned to it, rather than scaled, so the
 * corner glyphs keep their size.
 */
export function cardView(card, opts = {}) {
  const host = document.createElement("span");
  host.className = "card-view";
  host.setAttribute("role", "img");
  host.setAttribute("aria-label", describe(card));
  const root = host.attachShadow({ mode: "open" });
  // `size` is the shadow helper's own: the card underneath takes none of it.
  const { size, ...faceOpts } = opts;
  const el = cardEl(card, { ...faceOpts, asDiv: true });
  const css = cardFaceCss();
  // A shadow root is where the page's `* { box-sizing: border-box }` does not
  // reach, so the face restates it, and takes the host's size when given one.
  el.style.boxSizing = "border-box";
  if (size) {
    const [w, h] = size;
    el.style.width = `${w}px`;
    el.style.height = `${h}px`;
    host.style.width = `${w}px`;
    host.style.height = `${h}px`;
  }
  if (css) root.adoptedStyleSheets = [css];
  root.append(el);
  return host;
}

/** Sort weight: rank groups in a sensible order, with wilds last. */
const RANK_ORDER = ["A", "K", "Q", "J", "10", "9", "8", "7", "6", "5", "4", "3", "2", "JOKER"];
const SUIT_ORDER = { S: 0, H: 1, C: 2, D: 3 };

export function sortHand(cards) {
  const rankOf = (c) => {
    const i = RANK_ORDER.indexOf(c.rank);
    return i === -1 ? RANK_ORDER.length : i;
  };
  return cards.slice().sort((a, b) => {
    const r = rankOf(a) - rankOf(b);
    if (r !== 0) return r;
    const s = (SUIT_ORDER[a.suit] ?? 9) - (SUIT_ORDER[b.suit] ?? 9);
    if (s !== 0) return s;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Pip positions for 1–10, in fractions of the face's width/height, the way a
 * real card lays them out: columns of four down the middle, with extra pips
 * in the top and bottom bands for 7 and 8.
 */
const PIP_LAYOUT = {
  1: [[0.5, 0.5]],
  2: [[0.5, 0.22], [0.5, 0.78]],
  3: [[0.5, 0.2], [0.5, 0.5], [0.5, 0.8]],
  4: [[0.3, 0.24], [0.7, 0.24], [0.3, 0.76], [0.7, 0.76]],
  5: [[0.3, 0.22], [0.7, 0.22], [0.5, 0.5], [0.3, 0.78], [0.7, 0.78]],
  6: [[0.3, 0.22], [0.7, 0.22], [0.3, 0.5], [0.7, 0.5], [0.3, 0.78], [0.7, 0.78]],
  7: [[0.3, 0.18], [0.7, 0.18], [0.5, 0.36], [0.3, 0.52], [0.7, 0.52], [0.3, 0.78], [0.7, 0.78]],
  8: [[0.3, 0.16], [0.7, 0.16], [0.5, 0.33], [0.3, 0.48], [0.7, 0.48], [0.5, 0.63], [0.3, 0.8], [0.7, 0.8]],
  9: [
    [0.3, 0.15], [0.7, 0.15],
    [0.3, 0.38], [0.7, 0.38],
    [0.5, 0.5],
    [0.3, 0.62], [0.7, 0.62],
    [0.3, 0.85], [0.7, 0.85],
  ],
  10: [
    [0.3, 0.15], [0.7, 0.15],
    [0.5, 0.29],
    [0.3, 0.4], [0.7, 0.4],
    [0.3, 0.6], [0.7, 0.6],
    [0.5, 0.71],
    [0.3, 0.85], [0.7, 0.85],
  ],
};

/** Pips below this rotation are laid out as "upside down" (bottom half). */
function pipElement(x, y, glyph, size) {
  const span = document.createElement("span");
  span.className = "pip";
  span.textContent = glyph;
  span.style.left = `${x * 100}%`;
  span.style.top = `${y * 100}%`;
  span.style.fontSize = `${size}em`;
  // Pips in the lower half read upside-down on a real card.
  if (y > 0.62) span.classList.add("flip");
  return span;
}

/**
 * A full card face: corner rank + suit (top-left, and rotated bottom-right),
 * then counting pips / a portrait / a star for jokers.
 */
export function cardEl(card, opts = {}) {
  const el = opts.asDiv ? document.createElement("div") : document.createElement("button");
  if (!opts.asDiv) el.type = "button";
  el.className = "card";
  if (opts.mini) el.classList.add("small");
  const isJoker = card.rank === "JOKER";
  const glyph = SUIT_GLYPH[card.suit] ?? "";
  const red = !isJoker && (card.suit === "H" || card.suit === "D");
  if (red) el.classList.add("red");
  // The suit class lets the player's colour choice reach every glyph on the
  // card (corners, pips, portraits) in one place.
  if (!isJoker && card.suit) el.classList.add(`suit-${card.suit}`);
  if (isJoker || card.rank === "2") el.classList.add("wild");

  const face = document.createElement("span");
  face.className = "face";

  if (isJoker) {
    face.classList.add("joker");
    face.innerHTML = `<span class="rank">JOKER</span><span class="suit">★</span>`;
  } else {
    const corner = document.createElement("span");
    corner.className = "corner top";
    corner.innerHTML = `<span class="cr">${card.rank}</span><span class="cs">${glyph}</span>`;
    const cornerBack = corner.cloneNode(true);
    cornerBack.className = "corner top back";
    face.append(corner, cornerBack);

    const centre = document.createElement("span");
    centre.className = "centre-face";
    const rank = card.rank;
    if (rank === "A") {
      const ace = document.createElement("span");
      ace.className = "portrait ace";
      ace.textContent = glyph;
      centre.append(ace);
    } else if (rank === "K" || rank === "Q" || rank === "J") {
      const portrait = document.createElement("span");
      portrait.className = "portrait court";
      portrait.innerHTML = `<span class="court-rank">${rank}</span><span class="court-suit">${glyph}</span>`;
      centre.append(portrait);
    } else {
      const n = Number(rank);
      const layout = PIP_LAYOUT[n] ?? PIP_LAYOUT[1];
      const pipSize = n >= 9 ? 0.62 : n >= 7 ? 0.72 : 0.85;
      for (const [x, y] of layout) centre.append(pipElement(x, y, glyph, pipSize));
    }
    face.append(centre);
  }

  el.append(face);
  if (opts.selected) el.classList.add("selected");
  if (opts.dim) el.classList.add("dim");
  el.dataset.id = card.id;
  el.dataset.rank = card.rank;
  el.setAttribute("aria-label", opts.label ?? describe(card));
  if (opts.onClick) el.addEventListener("click", () => opts.onClick(card, el));
  return el;
}

export function describe(card) {
  if (card.rank === "JOKER") return "Joker";
  return `${card.rank} of ${({ S: "spades", H: "hearts", D: "diamonds", C: "clubs" })[card.suit]}`;
}

export function cardBack(count) {
  const el = document.createElement("div");
  el.className = "card-back";
  if (count !== undefined) {
    el.innerHTML = `<span>${count}</span>`;
  }
  return el;
}

export function rankText(rank) {
  return rank === "JOKER" ? "Joker" : rank;
}

/**
 * "aces", "queens", "sevens": a rank in prose. The same words the engine
 * uses in its refusals, so the table and the server say one thing.
 */
export { rankPlural } from "../shared/cards.js";

/** Name of a seat, or "Empty" for a free slot. */
export function seatName(view, seat) {
  return view.room.seats[seat]?.name ?? "Empty";
}
/** "5–9 ♥" for a run, or the single card it holds when it has one rank. */
export function runLabel(cards) {
  // The server keeps wilds in the holes they fill, end holes included, so a
  // leading or trailing wild makes the run one rank longer than its naturals.
  const isWild = (c) => c.rank === "2" || c.rank === "JOKER";
  const naturalIdx = cards
    .filter((c) => !isWild(c))
    .map((c) => RUN_RANK_ORDER.indexOf(c.rank))
    .filter((i) => i >= 0);
  if (naturalIdx.length === 0) return "";
  let low = Math.min(...naturalIdx);
  let high = Math.max(...naturalIdx);
  const firstWild = cards.findIndex(isWild);
  const lastWild = cards.length - 1 - [...cards].reverse().findIndex(isWild);
  if (firstWild === 0) low = Math.max(0, low - 1);
  // A wild at the top may be the king, never the ace: that is the ace's own.
  const kIndex = RUN_RANK_ORDER.indexOf("K");
  if (lastWild === cards.length - 1) high = Math.min(kIndex, high + 1);
  const lowRank = RUN_RANK_ORDER[low];
  const highRank = RUN_RANK_ORDER[high];
  const natural = cards.find((c) => c.rank !== "2" && c.rank !== "JOKER");
  const glyph = SUIT_GLYPH[natural?.suit] ?? "";
  return `${lowRank === highRank ? lowRank : `${lowRank}–${highRank}`}${glyph ? ` ${glyph}` : ""}`;
}

/** Run order: 3 through king, then the ace on top (see the engine's RUN_RANKS). */
export const RUN_RANK_ORDER = ["3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
