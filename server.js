/**
 * Elnour Home — Messenger chatbot server
 * =======================================
 * The bot where Muse (the personal assistant) replies to the Facebook
 * Page's customers. The brain is Muse, NOT this server.
 *
 * How it works:
 *   1. A customer messages the Elnour Home Page on Messenger.
 *   2. Meta POSTs the message to /webhook. This server only queues it
 *      with status "pending".
 *   3. A lightweight watcher polls GET /api/has-pending every ~30s and
 *      wakes Muse the moment a message is waiting; Muse then fetches
 *      GET /api/pending, writes ONE combined reply per customer
 *      (covering everything they sent), and calls POST /api/reply —
 *      so the customer gets an answer in about a minute, not after
 *      a scheduled check.
 *   4. This server sends the reply to the customer via the Graph API.
 *      POST /api/send also lets Muse send a NEW message to a customer
 *      (a follow-up Ahmad approved) straight to their PSID — no pending
 *      message needed — within Meta's 24-hour messaging window.
 *      POST /api/send-image does the same for a PHOTO: Muse fetches the
 *      design images from the catalog with fetch-catalog-images.js and
 *      sends them as image attachments — the catalog link itself is
 *      never sent to a customer.
 *
 * Storage: the inbox lives in Upstash Redis (free tier) when
 * UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN are set — Render's
 * filesystem is ephemeral and every deploy used to wipe data/inbox.json
 * together with pending customer messages. Without those vars it falls
 * back to the local file (same behaviour as before). Ahmad's replies
 * (for learning) live under the same pattern in `elnour:human-replies`
 * / data/human-replies.json.
 *
 * One combined reply per customer: POST /api/reply marks ALL pending
 * messages from the same sender as answered, and POST /api/mark-human
 * marks them all needs_human — so a customer who sends several
 * messages in a row gets one human-sounding reply, not one reply
 * per message.
 *
 * Flagged threads stay readable: GET /api/needs-human lists every
 * customer whose messages were marked needs_human (with PSID), so
 * Muse can read the full thread (GET /api/thread/:psid) and send an
 * approved reply (POST /api/send) instead of the thread going
 * invisible the moment it is flagged.
 *
 * Learning from Ahmad: Meta also POSTs message echoes — the messages
 * the Page itself sent, i.e. Ahmad's own replies to customers. The
 * webhook used to drop them; now it stores each echo (status
 * "unlearned", with the customer's recent messages as context) in
 * `elnour:human-replies`. A watcher wakes Muse when unlearned replies
 * exist; Muse extracts ONLY facts Ahmad explicitly stated, appends
 * them to knowledge.md under "Learned from Ahmad's replies", and calls
 * POST /api/mark-learned. Facts that conflict with existing knowledge
 * are never overwritten — they are flagged for Ahmad instead. No LLM
 * runs on this server; the learning worker is Muse, same as replies.
 *
 * Full conversation context: every message of each customer's thread
 * (their messages, the bot's replies, and Ahmad's replies) is stored
 * under `elnour:thread:<psid>` (Redis) / data/threads/<psid>.json
 * (file fallback), capped at the last 50 messages. The reply worker
 * reads the whole thread before drafting (GET /api/thread/:psid, or
 * the `threads` map in GET /api/pending), so a one-word reply like
 * "القاهرة" is understood from what was asked earlier in the thread
 * instead of being flagged needs_human for lack of context. Threads
 * only accumulate from the deploy that introduced them; a thread's
 * first read is seeded from the inbox / human-replies / outbox stores
 * so recent history is not lost.
 *
 * Run:  npm install && npm start   (Node 18+)
 * Env:  see .env.example — never commit real tokens.
 */

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
require('dotenv').config(); // loads .env on Contabo/PM2 (Render sets real env vars, which dotenv never overrides)

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || '';
const PAGE_ACCESS_TOKEN = process.env.PAGE_ACCESS_TOKEN || '';
const MUSE_API_KEY = process.env.MUSE_API_KEY || '';
const APP_SECRET = process.env.APP_SECRET || '';

// Only the Elnour Home Page feeds this bot. The «سيستم» app also has the
// 24seven limousine Page subscribed; its messages must never be queued
// (or answered with Elnour knowledge) here.
const ELNOUR_PAGE_ID = '1279778485472651';
const SEVENSEVEN_PAGE_ID = '101903822442322';
const ATTRIBUTION_KEY = '24seven:attribution-events';
const SYSTEM_USER_TOKEN = process.env.META_SYSTEM_USER_TOKEN_24SEVEN || '';

// Upstash Redis REST credentials (free tier). When both are set, the inbox
// is stored in Redis and survives redeploys.
const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const INBOX_KEY = 'elnour:inbox';
const HUMAN_REPLIES_KEY = 'elnour:human-replies';
const THREAD_KEY_PREFIX = 'elnour:thread:';
const THREAD_MAX = 50; // keep only the last 50 messages per thread
const useRedis = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

const DATA_DIR = path.join(__dirname, 'data');
const INBOX_FILE = path.join(DATA_DIR, 'inbox.json');
const HUMAN_REPLIES_FILE = path.join(DATA_DIR, 'human-replies.json');
const THREADS_DIR = path.join(DATA_DIR, 'threads');
const OUTBOX_FILE = path.join(DATA_DIR, 'outbox.json');
const ATTRIBUTION_FILE = path.join(DATA_DIR, 'attribution-events.json');
// Shadow Mode (Ahmad 2026-12-28): raw capture of EVERY 24Seven Page /
// Instagram / WhatsApp webhook event, record-only, so ad-source capture
// can be audited against what Meta actually delivered (messaging vs
// standby vs other entry arrays) without changing any reply behaviour.
const SHADOW_KEY = '24seven:shadow-raw-events';
const SHADOW_DEDUPE_KEY = '24seven:shadow-raw-dedupe';
const SHADOW_MAX = 50000;
const SHADOW_FILE = path.join(DATA_DIR, 'shadow-raw-events.json');
const SHADOW_DEDUPE_FILE = path.join(DATA_DIR, 'shadow-raw-dedupe.json');

