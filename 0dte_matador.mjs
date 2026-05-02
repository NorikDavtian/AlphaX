#!/usr/bin/env node
// 0dte_matador.mjs
//
// Polls @_0DTE on X, parses options entry alerts via Claude Haiku 4.5,
// forwards valid signals to Matador's webhook (v4.0.0 schema).
//
// Run from cron every 60s on weekdays (the script also self-guards):
//   * 9-16 * * 1-5  /usr/bin/env node /path/to/0dte_matador.mjs >> /var/log/0dte.log 2>&1
//
// Or as a long-lived process:
//   while true; do node 0dte_matador.mjs; sleep 60; done
//
// Requires Node 18+ (uses native fetch).
//
// Env vars:
//   X_USER_ID            numeric user ID for @_0DTE (one-time lookup)
//   X_BEARER             X API Bearer token
//   ANTHROPIC_API_KEY    Anthropic API key
//   MATADOR_URL          full webhook URL (e.g. https://app.mtadr.com/webhook/<id>)
//   STATE_FILE           path to JSON state file (default: ./0dte_state.json)
//   CONFIDENCE_FLOOR     min confidence to fire (default: 0.7)
//   ALGO_NAME            value for v4 `algo` field (default: 0DTE_TWITTER)
//   DRY_RUN              if "1", log what would be sent but skip the POST

import fs from 'node:fs/promises';

const {
  X_USER_ID,
  X_BEARER,
  ANTHROPIC_API_KEY,
  MATADOR_URL,
  STATE_FILE = './0dte_state.json',
  CONFIDENCE_FLOOR = '0.7',
  ALGO_NAME = '0DTE_TWITTER',
  DRY_RUN = '0',
} = process.env;

const CONF_FLOOR = parseFloat(CONFIDENCE_FLOOR);
const DRY = DRY_RUN === '1';

for (const k of ['X_USER_ID', 'X_BEARER', 'ANTHROPIC_API_KEY', 'MATADOR_URL']) {
  if (!process.env[k]) { console.error(`missing env: ${k}`); process.exit(2); }
}

const SYSTEM_PROMPT = `You parse tweets from @_0DTE into structured 0DTE options entry alerts.

This account posts THREE types of content. Only #1 is actionable:

1. LIVE ENTRY ALERT — single ticker/strike/side/entry-price, posted in real time.
   Examples:
     "$SPY 525p 0.36"
     "Buying $SPY 6850c @ 1.20"
     "$QQQ 480c .85"
   → Parse, action=OPEN.

2. EXIT ALERT — closing a previously-opened position.
   Examples:
     "Out of $SPY 525p @ 2.10"
     "Closing $QQQ 480c"
   → Parse, action=CLOSE.

3. RECAP — past trades with TWO+ prices and/or a % gain.
   Examples:
     "8/7 Recap $SPY 525p 0.36 7.00 1,844%+"
     "$SPY 523p 0.45 → 5.00 +1,011%"
   → all-null, confidence 0, reason="recap".

4. ENGAGEMENT BAIT / COMMENTARY — promo, hype, brags, market commentary.
   Examples:
     "RT this tweet for a $SPY 100%+ GAINER tomorrow!"
     "Drop a 🟢 if you're ready"
     "GM traders"
   → all-null, confidence 0, reason="non-signal".

OUTPUT: one JSON object only. No prose, no markdown, no fences.

SCHEMA:
{
  "side":        "CALL" | "PUT" | null,
  "symbol":      string | null,
  "strike":      number | null,
  "expiry":      "YYYY-MM-DD",
  "action":      "OPEN" | "CLOSE" | null,
  "entry_price": number | null,
  "confidence":  number,
  "reason":      string
}

RULES:
- "525p" / "525P" → strike 525 + PUT.  "525c" / "525C" → strike 525 + CALL.
- TWO+ prices in a single post (e.g. "0.36 7.00") → RECAP.
- "%+" / "%-" / "Recap" / "ALERTED" / "→" / "ran" / "hit" → RECAP.
- "RT" / "retweet" / "drop a" / "this tweet for" → BAIT.
- "Out of" / "Closing" / "Selling" / "Took profit" → action=CLOSE.
- expiry = today's date (provided in user message) for any entry.
- confidence >= 0.85 ONLY when side, symbol, strike, AND a single entry price are present.
- Symbols other than SPY / QQQ / SPX / IWM → cap confidence at 0.7.`;

