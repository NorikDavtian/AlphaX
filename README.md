# 0dte Alpha Alert Extractor

## What it does

Polls `@_0DTE` on X every 60 seconds, parses any options entry alerts with Claude Haiku 4.5, and forwards valid signals to a Matador webhook in v4.0.0 schema. Recap posts and engagement bait are filtered out; only live entry/exit alerts above the confidence floor are forwarded.

## Setup

1. Copy `.env.example` to `.env`:
   ```
   cp .env.example .env
   ```
2. Fill in the four required values: `X_USER_ID`, `X_BEARER`, `ANTHROPIC_API_KEY`, `MATADOR_URL`.
3. Leave `DRY_RUN=1` for the first week so signals are logged but never POSTed to Matador.

## Get @_0DTE's user ID (one-time)

```
curl -H "Authorization: Bearer $X_BEARER" \
  "https://api.x.com/2/users/by/username/_0DTE" | jq .data.id
```

Paste the returned numeric ID into `X_USER_ID` in `.env`.

## Run dry

```
npm run dry
```

This logs what *would* be sent to Matador without actually sending.

## Run live

Edit `.env` and set `DRY_RUN=0`, then:

```
npm start
```

## Cron (Mac/Linux)

The script self-guards against off-hours, so a minute-by-minute cron is fine:

```
* 9-16 * * 1-5 cd /Users/<you>/code/0dte-matador && /usr/bin/env node 0dte_matador.mjs >> 0dte.log 2>&1
```

## Docker

Build and run:

```
docker compose up -d --build
```

State is persisted to `./data/0dte_state.json` on the host so restarts don't replay tweets. Logs:

```
docker compose logs -f
```

Stop:

```
docker compose down
```

### Deploy to a DigitalOcean droplet

1. Create an Ubuntu droplet, SSH in, install Docker:
   ```
   curl -fsSL https://get.docker.com | sh
   ```
2. Copy the project up (or `git clone` it):
   ```
   scp -r ~/code/0dte-matador root@<droplet-ip>:/opt/
   ```
3. On the droplet, fill in `/opt/0dte-matador/.env` with real values.
4. Start:
   ```
   cd /opt/0dte-matador && docker compose up -d --build
   ```
   `restart: unless-stopped` will bring it back across reboots.

## Tunables

- `CONFIDENCE_FLOOR` — minimum Claude confidence to forward a signal (default `0.7`).
- `ALGO_NAME` — value sent in the v4 `algo` field (default `0DTE_TWITTER`).