// ---------------------------------------------------------------------------
// Inbox storage — Redis (persistent) when configured, local file otherwise.
// ---------------------------------------------------------------------------
function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(file, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

async function redisCommand(...args) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(UPSTASH_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${UPSTASH_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`upstash http ${res.status}`);
    const data = await res.json();
    if (data.error) throw new Error(`upstash: ${data.error}`);
    return data.result ?? null;
  } finally {
    clearTimeout(timeout);
  }
}

async function loadInbox() {
  if (useRedis) {
    try {
      const raw = await redisCommand('GET', INBOX_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (err) {
      console.error('Redis load failed, falling back to file:', err.message);
    }
  }
  return loadJson(INBOX_FILE, []);
}

async function saveInbox(messages) {
  if (useRedis) {
    try {
      await redisCommand('SET', INBOX_KEY, JSON.stringify(messages));
      return;
    } catch (err) {
      console.error('Redis save failed, falling back to file:', err.message);
    }
  }
  saveJson(INBOX_FILE, messages);
}

// ---------------------------------------------------------------------------
// Human-replies store — same Redis/file pattern as the inbox, under its
// own key/file so learning never interferes with pending messages.
// ---------------------------------------------------------------------------
async function loadHumanReplies() {
  if (useRedis) {
    try {
      const raw = await redisCommand('GET', HUMAN_REPLIES_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (err) {
      console.error('Redis load failed, falling back to file:', err.message);
    }
  }
  return loadJson(HUMAN_REPLIES_FILE, []);
}

async function saveHumanReplies(replies) {
  if (useRedis) {
    try {
      await redisCommand('SET', HUMAN_REPLIES_KEY, JSON.stringify(replies));
      return;
    } catch (err) {
      console.error('Redis save failed, falling back to file:', err.message);
    }
  }
  saveJson(HUMAN_REPLIES_FILE, replies);
}

// ---------------------------------------------------------------------------
// Per-customer thread store — the FULL conversation, not just pending
// messages. One Redis key / one file per customer PSID, capped at the
// last THREAD_MAX messages. Entry: { id, sender, text, timestamp },
// sender is 'customer' (their messages) or 'page' (the bot's and
// Ahmad's replies). The reply worker reads this before drafting, so a
// short reply ("القاهرة", "9500 للمتر المسطح") is understood from
// what was asked/quoted earlier in the thread.
// ---------------------------------------------------------------------------
function threadFile(psid) {
  return path.join(THREADS_DIR, `${psid}.json`);
}

// First read for a customer: seed the thread from the stores that
// already hold recent history (inbox = customer messages, human-replies
// = Ahmad's replies, outbox = the bot's sends), sorted by timestamp.
// Threads only started accumulating at the deploy that introduced
// them; without this seed, in-flight conversations would have no
// context at all. Best effort — the outbox is file-only and usually
// empty after a deploy, and bot sends from before the thread existed
// are only there if the outbox survived.
async function seedThread(psid) {
  const inbox = await loadInbox();
  const humanReplies = await loadHumanReplies();
  const outbox = loadJson(OUTBOX_FILE, []);
  const seeded = [
    ...inbox
      .filter((m) => m.sender_id === psid)
      .map((m) => ({ id: m.id, sender: 'customer', text: m.text, timestamp: m.timestamp })),
    ...humanReplies
      .filter((r) => r.customer_psid === psid)
      .map((r) => ({ id: r.id, sender: 'page', text: r.text, timestamp: r.timestamp })),
    ...outbox
      .filter((e) => e.sender_id === psid)
      .map((e) => ({
        id: (e.result && e.result.message_id) || e.message_id || `outbox:${e.sent_at || 0}`,
        sender: 'page',
        text: e.via === 'send-image' ? `[image: ${e.filename || 'design.jpg'}]` : e.text,
        timestamp: e.sent_at || 0,
      })),
  ]
    .filter((e) => e.text)
    .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  return seeded.slice(-THREAD_MAX);
}

async function loadThread(psid) {
  let thread = [];
  if (useRedis) {
    try {
      const raw = await redisCommand('GET', THREAD_KEY_PREFIX + psid);
      thread = raw ? JSON.parse(raw) : [];
    } catch (err) {
      console.error('Redis thread load failed, falling back to file:', err.message);
      thread = loadJson(threadFile(psid), []);
    }
  } else {
    thread = loadJson(threadFile(psid), []);
  }
  if (thread.length === 0) thread = await seedThread(psid);
  return thread;
}

async function saveThread(psid, thread) {
  if (useRedis) {
    try {
      await redisCommand('SET', THREAD_KEY_PREFIX + psid, JSON.stringify(thread));
      return;
    } catch (err) {
      console.error('Redis thread save failed, falling back to file:', err.message);
    }
  }
  fs.mkdirSync(THREADS_DIR, { recursive: true });
  saveJson(threadFile(psid), thread);
}

// Append one message to a customer's thread, capped at the last 50.
// Dedup by id: the same sent message can arrive twice — once as the
// Graph API result of /api/reply (or /api/send) and once as its
// message echo from Meta. The echo mid and the Graph message_id are
// the same id, so the second copy is skipped; if they ever differ,
// the worst case is one duplicated line in the thread, not a break.
async function appendToThread(psid, entry) {
  if (!psid || !entry || !entry.text) return;
  const thread = await loadThread(psid);
  if (entry.id && thread.some((e) => e.id === entry.id)) return;
  thread.push({
    id: entry.id || `local:${entry.timestamp || Date.now()}`,
    sender: entry.sender, // 'customer' | 'page'
    text: entry.text,
    timestamp: entry.timestamp || Date.now(),
  });
  await saveThread(psid, thread.slice(-THREAD_MAX));
}

// ---------------------------------------------------------------------------
// Human replies (learning) — messages the Page itself sent, i.e. Ahmad's
// replies to customers. Meta delivers them as message echoes; the webhook
// used to drop them. They are stored separately (never queued as pending)
// so the learning worker can extract new facts from what Ahmad wrote.
// The bot's own sends are also echoes; they are skipped here by matching
// them against the outbox log (same recipient + same text within 2 min),
// so the bot never "learns" from its own replies.
// ---------------------------------------------------------------------------
async function recordHumanReply(event, inbox) {
  const echo = event.message;
  if (!echo || !echo.mid || !event.recipient) return;
  // Only echoes the Page itself sent (sender is the Page).
  if (!event.sender || event.sender.id !== ELNOUR_PAGE_ID) return;
  const customerPsid = event.recipient.id;
  const text = echo.text || (echo.attachments ? '[attachment]' : '[no text]');

  // Skip the bot's own sends: same recipient + same text, logged in the
  // outbox within the last 2 minutes.
  const outbox = loadJson(OUTBOX_FILE, []);
  const echoTime = event.timestamp || Date.now();
  const isBotEcho = outbox.some(
    (e) =>
      e.sender_id === customerPsid &&
      e.text === text &&
      Math.abs((e.sent_at || 0) - echoTime) <= 120000
  );
  if (isBotEcho) {
    console.log('Skipping bot echo:', echo.mid);
    return;
  }

  const replies = await loadHumanReplies();
  if (replies.some((r) => r.id === echo.mid)) return; // Meta retry

  // Context: the customer's most recent messages this reply answers
  // (max 5), so the learner knows what Ahmad was replying to.
  const context = inbox
    .filter((m) => m.sender_id === customerPsid)
    .slice(-5)
    .map((m) => ({ text: m.text, timestamp: m.timestamp }));

  replies.push({
    id: echo.mid,
    customer_psid: customerPsid,
    text,
    timestamp: echoTime,
    status: 'unlearned',
    context,
  });
  await saveHumanReplies(replies);
  console.log('Recorded human reply:', echo.mid, 'to', customerPsid);
}

function logOutbox(entry) {
  const log = loadJson(OUTBOX_FILE, []);
  log.push(entry);
  saveJson(OUTBOX_FILE, log);
}

// ---------------------------------------------------------------------------
// Auth for Muse's API calls: header X-Api-Key must equal MUSE_API_KEY.
// ---------------------------------------------------------------------------
function requireApiKey(req, res, next) {
  if (!MUSE_API_KEY) {
    return res.status(500).json({ error: 'server misconfigured: MUSE_API_KEY not set' });
  }
  if (req.get('X-Api-Key') !== MUSE_API_KEY) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// ---------------------------------------------------------------------------
// Optional: verify Meta's X-Hub-Signature-256 with APP_SECRET.
// Only enforced when APP_SECRET is set; otherwise skipped (see README).
// ---------------------------------------------------------------------------
function verifySignature(req, res, buf) {
  if (!APP_SECRET) return; // hardening step: set APP_SECRET in production
  const signature = req.get('X-Hub-Signature-256') || '';
  const expected =
    'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(buf).digest('hex');
  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new Error('invalid signature');
  }
}

// ---------------------------------------------------------------------------
// Image uploads for POST /api/send-image: in-memory only (nothing is
// written to disk — the bytes go straight to the Graph API). 10 MB cap,
// images only. The catalog photos are a few hundred KB at most.
// ---------------------------------------------------------------------------
const uploadImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) return cb(null, true);
    cb(new Error('only image files are accepted'));
  },
}).single('image');

