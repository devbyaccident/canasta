# Canasta

A small, private Canasta game for 4 or 6 players, played on a phone. Two decks
with jokers, 11-card hands, game to 2000 points. Host a room, share the code,
pick your partner, and get a push notification when it is your turn.

- **4 players** — two teams of two
- **6 players** — three teams of two

## Run it

```sh
npm install
npm run build          # generate web/shared (browser ES modules from src/shared)
npm start              # http://localhost:3000
```

Environment variables:

| Variable       | Default                  | Notes                                            |
| -------------- | ------------------------ | ------------------------------------------------ |
| `PORT`         | `3000`                   | HTTP port                                        |
| `HOST`         | `0.0.0.0`                | Bind address                                     |
| `PUBLIC_URL`   | `http://localhost:PORT`  | Used for invite links and the push subject       |
| `DATA_DIR`     | `./data`                 | Room snapshots and VAPID keys                    |
| `WEB_ROOT`     | `./web`                  | Static files                                     |
| `PUSH_SUBJECT` | `mailto:canasta@<host>`  | VAPID contact (a real address is polite)         |

### Docker

```sh
docker compose up -d --build
```

The compose file publishes port `3000` and keeps state in the `canasta-data`
volume. Put Caddy (or any TLS proxy) in front — Web Push *requires* HTTPS apart
from `localhost`.

### Caddy

```caddy
canasta.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Caddy terminates TLS and proxies the WebSocket upgrade automatically.

## Notifications on phones

- **Android (Chrome)**: tap *Turn notifications* in the lobby and allow them.
- **iPhone / iPad (iOS 16.4+)**: Web Push only works after installing the app.
  In Safari tap *Share → Add to Home Screen*, then open Canasta from the Home
  Screen and tap *Turn notifications*.

The server generates a VAPID key pair on first start (`data/vapid.json`) and
sends a push to the current player whenever the turn passes to them while their
tab is closed. Expired subscriptions are dropped automatically.

## Rules

- Two decks including 4 jokers. 11 cards each; the top card of the stock starts
  the discard pile.
- **Values**: 8/9/10 = 10, 4/5/6/7/J/Q/K and black 3 = 5, aces 20, 2s 20,
  jokers 50, red 3s 100.
- **Wilds** are 2s and jokers. A meld must always hold **more natural cards than
  wilds**.
- **Red 3s** score 100 and are replaced from the stock with an extra draw (which
  can cascade).
- **Black 3s** cannot be melded; discarding one blocks the discard pile.
- **Discard pile**: anyone may take it on their turn as long as no black 3 is on
  top and the top card can be used with cards in hand or on their team's table.
- **You must meld before discarding** after drawing from the stock — unless the
  hand contains no legal meld at all.
- **Getting on the board**: the melds a team lays before opening must total 60
  points (90 from 1000, 120 from 1500) — lay two melds in one turn if needed.
  The first meld needs at least 3 naturals.
- **Canastas**: the team's first canasta scores 200, each further canasta 100,
  and a canasta with no wilds adds 100 (so a clean first canasta is 300).
- **Going out** (playing your last card) adds 100 and needs at least one canasta
  on the team's table. The round also ends when the stock runs out.
- **Scoring** happens at the end of the round: the cards on each team's table
  are counted and the cards still in every hand are subtracted. A red 3 left in
  hand costs 100.
- **Drawing**: one card at the start of a turn (stock or, when allowed, the
  pile), plus one replacement for each red 3 turned up. Playing cards from your
  hand never draws.
- **Stealing wilds**: a 2 or joker sitting in a meld that is not yet a canasta
  can be swapped out, on your turn, for a natural card of that meld's rank from
  your hand. Anyone may do it, on their own team's table or the opponents'.
  The wild comes into your hand.
- The game ends when a team reaches **2000** points.
- Holding only your last card before the team has a canasta? The turn passes
  instead of leaving the player stuck.

The numbers above are the defaults. The host can change them per room:

| Setting | Default | Range |
|---|---|---|
| Game target | 2000 | 500–10000 |
| Cards per hand | 11 | 7–15 |
| Opens at (under 1000 / 1000–1499 / 1500+) | 60 / 90 / 120 | 10–200 / 30–300 / 50–400 |
| Clean bonus / first canasta / further canasta | 100 / 200 / 100 | 0–1000 |
| Red three | 100 | 0–500 |
| Double red threes for a team with all four | off | switch |
| Going out | 100 | 0–500 |
| Naturals per meld | 3 | 2–5 |
| Meld size cap | 12 | 7–15 |
| Canasta size | 7 | 5–9 |

Card values and the black-3 pile block are fixed. Your choices are remembered
in the browser ("Remember these as my defaults"), and the host can still edit
them in the lobby until the cards are dealt. Everyone in the room sees the
room's rules in the lobby and in the in-game help sheet.

### Testing with bots

Every empty seat in the lobby has an **Add bot** button (host only), and the
moment a real player joins that seat the button is replaced by their name. Bots
play simply: draw, meld when they can, discard. Tapping a bot row makes it your
partner straight away, since a bot never picks anyone back.

Next to **Add bot** the host also has **Pair players**: tap the button, then tap
two seats to make them partners, whether they are people or bots. Tap an
existing pair the same way to unpair them. It works alongside the normal hidden
draft — anyone who found a partner themselves keeps it.

You can start as soon as 2 people are seated: **Start with bots** fills any
remaining seats, and the Start button says **Add bots to fill the table** while
seats are empty.

## Development

```sh
npm test          # engine + room tests (node:test)
npm run typecheck # tsc --noEmit
npm run check     # browser-parity sweep, bot audit, 26-game simulation
npm run dev       # server with reload-free TS stripping
```

Layout:

```
src/shared/    pure rules engine, types, protocol, views (shared with browser)
src/server/    HTTP + WebSocket server, rooms, persistence, push
web/           static client (lobby, table, service worker, manifest)
scripts/       build-web.mjs turns src/shared into browser ES modules
scripts/check/ browser parity, bot audit and game simulation
```

Rooms are persisted as JSON snapshots after every action, so a restart keeps
games intact. A seat is reserved for five minutes after a disconnect; the client
stores its seat token so a refresh resumes the same hand. The socket pings every
25 seconds, reconnects by itself after a minute of silence or when the tab comes
back to the foreground, and resumes the seat on every reconnect.

## Playing on a phone

The table is built for a phone first: 44px touch targets, safe-area padding for
notched screens, and layouts checked down to 320px. Cards can be reorganised by
dragging (the order is remembered per room, and **Sort** restores the default),
and a card can be dragged straight onto a meld, onto a wild to swap it, or onto
the discard pile. Dragging uses pointer events, so it behaves the same on Chrome,
Firefox, desktop and touch.

Tapping **Best move** shows the exact move and asks before playing it. The
discard pile is tappable for everyone: it lists the cards still there, or who
took it.