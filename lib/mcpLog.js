// MCP traffic + usage monitoring.
//
// Two outputs, both best-effort (monitoring must never break a request):
//   1. One JSON line per event on stdout (`fly logs | grep '"tag":"mcp"'`).
//      Good for live tailing and debugging; Fly keeps logs only briefly.
//   2. Daily counters in Redis, kept 90 days, for trends:
//        mcp_stats:<YYYY-MM-DD>        HASH  counter name -> count
//        mcp_stats_users:<YYYY-MM-DD>  HyperLogLog of user hashes (unique users)
//      Read them at GET /mcp/stats (admins only, see routes/mcp.js).
//   3. Google Analytics 4 events (same property as the website), sent
//      server-side through the Measurement Protocol because MCP clients run
//      no browser JavaScript. Off unless GA_API_SECRET is set. Events:
//      mcp_connect, mcp_tool_call, mcp_token_created, mcp_token_revoked.
//      Only successfully authenticated activity is sent, so junk traffic
//      cannot flood the GA property (failed auth stays in logs + Redis).
//
// Privacy: never log token secrets, token names, emails, or tool arguments
// (agenda content). Users appear as a 12-char SHA-256 prefix of their email;
// tokens as the same 12-char id the tokens page shows.
//
// Counter names come from fixed lists or are sanitized, so a client cannot
// grow the hash without bound by inventing method/tool/client names.

const crypto = require('crypto');

const STATS_TTL_SECONDS = 90 * 24 * 60 * 60;
const KNOWN_METHODS = new Set([
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
  'tools/call',
  'resources/list',
  'prompts/list'
]);
const MAX_CLIENT_NAME_CHARS = 40;

function statsKey(day) {
  return `mcp_stats:${day}`;
}

function usersKey(day) {
  return `mcp_stats_users:${day}`;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function userHash(email) {
  return crypto.createHash('sha256').update(String(email || '').toLowerCase()).digest('hex').slice(0, 12);
}

// Safe short label from client-supplied text (client name, user agent).
function cleanLabel(value, max) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max);
}

function methodCounter(method) {
  return `method:${KNOWN_METHODS.has(method) ? method : 'other'}`;
}

// Pull the monitoring-relevant bits out of a JSON-RPC body (single message
// or batch). Never returns tool arguments.
function summarizeRpc(body) {
  const messages = (Array.isArray(body) ? body : [body]).slice(0, 20);
  const methods = [];
  const tools = [];
  let clientName = '';
  let clientVersion = '';
  for (const msg of messages) {
    if (!msg || typeof msg.method !== 'string') continue;
    methods.push(msg.method.slice(0, 64));
    const params = msg.params || {};
    if (msg.method === 'tools/call' && typeof params.name === 'string') {
      tools.push(params.name.slice(0, 64));
    }
    if (msg.method === 'initialize' && params.clientInfo) {
      clientName = cleanLabel(params.clientInfo.name, MAX_CLIENT_NAME_CHARS);
      clientVersion = cleanLabel(params.clientInfo.version, 20);
    }
  }
  return { methods, tools, clientName, clientVersion };
}

function logEvent(event, fields) {
  try {
    console.log(JSON.stringify({ ts: new Date().toISOString(), tag: 'mcp', event, ...fields }));
  } catch {
    // never let logging throw
  }
}

// Increment today's counters; optionally count a user toward unique users.
// Fire-and-forget: callers do not await and failures are swallowed.
function bump(client, counters, email) {
  try {
    const day = today();
    const multi = client.multi();
    for (const name of counters) multi.hIncrBy(statsKey(day), name, 1);
    multi.expire(statsKey(day), STATS_TTL_SECONDS);
    if (email) {
      multi.pfAdd(usersKey(day), userHash(email));
      multi.expire(usersKey(day), STATS_TTL_SECONDS);
    }
    Promise.resolve(multi.exec()).catch(() => {});
  } catch {
    // stats are best-effort
  }
}

// Send events to GA4. `email` becomes a pseudonymous client_id (hash), so GA
// can count distinct MCP users without ever receiving an address.
// Fire-and-forget, 3s timeout, failures swallowed.
const GA_MEASUREMENT_ID = process.env.GA_MEASUREMENT_ID || 'G-Y3J1YKM9S6';
function sendGa(email, events) {
  try {
    const secret = process.env.GA_API_SECRET;
    if (!secret || !email || !events || events.length === 0) return;
    const url = 'https://www.google-analytics.com/mp/collect'
      + `?measurement_id=${encodeURIComponent(GA_MEASUREMENT_ID)}&api_secret=${encodeURIComponent(secret)}`;
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: `mcp.${userHash(email)}`,
        events: events.slice(0, 25).map(e => ({
          name: e.name,
          // engagement_time_msec makes the user count as active in GA reports.
          params: { ...e.params, engagement_time_msec: 1 }
        }))
      }),
      signal: AbortSignal.timeout(3000)
    }).catch(() => {});
  } catch {
    // analytics are best-effort
  }
}

// Last `days` days of counters, newest first. Days with no traffic are
// returned with empty counters so gaps are visible.
async function readStats(client, days) {
  const count = Math.min(Math.max(parseInt(days, 10) || 30, 1), 90);
  const out = [];
  for (let i = 0; i < count; i++) {
    const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    const raw = await client.hGetAll(statsKey(day));
    const counters = {};
    for (const [name, value] of Object.entries(raw || {})) counters[name] = Number(value);
    out.push({ day, unique_users: await client.pfCount(usersKey(day)), counters });
  }
  return out;
}

module.exports = { logEvent, bump, sendGa, readStats, summarizeRpc, methodCounter, userHash, cleanLabel };