// ---------------------------------------------------------------------------
// GET / — health check
// ---------------------------------------------------------------------------
app.get('/', (req, res) => {
  res.json({ ok: true, service: 'elnour-home-chatbot' });
});

// ---------------------------------------------------------------------------
// GET /api/has-pending — public, no auth, no message content.
// A lightweight watcher (hook) polls this every ~30s and wakes Muse the
// moment a customer message is waiting, so replies go out in about a
// minute instead of waiting for a scheduled check. It returns only a
// count — never message text or sender ids.
// ---------------------------------------------------------------------------
app.get('/api/has-pending', async (req, res) => {
  const pending = (await loadInbox()).filter((m) => m.status === 'pending');
  res.json({ pending: pending.length > 0, count: pending.length });
});

// ---------------------------------------------------------------------------
// GET /api/has-unlearned — public, no auth, no message content.
// The watcher polls this alongside /api/has-pending and wakes Muse when
// Ahmad has written replies the bot has not learned from yet.
// Returns only a count — never message text or sender ids.
// ---------------------------------------------------------------------------
app.get('/api/has-unlearned', async (req, res) => {
  const unlearned = (await loadHumanReplies()).filter((r) => r.status === 'unlearned');
  res.json({ unlearned: unlearned.length > 0, count: unlearned.length });
});


