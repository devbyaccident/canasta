// Card rendering and shared bits of the table UI.

const SUIT_GLYPH = { S: "♠", H: "♥", D: "♦", C: "♣" };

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

export function cardEl(card, opts = {}) {
  const el = document.createElement("button");
  el.type = "button";
  el.className = "card";
  const red = card.rank !== "JOKER" && (card.suit === "H" || card.suit === "D");
  if (card.rank === "JOKER") {
    el.classList.add("joker");
    el.innerHTML = `<span class="rank">JOKER</span><span class="suit">★</span>`;
  } else {
    if (red) el.classList.add("red");
    const glyph = SUIT_GLYPH[card.suit] ?? "";
    el.innerHTML = `<span class="corner">${card.rank}<br>${glyph}</span><span class="pip">${glyph}</span>`;
  }
  if (opts.selected) el.classList.add("selected");
  if (opts.dim) el.classList.add("dim");
  el.dataset.id = card.id;
  el.setAttribute("aria-label", describe(card));
  el.dataset.rank = card.rank;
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

/** Name of a seat, or "Empty" for a free slot. */
export function seatName(view, seat) {
  return view.room.seats[seat]?.name ?? "Empty";
}