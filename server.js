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
 * back to the local file (same behaviour as before).
 *
 * One combined reply per customer: POST /api/reply marks ALL pending
 * messages from the same sender as answered, and POST /api/mark-human
 * marks them all needs_human — so a customer who sends several
 * messages in a row gets one human-sounding reply, not one reply
 * per message.
 *
 * Run:  npm install && npm start   (Node 18+)
 * Env:  see .env.example — never commit real tokens.
 */

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');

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

// Upstash Redis REST credentials (free tier). When both are set, the inbox
// is stored in Redis and survives redeploys.
const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const INBOX_KEY = 'elnour:inbox';
const useRedis = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

const DATA_DIR = path.join(__dirname, 'data');
const INBOX_FILE = path.join(DATA_DIR, 'inbox.json');
const OUTBOX_FILE = path.join(DATA_DIR, 'outbox.json');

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

    // Only handle Page events; anything else is acknowledged and ignored.
    if (body.object !== 'page') {
      return res.sendStatus(200);
    }

    const inbox = await loadInbox();

    for (const entry of body.entry || []) {
      // Only the Elnour Home Page feeds this bot.
      if (entry.id !== ELNOUR_PAGE_ID) continue;
      for (const event of entry.messaging || []) {
        // Skip echoes (messages the Page itself sent), delivery receipts
        // and read receipts — only real customer messages are queued.
        if (event.message && event.message.is_echo) continue;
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
// GET /api/pending — Muse fetches unanswered customer messages
// ---------------------------------------------------------------------------
app.get('/api/pending', requireApiKey, async (req, res) => {
  const pending = (await loadInbox()).filter((m) => m.status === 'pending');
  res.json({ pending });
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