// 24Seven ad attribution (Ahmad 2026-12-26): record Messenger/Instagram
// referral events (PSID/IGSID + ad_id) and phone numbers the same sender
// writes in-thread, so the Contabo matcher can fill sheet AK by phone.
// Recording only: never queue, never reply, never touch Elnour flow.
const ATTRIBUTION_LIST_KEY = '24seven:attribution-events-list';
async function loadAttributionEvents() {
  let legacy = [];
  if (useRedis) {
    try { const raw = await redisCommand('GET', ATTRIBUTION_KEY); legacy = raw ? JSON.parse(raw) : []; }
    catch (e) { console.error('attribution load failed', e.message); }
    try {
      const rows = await redisCommand('LRANGE', ATTRIBUTION_LIST_KEY, 0, -1);
      const listed = (rows || []).map(r => { try { return JSON.parse(r); } catch { return null; } }).filter(Boolean);
      const seen = new Set(); const merged = [];
      for (const e of [...legacy, ...listed]) {
        const k = `${e.psid}|${e.ad_id}|${e.ts}|${e.phone || ''}|${(e.phones||[]).join(',')}|${e.booking_code || ''}|${e.mid || ''}`;
        if (!seen.has(k)) { seen.add(k); merged.push(e); }
      }
      return merged.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    } catch (e) { console.error('attribution list load failed', e.message); return legacy; }
  }
  return loadJson(ATTRIBUTION_FILE, []);
}
// Atomic append: concurrent webhook POSTs must never load-modify-save the
// whole array (that lost referral events when deliveries overlapped).
async function appendAttributionEvent(rec) {
  if (useRedis) {
    await redisCommand('RPUSH', ATTRIBUTION_LIST_KEY, JSON.stringify(rec));
    await redisCommand('LTRIM', ATTRIBUTION_LIST_KEY, -5000, -1);
    return;
  }
  const evts = loadJson(ATTRIBUTION_FILE, []);
  evts.push(rec);
  saveJson(ATTRIBUTION_FILE, evts.slice(-5000));
}
function extractEgPhones(text) {
  const clean = String(text || '').replace(/[\s\-()]/g, '');
  const out = new Set();
  for (const m of clean.matchAll(/(?:\+?20|0020)?(1[0125]\d{8})\b/g)) out.add('0' + m[1]);
  return [...out];
}
function extractEgPhone(text) { return extractEgPhones(text)[0] || ''; }
function extractBookingCodes(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(/(?:كود\s*الحجز|booking\s*code)\s*[:：]?\s*(\d{4,6})/gi)) out.add(m[1]);
  return [...out];
}
async function resolveAdTitle(adId) {
  if (!SYSTEM_USER_TOKEN || !adId) return '';
  try {
    const r = await fetch(`https://graph.facebook.com/v21.0/${adId}?fields=name&access_token=${encodeURIComponent(SYSTEM_USER_TOKEN)}`);
    const d = await r.json();
    return d && d.name ? String(d.name) : '';
  } catch { return ''; }
}
async function recordAttributionEvent(entry, event, platform) {
  const senderId = event.sender && event.sender.id;
  if (!senderId) return;
  const ref = event.referral || (event.message && event.message.referral) ||
    (event.postback && event.postback.referral) || (event.optin && event.optin.referral) || null;
  const adId = ref && (ref.ad_id || ref.ads_context_data && ref.ads_context_data.ad_id);
  const text = event.message && !event.message.is_echo ? (event.message.text || '') : '';
  const phones = extractEgPhones(text);
  const phone = phones[0] || '';
  const bookingCodes = extractBookingCodes(text);
  // Log event shape (never text) so missing-referral cases are diagnosable.
  console.log('24seven webhook event', platform,
    Object.keys(event).filter(k => !['sender', 'recipient', 'timestamp'].includes(k)).join(','),
    'ad_id', adId ? String(adId) : '-');
  if (!adId && !phone && !bookingCodes.length) return;
  const rec = { psid: String(senderId), platform, ts: event.timestamp || Date.now(),
    ad_id: adId ? String(adId) : '', phone, phones,
    booking_code: bookingCodes[0] || '', booking_codes: bookingCodes,
    mid: (event.message && event.message.mid) || '',
    entry_id: (entry && entry.id) || '',
    source: ref ? (ref.source || '') : '' };
  // Append first, title later: a slow Graph title lookup must not delay
  // or lose the event. Sync script resolves titles by ad_id anyway.
  rec.ad_title = '';
  await appendAttributionEvent(rec);
  console.log('Attribution recorded', platform, rec.ad_id || 'phone-link');
}
app.get('/api/attribution', requireApiKey, async (req, res) => {
  const evts = await loadAttributionEvents();
  const byPsid = {};
  for (const e of evts) {
    byPsid[e.psid] = byPsid[e.psid] || { psid: e.psid, platform: e.platform, phone: '', ad_id: '', ad_title: '', ts: 0 };
    const r = byPsid[e.psid];
    if (e.phone) r.phone = e.phone;
    if (e.ad_id && e.ts >= r.ts) { r.ad_id = e.ad_id; r.ad_title = e.ad_title || ''; r.ts = e.ts; }
  }
  // Ahmad 2026-12-28: return EVERY referral event (ad_id + PSID) and every
  // per-sender record, not only phone-linked ones, so each Messenger/IG
  // customer/driver can be matched to the exact ad they came from.
  res.json({ records: Object.values(byPsid), events: evts.length, all_events: evts });
});

