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

### Cloudflare Tunnel

A [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
gives the game a public `https://` address without a port forward or a
certificate of your own — which matters because Web Push only works over HTTPS.
Keep the server on `127.0.0.1` and let `cloudflared` be the only way in.

1. Install `cloudflared` and log in to the Cloudflare account that owns your
   domain:

   ```sh
   cloudflared tunnel login
   ```

2. Create the tunnel (the output contains the UUID you need next):

   ```sh
   cloudflared tunnel create canasta
   ```

3. Point a host name at it:

   ```sh
   cloudflared tunnel route dns canasta canasta.example.com
   ```

4. Copy [`cloudflared/config.yml.example`](cloudflared/config.yml.example) to
   `cloudflared/config.yml` and replace the tunnel UUID and host name.

5. Start the game with the public address, then the tunnel:

   ```sh
   PUBLIC_URL=https://canasta.example.com HOST=127.0.0.1 npm start
   cloudflared tunnel --config cloudflared/config.yml run
   ```

`PUBLIC_URL` is what invite links and push notifications use, so it must be the
tunnel's host name. `HOST=127.0.0.1` keeps the room private to the machine
running the tunnel instead of exposing port 3000 on the local network.

To keep both running, install the tunnel as a service so it starts with the
machine:

```sh
cloudflared service install
```

(On a machine without systemd, run `cloudflared tunnel --config … run` under
whatever supervisor you already use.)

The example config also sends the public host name as the `Host` header, so the
server sees the same origin the browser used. If you put another proxy or access
policy in front of the tunnel, set `PUBLIC_URL` to whatever address players
actually type into their phones.

## Notifications on phones

- **Android (Chrome)**: tap *Turn notifications* in the lobby and allow them.
- **iPhone / iPad (iOS 16.4+)**: Web Push only works after installing the app.
  In Safari tap *Share → Add to Home Screen*, then open Canasta from the Home
  Screen and tap *Turn notifications*.

The server generates a VAPID key pair on first start (`data/vapid.json`) and
sends a push to the current player whenever the turn passes to them while their
tab is closed. Expired subscriptions are dropped automatically.

## Rules

This variant is informally called **Polish Canasta**. House rules under that
name differ from one table to the next, so the numbers below are this game's
defaults, not a single official standard.

- Two decks including 4 jokers (2–4 decks per room). 11 cards each; the top
  card of the stock starts the discard pile.
- **Values**: 4–10 are worth their number (an 8 is 8), J/Q/K = 10, aces and
  2s = 20, red 3s = 100, jokers = 50, black 3s = 3.
- **A play** is a set or a run. You may play either at any time.
- **Sets** are three or more cards of one rank. **Wilds** are 2s and jokers; they
  stand in for any card. A play is **three or more cards**, and the only wild rule
  is that it holds **more natural cards than wilds** — so two aces and a 2 is a
  legal play (there is no separate count of naturals).
- **Runs**: three or more cards of one suit in order, from 3 up to the king. A
  wild may sit anywhere — a gap in the middle or either end — so K-Joker-J is a
  legal run of J–K. When a run is played its wilds are told which card they stand
  for, so Q-J-Joker can read as 10-J-Q or J-Q-K. A run grows at either end, or
  into a hole a wild left inside it (add the Q to K-Joker-J). The **ace** may
  sit on top of the king (10-J-Q-K-A), and only there — it never joins lower down,
  because below the 3 it would be next to a wild 2 and A-2-3-4-5 could be read
  either way. A wild may not stand in for the ace or the 2. A run of canasta
  size is a canasta like any other, and a wild in a run is taken by the card it
  stands for, in that suit.
- **Plays in a turn**: play as many as you like; the table shows a running total
  against the opening minimum, so several small plays can open together.
- **The discard pile** starts on a natural card: a 2 or joker dealt to it is
  shuffled back into the stock.
- **Red 3s** are played on their own, not in a set or a run. They are not swept
  away on the deal: a red 3 stays in your hand until it is your turn and your
  team is on the board. Tap it to play it — 100 for the team and a replacement
  drawn from the stock straight away — and it sits on your team's row for the
  rest of the round. Its 100 goes to the score at once and **never counts
  towards the opening total**. A red 3 on top of the pile can be taken by playing
  it, once your team is on the board, and the rest of the pile comes with it. One
  still in hand at the end costs 100.
- **Threes never join a set or a run**: no play holds a red 3 or a black 3. A
  black 3 is only ever discarded, and it blocks the pile while it sits on top.
- **Discard pile**: anyone may take it on their turn as long as no black 3 is on
  top and the top card can be used with cards in hand (one card of its rank is
  enough) or on their team's table.
- **The discard ends your turn** whenever you are done playing: playing is always
  optional. The one exception is your last card, which you can only discard when
  your team has a canasta (that is how you go out).
- **Getting on the board**: the cards a team plays in one turn must total the
  opening minimum for its score — **60 points under 1000, 90 from 1000, 120
  from 1500** — and those cards are all played together in that turn. A single
  play may be the whole opening. Red 3s never count towards it.
- **Canastas**: the team's first canasta scores 200, each further canasta 100,
  and a canasta with no wilds adds 100 (so a clean first canasta is 300).
- **Going out** (playing your last card) adds 100 and needs at least one canasta
  on the team's table. The round also ends when the stock runs out.
- **Scoring** happens at the end of the round: the cards on each team's table
  are counted and the cards still in every hand are subtracted. A red 3 left in
  hand costs 100.
- **Drawing**: one card at the start of a turn, from the stock or (when
  allowed) the pile. The only extra draws are the replacement you get for
  playing a red 3. Playing cards from your hand never draws.
- **Stealing wilds**: a 2 or joker sitting in a play that is not yet a canasta
  can be swapped out, on your turn, for the natural card it stands for — a card
  of that play's rank, or, in a run, the card of the gap it fills, in the run's
  suit. Anyone may do it, on their own team's table or the opponents'. The wild
  comes into your hand.
- The game ends when a team reaches **2000** points.
- Holding only your last card before the team has a canasta? The turn passes
  instead of leaving the player stuck.

The numbers above are the defaults. The host can change them per room:

| Setting | Default | Range |
|---|---|---|
| Game target | 2000 | 500–10000 |
| Decks (each with 2 jokers) | 2 | 2–4 |
| Cards per hand | 11 | 7–15 |
| Opens at (under 1000 / 1000–1499 / 1500+) | 60 / 90 / 120 | 10–200 / 30–300 / 50–400 |
| Clean bonus / first canasta / further canasta | 100 / 200 / 100 | 0–1000 |
| Red three | 100 | 0–500 |
| Double red threes for a team with all four | off | switch |
| Hide names at the table | off | switch |
| Going out | 100 | 0–500 |
| Naturals per play | 3 | 2–5 |
| Play size cap | 12 | 7–15 |
| Canasta size | 7 | 5–9 |

Card values and the black-3 pile block are fixed. Your choices are remembered
in the browser ("Remember these as my defaults"), and the host can still edit
them in the lobby until the cards are dealt. Everyone in the room sees the
room's rules in the lobby and in the in-game help sheet: the **Rules** button in
the table bar opens a one-screen summary of a turn, and **?** opens the full
rules and scoring. New players see the short sheet once.

**Game log**: the **Log** button in the table bar opens every event of the game
so far, grouped by round and oldest first. It keeps the last 200 events.

**Hide names** is a room setting, off by default. The lobby always shows real
names so players can find and pair with each other; once the cards are dealt,
every other player appears as their seat label (*Player A*, *Player B*, …) at the
table and in the log, while you still see your own name.

**Best move** is a hint, not a rule. Turn it on under *My preferences* on the
start page and a **Best move** button appears on your turn; it suggests the
whole turn (the plays *and* the final discard) and always asks before playing.

### Testing with bots

Every empty seat in the lobby has an **Add bot** button (host only), and the
moment a real player joins that seat the button is replaced by their name. Bots
play simply: draw, play cards when they can, discard. Tapping a bot row makes it your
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
and a card can be dragged straight onto a play, onto a wild to swap it, or onto
the discard pile. Dragging uses pointer events, so it behaves the same on Chrome,
Firefox, desktop and touch.

Tapping **Best move** shows the exact move and asks before playing it. The
discard pile is tappable for everyone: it lists the cards still there, or who
took it.