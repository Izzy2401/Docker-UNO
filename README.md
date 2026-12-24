# Docker-UNO

Self-hosted multiplayer **UNO** for the web — play with friends on phone, tablet, or PC. Rooms, customizable house rules, and DLC-style **packs** inspired by Ubisoft's UNO and Mattel's modern variants.

![Node](https://img.shields.io/badge/Node-22+-green) ![Docker](https://img.shields.io/badge/Docker-ready-blue)

## Features

- **Rooms** — share a 5-letter code; many simultaneous games on one server
- **Cross-device** — responsive UI for phones, tablets, and desktops
- **House rules** (combinable): Stacking, 7–0, Jump-In, Force Play, No Bluffing, Draw to Match, Skip n' Flip, Draw & Play
- **Deck packs** (one at a time):
  | Pack | Cards | Notes |
  |------|------:|-------|
  | Classic | 108 | Mattel rules, first to 500 |
  | UNO Flip! | 104 | Light/Dark double-sided deck |
  | All Wild! | 112 | Every card is wild |
  | Show 'Em No Mercy | 168 | Stacking, mercy at 25, Color Roulette… |
  | FLEX! | 112 | Power-card FLEX upgrades |
- **Additive packs** (layer on any deck): Party! Mania, 50th Anniversary, Rabbids, Just Dance, Rayman, Fenyx's Quest, Valhalla, Call of Yara
- **Cosmetic packs** (table themes): Winter, Brawlhalla, Shovel Knight, Entity's Realm
- **Gods of Olympus** blessing (Valhalla), chat, teams mode, turn timers, rematch

## Quick start (Docker)

```bash
docker compose up -d --build
# open http://localhost:3000
```

Or plain Docker:

```bash
docker build -t docker-uno .
docker run -d -p 3000:3000 --name docker-uno docker-uno
```

## Local development

```bash
npm install
npm start          # http://localhost:3000
npm test           # engine tests + fuzz
node test/smoke.js # end-to-end WebSocket smoke test
```

Environment variables:

| Var | Default | Description |
|-----|---------|-------------|
| `PORT` | `3000` | HTTP/WebSocket port |
| `HOST` | `0.0.0.0` | Bind address |
| `MAX_ROOMS` | `200` | Concurrent room cap |

## How to play

1. **Host** opens the site → *Create room* → shares the code  
2. **Friends** enter the code → *Join*  
3. Host picks deck pack(s), house rules, and target score → **Start**  
4. Tap cards to play; use the action bar for Draw / Pass / UNO / responses  

## Architecture

```
server/
  index.js          # HTTP + WebSocket gateway
  rooms.js          # Room manager (codes, lobby, settings, ticks)
  game/
    engine.js       # Rules engine (decks, turns, effects, scoring)
    cards.js        # Card model + deck builders
    packs.js        # Pack & house-rule catalogue, settings validation
public/             # Vanilla JS SPA (no build step)
test/               # Engine tests + WS smoke test
```

- **WS protocol**: JSON messages `{t: 'create'|'join'|'rejoin'|'settings'|'start'|'action'|'rematch'|'chat'|'leave'|'ping'}`  
- **Snapshots**: each client receives a per-player view (hand visible only to you)  
- **Rooms are in-memory** — restarting the container clears games; lobby settings persist only while the room lives  

## Pack research sources

Behaviour follows public rules for Mattel's *UNO Flip!*, *Show 'Em No Mercy*, *All Wild!*, *FLEX!*, *Party! Mania*, and Ubisoft UNO's house rules / DLC themes (Rabbids, Just Dance, Rayman, Assassin's Creed Valhalla/Fenyx/Yara, etc.).

## License

MIT — UNO is a trademark of Mattel; this is a fan-made self-hosted clone for personal use.