// ---------------------------------------------------------------------------
// Shadow Mode raw capture (Ahmad 2026-12-28) — record only, never reply,
// never queue. Every 24Seven Page / Instagram raw event (messaging,
// standby, and any other entry array) and every WhatsApp messages-change
// item is appended verbatim to SHADOW_KEY, deduplicated by sha256 so the
// same event delivered on both messaging and standby (or retried by Meta)
// is stored once. File fallback mirrors the Redis pattern when Upstash
// is not configured. A shadow failure must never break the webhook, the
// existing attribution recording, or the Elnour queue — callers wrap it.
// ---------------------------------------------------------------------------
function shadowReferralAdId(event) {
  const ref = (event && (event.referral || (event.message && event.message.referral) ||
    (event.postback && event.postback.referral) || (event.optin && event.optin.referral))) || null;
  if (!ref) return '';
  return String(ref.ad_id || (ref.ads_context_data && ref.ads_context_data.ad_id) || '');
}
function shadowDedupeHash(object, entryId, event) {
  const parts = [
    object || '',
    entryId || '',
    (event && event.sender && event.sender.id) || '',
    (event && event.timestamp) || '',
    (event && event.message && event.message.mid) || '',
    shadowReferralAdId(event),
    (event && event.postback && event.postback.payload) || '',
  ];
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}
// Returns true when the record was newly appended, false when deduped.
async function appendShadowEvent(rec, dedupeHash) {
  if (useRedis) {
    const added = await redisCommand('SADD', SHADOW_DEDUPE_KEY, dedupeHash);
    if (!added) return false;
    await redisCommand('RPUSH', SHADOW_KEY, JSON.stringify(rec));
    await redisCommand('LTRIM', SHADOW_KEY, -SHADOW_MAX, -1);
    return true;
  }
  const seen = loadJson(SHADOW_DEDUPE_FILE, []);
  if (seen.includes(dedupeHash)) return false;
  seen.push(dedupeHash);
  saveJson(SHADOW_DEDUPE_FILE, seen.slice(-100000));
  const events = loadJson(SHADOW_FILE, []);
  events.push(rec);
  saveJson(SHADOW_FILE, events.slice(-SHADOW_MAX));
  return true;
}
async function recordShadowEvent(object, entryId, channel, event) {
  const rec = {
    received_at: Date.now(),
    object,
    entry_id: entryId ? String(entryId) : '',
    channel,
    event,
  };
  return appendShadowEvent(rec, shadowDedupeHash(object, entryId, event));
}
async function loadShadowEvents() {
  if (useRedis) {
    const rows = await redisCommand('LRANGE', SHADOW_KEY, 0, -1);
    return (rows || []).map(r => { try { return JSON.parse(r); } catch { return null; } }).filter(Boolean);
  }
  return loadJson(SHADOW_FILE, []);
}
async function shadowDedupeSize() {
  if (useRedis) return Number(await redisCommand('SCARD', SHADOW_DEDUPE_KEY)) || 0;
  return loadJson(SHADOW_DEDUPE_FILE, []).length;
}
// WhatsApp (object=whatsapp_business_account): record-only. Each message
// and status inside a field=messages change is shadow-captured (deduped
// by its message/status id); a CTWA referral additionally lands in the
// existing attribution list so the matcher can use source_id/ctwa_clid.
// Never replies, never queues.
async function recordWhatsAppShadow(entry) {
  for (const change of entry.changes || []) {
    if (!change || change.field !== 'messages') continue;
    const value = change.value || {};
    const items = [
      ...(value.messages || []).map(message => ({ kind: 'message', item: message })),
      ...(value.statuses || []).map(status => ({ kind: 'status', item: status })),
    ];
    if (items.length === 0) {
      const rec = { received_at: Date.now(), object: 'whatsapp_business_account',
        entry_id: entry.id ? String(entry.id) : '', channel: 'whatsapp', event: change };
      const hash = crypto.createHash('sha256')
        .update(`whatsapp_business_account|${entry.id || ''}|${JSON.stringify(change)}`).digest('hex');
      try { await appendShadowEvent(rec, hash); }
      catch (e) { console.error('shadow whatsapp error', e.message); }
      continue;
    }
    for (const { kind, item } of items) {
      const event = { field: 'messages', metadata: value.metadata || null,
        contacts: value.contacts || [], [kind]: item };
      const rec = { received_at: Date.now(), object: 'whatsapp_business_account',
        entry_id: entry.id ? String(entry.id) : '', channel: 'whatsapp', event };
      // Kind is part of the key: a status can carry the same id as its
      // message, and both must be captured; only true retries dedupe.
      const hash = crypto.createHash('sha256')
        .update(`whatsapp_business_account|${entry.id || ''}|${kind}|${item.id || ''}`).digest('hex');
      let isNew = false;
      try { isNew = await appendShadowEvent(rec, hash); }
      catch (e) { console.error('shadow whatsapp error', e.message); }
      // CTWA referral -> existing attribution list, once per message.
      const ref = kind === 'message' ? item.referral : null;
      if (isNew && ref && (ref.source_id || ref.ctwa_clid)) {
        const waId = String(item.from ||
          (value.contacts && value.contacts[0] && value.contacts[0].wa_id) || '');
        const tsSec = parseInt(item.timestamp, 10);
        try {
          await appendAttributionEvent({
            psid: waId,
            platform: 'whatsapp_official',
            ts: Number.isFinite(tsSec) ? tsSec * 1000 : Date.now(),
            ad_id: ref.source_id ? String(ref.source_id) : '',
            phone: waId,
            source: 'ctwa',
            ctwa_clid: ref.ctwa_clid ? String(ref.ctwa_clid) : '',
          });
          console.log('Attribution recorded whatsapp_official ctwa');
        } catch (e) { console.error('attribution whatsapp error', e.message); }
      }
    }
  }
}
app.get('/api/shadow-events', requireApiKey, async (req, res) => {
  const since = parseInt(req.query.since, 10);
  let events = await loadShadowEvents();
  if (Number.isFinite(since)) events = events.filter(e => (e.received_at || 0) >= since);
  res.json({ count: events.length, events });
});
app.get('/api/shadow-health', requireApiKey, async (req, res) => {
  const events = await loadShadowEvents();
  const byObject = {};
  const byChannel = {};
  let lastReceivedAt = 0;
  for (const e of events) {
    byObject[e.object || ''] = (byObject[e.object || ''] || 0) + 1;
    byChannel[e.channel || ''] = (byChannel[e.channel || ''] || 0) + 1;
    if ((e.received_at || 0) > lastReceivedAt) lastReceivedAt = e.received_at;
  }
  res.json({
    ok: true,
    count: events.length,
    total: events.length,
    by_object: byObject,
    by_channel: byChannel,
    last_received_at: lastReceivedAt || null,
    dedupe_size: await shadowDedupeSize(),
    storage: useRedis ? 'redis' : 'file',
  });
});

// ---------------------------------------------------------------------------
// GET /webhook — Meta verification handshake
// ---------------------------------------------------------------------------
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('Webhook verified');
    return res.status(200).send(challenge);
  }
  console.warn('Webhook verification failed (wrong token or mode)');
  return res.sendStatus(403);
});