function isMarketHours() {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date()).map(x => [x.type, x.value]));
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  const minutes = parseInt(p.hour, 10) * 60 + parseInt(p.minute, 10);
  return minutes >= 565 && minutes <= 975; // 9:25 AM – 4:15 PM ET
}

function todayET() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

async function loadState() {
  try { return JSON.parse(await fs.readFile(STATE_FILE, 'utf8')); }
  catch { return {}; }
}

async function saveState(s) {
  await fs.writeFile(STATE_FILE, JSON.stringify(s, null, 2));
}

async function fetchTweets(sinceId) {
  const url = new URL(`https://api.x.com/2/users/${X_USER_ID}/tweets`);
  url.searchParams.set('max_results', '10');
  url.searchParams.set('tweet.fields', 'created_at,id,text');
  url.searchParams.set('exclude', 'retweets,replies');
  if (sinceId) url.searchParams.set('since_id', sinceId);

  const res = await fetch(url, { headers: { Authorization: `Bearer ${X_BEARER}` } });
  if (!res.ok) throw new Error(`X ${res.status}: ${await res.text()}`);
  return (await res.json()).data || [];
}

async function parseTweet(text, today) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5',
      max_tokens: 256,
      temperature: 0,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: `Today is ${today}.\n\nTweet: ${text}` }],
    }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${await res.text()}`);
  const body = await res.json();
  const block = body.content?.find(c => c.type === 'text');
  if (!block) return null;
  try { return JSON.parse(block.text); }
  catch { console.error('bad JSON from Claude:', block.text); return null; }
}

function isValidSignal(p) {
  return p
    && p.side
    && p.symbol
    && p.strike != null
    && p.entry_price != null
    && (p.confidence ?? 0) >= CONF_FLOOR;
}

function buildPayload(parsed, tweet) {
  const event = parsed.action === 'CLOSE' ? 'exit' : 'entry';
  const action = parsed.action === 'CLOSE' ? 'sell' : 'buy';
  const shortUrl = `x.com/_0DTE/status/${tweet.id}`;
  const tweetClean = tweet.text.replace(/\s+/g, ' ').trim();
  const comment = `${parsed.side} ${parsed.strike} exp ${parsed.expiry} (conf ${parsed.confidence}) | ${shortUrl} | ${tweetClean}`;
  return {
    version: '4.0.0',
    algo: ALGO_NAME,
    ticker: parsed.symbol,
    timeframe: '0',
    strategy: parsed.side, // "CALL" or "PUT"
    event,
    action,
    price: String(parsed.entry_price),
    volume: '0',
    stop: '0',
    atr: '0',
    bar_time: String(new Date(tweet.created_at).getTime()),
    comment,
  };
}

async function sendMatador(payload) {
  if (DRY) { console.log('[DRY] would POST:', JSON.stringify(payload)); return; }
  const res = await fetch(MATADOR_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Matador ${res.status}: ${await res.text()}`);
}

async function main() {
  if (!isMarketHours()) return;

  const state = await loadState();
  const tweets = await fetchTweets(state.sinceId);
  if (tweets.length === 0) return;

  // Process oldest → newest so a mid-loop crash doesn't skip earlier alerts on retry
  tweets.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  const today = todayET();

  for (const tweet of tweets) {
    try {
      const parsed = await parseTweet(tweet.text, today);
      if (!parsed) {
        console.log(`SKIP ${tweet.id}: parse failed`);
      } else if (!isValidSignal(parsed)) {
        console.log(`SKIP ${tweet.id}: ${parsed.reason || 'low conf'} (conf=${parsed.confidence})`);
      } else {
        await sendMatador(buildPayload(parsed, tweet));
        console.log(`SENT ${tweet.id}: ${parsed.side} ${parsed.symbol} ${parsed.strike} @ ${parsed.entry_price}`);
      }
    } catch (err) {
      console.error(`ERR  ${tweet.id}:`, err.message);
    }
    // Persist sinceId after every iteration so a crash never causes duplicate sends
    state.sinceId = tweet.id;
    await saveState(state);
  }
}

main().catch(err => { console.error('FATAL:', err); process.exit(1); });