// ---------------------------------------------------------------------------
// POST /webhook — receive messaging events from Meta
// ---------------------------------------------------------------------------
app.post(
  '/webhook',
  express.json({
    verify: (req, res, buf) => {
      try {
        verifySignature(req, res, buf);
      } catch (err) {
        // Keep the raw body for the error response below.
        req.signatureError = err;
      }
    },
  }),
  async (req, res) => {
    if (req.signatureError) {
      console.warn('Dropping webhook: invalid X-Hub-Signature-256');
      return res.sendStatus(403);
    }

    const body = req.body;

    // WhatsApp: Shadow Mode record-only (raw capture + CTWA referral into
    // the attribution list). Never queued, never replied to here.
    if (body.object === 'whatsapp_business_account') {
      for (const entry of body.entry || []) {
        try { await recordWhatsAppShadow(entry); }
        catch (e) { console.error('shadow whatsapp error', e.message); }
      }
      return res.sendStatus(200);
    }

    // Only handle Page/Instagram events; anything else is acknowledged
    // and ignored.
    if (body.object !== 'page' && body.object !== 'instagram') {
      return res.sendStatus(200);
    }

    const inbox = await loadInbox();

    for (const entry of body.entry || []) {
      if (body.object === 'instagram' || entry.id === SEVENSEVEN_PAGE_ID) {
        // Shadow Mode: capture EVERY raw event from every entry array
        // (messaging, standby, changes, ...) verbatim, deduped, before
        // the existing attribution recording below. Record only — a
        // shadow failure never blocks attribution or the webhook ack.
        let shadowedAny = false;
        for (const [channel, arr] of Object.entries(entry)) {
          if (!Array.isArray(arr)) continue;
          for (const event of arr) {
            shadowedAny = true;
            try { await recordShadowEvent(body.object, entry.id, channel, event); }
            catch (e) { console.error('shadow capture error', e.message); }
          }
        }
        if (!shadowedAny) {
          try { await recordShadowEvent(body.object, entry.id, 'entry', entry); }
          catch (e) { console.error('shadow capture error', e.message); }
        }
        // Meta Business Agent is primary receiver on this Page, so events
        // can arrive on the standby channel instead of messaging.
        for (const event of [...(entry.messaging || []), ...(entry.standby || [])]) {
          try { await recordAttributionEvent(entry, event, body.object === 'instagram' ? 'instagram' : 'messenger'); }
          catch (e) { console.error('attribution error', e.message); }
        }
        continue;
      }
      // Only the Elnour Home Page feeds this bot.
      if (entry.id !== ELNOUR_PAGE_ID) continue;
      for (const event of entry.messaging || []) {
        // Message echoes are the Page's own sent messages — i.e. Ahmad's
        // replies (and the bot's own sends). They are NEVER queued as
        // pending customer messages; instead they go to the human-replies
        // store so the learning worker can learn from what Ahmad wrote.
        // Every echo ALSO goes into the customer's thread, so the reply
        // worker sees the full conversation — including what the bot
        // already said — before drafting.
        if (event.message && event.message.is_echo) {
          await recordHumanReply(event, inbox);
          const echoText =
            event.message.text ||
            (event.message.attachments ? '[attachment]' : '[no text]');
          await appendToThread(event.recipient.id, {
            id: event.message.mid,
            sender: 'page',
            text: echoText,
            timestamp: event.timestamp,
          });
          continue;
        }
        // Skip delivery receipts and read receipts — only real customer
        // messages are queued.
        if (!event.message || !event.sender) continue;

        const text =
          event.message.text ||
          (event.message.attachments ? '[attachment]' : '[no text]');

        const message = {
          id: event.message.mid,
          sender_id: event.sender.id,
          text,
          timestamp: event.timestamp,
          status: 'pending',
        };

        // Avoid duplicates if Meta retries a delivery.
        if (!inbox.some((m) => m.id === message.id)) {
          inbox.push(message);
          console.log('Queued customer message:', message.id, 'from', message.sender_id);
          await appendToThread(message.sender_id, {
            id: message.id,
            sender: 'customer',
            text: message.text,
            timestamp: message.timestamp,
          });
        }
      }
    }

    await saveInbox(inbox);
    // Always answer quickly — Meta retries (and may disable the webhook)
    // if we take too long.
    return res.sendStatus(200);
  }
);

// ---------------------------------------------------------------------------
// GET /api/pending — Muse fetches unanswered customer messages.
// The response also includes `threads`: the FULL conversation thread
// of each pending sender (keyed by sender PSID), so the reply worker
// drafts from the whole thread instead of only the unanswered
// messages. Adding a field is backward compatible — the `pending`
// array is unchanged.
// ---------------------------------------------------------------------------
app.get('/api/pending', requireApiKey, async (req, res) => {
  const pending = (await loadInbox()).filter((m) => m.status === 'pending');
  const threads = {};
  for (const m of pending) {
    if (!threads[m.sender_id]) threads[m.sender_id] = await loadThread(m.sender_id);
  }
  res.json({ pending, threads });
});

// ---------------------------------------------------------------------------
// GET /api/needs-human — Muse lists customers flagged needs_human.
// /api/pending only returns status=pending, so once a thread was
// flagged needs_human its PSID was unobtainable and the customer could
// not be read or replied to through the bot at all. This endpoint
// groups the flagged inbox messages by sender and returns one entry
// per customer: psid, name (null — Meta message events carry no
// customer name and the bot stores none), the flagged messages, the
// last message text + timestamp, and the reason it was flagged.
// Same X-Api-Key auth as /api/pending. The full thread is then fetched
// with GET /api/thread/:psid — which already returns needs_human
// threads once the PSID is known (loadThread does not filter by
// status) — and an approved reply goes via POST /api/send to the PSID.
// ---------------------------------------------------------------------------
app.get('/api/needs-human', requireApiKey, async (req, res) => {
  const flagged = (await loadInbox()).filter((m) => m.status === 'needs_human');
  const bySender = new Map();
  for (const m of flagged) {
    if (!bySender.has(m.sender_id)) bySender.set(m.sender_id, []);
    bySender.get(m.sender_id).push(m);
  }
  const threads = [];
  for (const [psid, messages] of bySender) {
    const sorted = [...messages].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    const last = sorted[sorted.length - 1];
    threads.push({
      psid,
      name: null, // Meta message events carry no customer name
      message_count: sorted.length,
      first_flagged_at: sorted[0].timestamp,
      last_message_at: last.timestamp,
      last_message: last.text,
      human_reason: last.human_reason || sorted[0].human_reason || '',
      messages: sorted.map((m) => ({ id: m.id, text: m.text, timestamp: m.timestamp })),
    });
  }
  // Most recently active first.
  threads.sort((a, b) => (b.last_message_at || 0) - (a.last_message_at || 0));
  res.json({ needs_human: threads });
});

// ---------------------------------------------------------------------------
// GET /api/thread/:psid — Muse fetches one customer's full thread
// (last 50 messages, oldest first). Same X-Api-Key auth as /api/pending.
// ---------------------------------------------------------------------------
app.get('/api/thread/:psid', requireApiKey, async (req, res) => {
  const psid = req.params.psid;
  if (!psid) {
    return res.status(400).json({ error: 'psid is required' });
  }
  const thread = await loadThread(psid);
  res.json({ psid, thread });
});

// ---------------------------------------------------------------------------
// POST /api/reply — Muse sends a reply; the server delivers it via Graph API
// Body: { message_id, text }
// One combined reply per customer: after a successful send, ALL pending
// messages from the same sender are marked answered, so a customer who
// sent several messages in a row gets one reply, not one per message.
// Use the LATEST message_id from that sender when calling this endpoint.
// ---------------------------------------------------------------------------
app.post('/api/reply', requireApiKey, async (req, res) => {
  const { message_id, text } = req.body || {};

  if (!message_id || !text) {
    return res.status(400).json({ error: 'message_id and text are required' });
  }
  if (!PAGE_ACCESS_TOKEN) {
    return res.status(500).json({ error: 'server misconfigured: PAGE_ACCESS_TOKEN not set' });
  }

  const inbox = await loadInbox();
  const message = inbox.find((m) => m.id === message_id);
  if (!message) {
    return res.status(404).json({ error: 'message not found in inbox' });
  }
  if (message.status !== 'pending') {
    return res.status(409).json({ error: `message already ${message.status}` });
  }

  try {
    // 10s timeout so a hanging Graph API call never blocks the endpoint.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    let graphRes;
    try {
      graphRes = await fetch(
        `https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(
          PAGE_ACCESS_TOKEN
        )}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recipient: { id: message.sender_id },
            message: { text },
          }),
          signal: controller.signal,
        }
      );
    } finally {
      clearTimeout(timeout);
    }
    const result = await graphRes.json();

    if (!graphRes.ok) {
      console.error('Graph API error:', JSON.stringify(result));
      return res.status(502).json({ error: 'graph api failed', detail: result });
    }

    // Re-load fresh (a webhook may have arrived during the Graph call),
    // then mark every pending message from this sender as answered.
    const fresh = await loadInbox();
    const now = Date.now();
    let marked = 0;
    for (const m of fresh) {
      if (m.sender_id === message.sender_id && m.status === 'pending') {
        m.status = 'answered';
        m.answered_at = now;
        marked++;
      }
    }
    await saveInbox(fresh);
    logOutbox({ message_id, sender_id: message.sender_id, text, sent_at: now, result });
    await appendToThread(message.sender_id, {
      id: result.message_id,
      sender: 'page',
      text,
      timestamp: now,
    });
    console.log(`Replied to ${message.sender_id} for message ${message_id} (marked ${marked} answered)`);

    return res.json({ ok: true, result });
  } catch (err) {
    console.error('Failed to send via Graph API:', err.message);
    return res.status(502).json({ error: 'failed to reach graph api', detail: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/send — Muse sends a NEW message to a customer (not a reply)
// Body: { psid, text }
// This is how the bot sends follow-ups and messages Ahmad approved: unlike
// /api/reply it does not need a pending message_id — it sends straight to
// the customer's PSID. Meta only allows this within 24 hours of the
// customer's last message (standard messaging window); outside it the
// Graph API refuses and the caller must flag needs_human instead.
// SAFETY: only call this for a message Ahmad has seen and approved.
// Nothing is ever sent on the bot's own initiative.
// ---------------------------------------------------------------------------
app.post('/api/send', requireApiKey, async (req, res) => {
  const { psid, text } = req.body || {};

  if (!psid || !text) {
    return res.status(400).json({ error: 'psid and text are required' });
  }
  if (typeof text !== 'string' || text.length > 2000) {
    return res.status(400).json({ error: 'text must be 1-2000 characters' });
  }
  if (!PAGE_ACCESS_TOKEN) {
    return res.status(500).json({ error: 'server misconfigured: PAGE_ACCESS_TOKEN not set' });
  }

  try {
    // 10s timeout so a hanging Graph API call never blocks the endpoint.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    let graphRes;
    try {
      graphRes = await fetch(
        `https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(
          PAGE_ACCESS_TOKEN
        )}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            recipient: { id: psid },
            message: { text },
          }),
          signal: controller.signal,
        }
      );
    } finally {
      clearTimeout(timeout);
    }
    const result = await graphRes.json();

    if (!graphRes.ok) {
      console.error('Graph API error on /api/send:', JSON.stringify(result));
      return res.status(502).json({ error: 'graph api failed', detail: result });
    }

    const now = Date.now();
    logOutbox({ via: 'send', sender_id: psid, text, sent_at: now, result });
    await appendToThread(psid, {
      id: result.message_id,
      sender: 'page',
      text,
      timestamp: now,
    });
    console.log(`Sent proactive message to ${psid}`);

    return res.json({ ok: true, result });
  } catch (err) {
    console.error('Failed to send via Graph API:', err.message);
    return res.status(502).json({ error: 'failed to reach graph api', detail: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/send-image — Muse sends a PHOTO to a customer
// Multipart form: field "image" (the file) + text field "psid".
// Same X-Api-Key auth as /api/send. The image is forwarded to the Graph
// API as a message attachment (image) to that PSID, and the send is
// logged to the outbox like /api/send.
// Meta only allows this within 24 hours of the customer's last message
// (standard messaging window); outside it the Graph API refuses — the
// caller must flag needs_human instead. The Graph error is returned
// as-is; this endpoint NEVER retries.
// SAFETY: only call this for designs the customer asked for (or after
// they gave the size for a product Ahmad priced) — never on the bot's
// own initiative, and never with the catalog link (send images, not links).
// ---------------------------------------------------------------------------
app.post('/api/send-image', requireApiKey, (req, res) => {
  uploadImage(req, res, async (uploadErr) => {
    if (uploadErr) {
      return res.status(400).json({ error: 'invalid image upload', detail: uploadErr.message });
    }
    const psid = req.body && req.body.psid;
    const file = req.file;

    if (!psid) {
      return res.status(400).json({ error: 'psid is required' });
    }
    if (!file) {
      return res.status(400).json({ error: 'image file is required (multipart field "image")' });
    }
    if (!PAGE_ACCESS_TOKEN) {
      return res.status(500).json({ error: 'server misconfigured: PAGE_ACCESS_TOKEN not set' });
    }

    try {
      // 15s timeout (images take longer than text) so a hanging Graph
      // API call never blocks the endpoint.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      let graphRes;
      try {
        const form = new FormData();
        form.append('recipient', JSON.stringify({ id: psid }));
        form.append('message', JSON.stringify({ attachment: { type: 'image', payload: {} } }));
        form.append('filedata', new Blob([file.buffer], { type: file.mimetype }), file.originalname || 'design.jpg');
        graphRes = await fetch(
          `https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(
            PAGE_ACCESS_TOKEN
          )}`,
          { method: 'POST', body: form, signal: controller.signal }
        );
      } finally {
        clearTimeout(timeout);
      }
      const result = await graphRes.json();

      if (!graphRes.ok) {
        console.error('Graph API error on /api/send-image:', JSON.stringify(result));
        return res.status(502).json({ error: 'graph api failed', detail: result });
      }

      const now = Date.now();
      logOutbox({
        via: 'send-image',
        sender_id: psid,
        filename: file.originalname || 'design.jpg',
        size: file.size,
        sent_at: now,
        result,
      });
      await appendToThread(psid, {
        id: result.message_id,
        sender: 'page',
        text: `[image: ${file.originalname || 'design.jpg'}]`,
        timestamp: now,
      });
      console.log(`Sent image (${file.originalname || 'design.jpg'}, ${file.size} bytes) to ${psid}`);

      return res.json({ ok: true, result });
    } catch (err) {
      console.error('Failed to send image via Graph API:', err.message);
      return res.status(502).json({ error: 'failed to reach graph api', detail: err.message });
    }
  });
});

// ---------------------------------------------------------------------------
// POST /api/mark-human — Muse flags a message for Ahmad instead of replying
// Body: { message_id, reason }
// Marks ALL pending messages from the same sender needs_human, so the
// whole thread goes to Ahmad at once. Use the LATEST message_id.
// ---------------------------------------------------------------------------
app.post('/api/mark-human', requireApiKey, async (req, res) => {
  const { message_id, reason } = req.body || {};
  if (!message_id) {
    return res.status(400).json({ error: 'message_id is required' });
  }
  const inbox = await loadInbox();
  const message = inbox.find((m) => m.id === message_id);
  if (!message) {
    return res.status(404).json({ error: 'message not found in inbox' });
  }
  let marked = 0;
  for (const m of inbox) {
    if (m.sender_id === message.sender_id && m.status === 'pending') {
      m.status = 'needs_human';
      m.human_reason = reason || '';
      marked++;
    }
  }
  await saveInbox(inbox);
  console.log(`Marked needs_human: ${message_id} (${marked} from same sender)`, reason || '');
  return res.json({ ok: true, message });
});

// ---------------------------------------------------------------------------
// GET /api/human-replies — Muse fetches Ahmad's replies not learned yet.
// Each entry carries the customer's recent messages as `context`, so the
// learner knows what Ahmad was answering. Same X-Api-Key auth as /api/pending.
// ---------------------------------------------------------------------------
app.get('/api/human-replies', requireApiKey, async (req, res) => {
  const humanReplies = (await loadHumanReplies()).filter((r) => r.status === 'unlearned');
  res.json({ human_replies: humanReplies });
});

// ---------------------------------------------------------------------------
// POST /api/mark-learned — Muse marks replies as learned after updating
// knowledge.md. Body: { ids: ["<echo mid>", ...], learnings: "<summary>" }
// The summary is stored on each marked entry so the learning is traceable.
// Entries whose facts CONFLICT with existing knowledge are NOT marked
// here — the worker leaves them unlearned and flags the conflict for
// Ahmad instead of overwriting what is already verified.
// ---------------------------------------------------------------------------
app.post('/api/mark-learned', requireApiKey, async (req, res) => {
  const { ids, learnings } = req.body || {};
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'ids must be a non-empty array' });
  }
  const replies = await loadHumanReplies();
  const now = Date.now();
  let marked = 0;
  for (const r of replies) {
    if (ids.includes(r.id) && r.status === 'unlearned') {
      r.status = 'learned';
      r.learnings = typeof learnings === 'string' ? learnings : '';
      r.learned_at = now;
      marked++;
    }
  }
  await saveHumanReplies(replies);
  console.log(`Marked learned: ${marked} human replies`);
  return res.json({ ok: true, marked });
});

app.listen(PORT, () => {
  console.log(`Elnour Home chatbot listening on port ${PORT}`);
  console.log(`Inbox store: ${useRedis ? 'redis (persistent)' : 'file (ephemeral — lost on deploy)'}`);
  if (!VERIFY_TOKEN || !PAGE_ACCESS_TOKEN || !MUSE_API_KEY) {
    console.warn(
      'WARNING: one or more env vars missing (VERIFY_TOKEN, PAGE_ACCESS_TOKEN, MUSE_API_KEY). See .env.example.'
    );
  }
  if (!APP_SECRET) {
    console.warn('WARNING: APP_SECRET not set — webhook signature verification is off.');
  }
  if (!UPSTASH_URL || !UPSTASH_TOKEN) {
    console.warn('WARNING: Upstash Redis not configured — inbox falls back to the local file.');
  }
});
