/**
 * Elnour Home — Messenger chatbot server
 * =======================================
 * The bot where Muse (the personal assistant) replies to the Facebook
 * Page's customers. The brain is Muse, NOT this server.
 *
 * How it works:
 *   1. A customer messages the Elnour Home Page on Messenger.
 *   2. Meta POSTs the message to /webhook. This server only queues it
 *      in data/inbox.json with status "pending".
 *   3. A lightweight watcher polls GET /api/has-pending every ~30s and
 *      wakes Muse the moment a message is waiting; Muse then fetches
 *      GET /api/pending, writes a reply following knowledge.md, and
 *      calls POST /api/reply — so the customer gets an answer in about
 *      a minute, not after a scheduled check.
 *   4. This server sends the reply to the customer via the Graph API.
 *
 * Run:  npm install && npm start   (Node 18+)
 * Env:  see .env.example — never commit real tokens.
 */

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || '';
const PAGE_ACCESS_TOKEN = process.env.PAGE_ACCESS_TOKEN || '';
const MUSE_API_KEY = process.env.MUSE_API_KEY || '';
const APP_SECRET = process.env.APP_SECRET || '';

const DATA_DIR = path.join(__dirname, 'data');
const INBOX_FILE = path.join(DATA_DIR, 'inbox.json');
const OUTBOX_FILE = path.join(DATA_DIR, 'outbox.json');

// ---------------------------------------------------------------------------
// Small JSON-file store (fine for testing / low volume).
// A real database is a later upgrade — see README.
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

function loadInbox() {
  return loadJson(INBOX_FILE, []);
}

function saveInbox(messages) {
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
app.get('/api/has-pending', (req, res) => {
  const pending = loadInbox().filter((m) => m.status === 'pending');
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
  (req, res) => {
    if (req.signatureError) {
      console.warn('Dropping webhook: invalid X-Hub-Signature-256');
      return res.sendStatus(403);
    }

    const body = req.body;

    // Only handle Page events; anything else is acknowledged and ignored.
    if (body.object !== 'page') {
      return res.sendStatus(200);
    }

    // Only the Elnour Home Page feeds this bot. The «سيستم» app also has
  // the 24seven limousine Page subscribed; its messages must never be
  // queued (or answered with Elnour knowledge) here.
  const ELNOUR_PAGE_ID = '1279778485472651';
  const inbox = loadInbox();

    for (const entry of body.entry || []) {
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

    saveInbox(inbox);
    // Always answer quickly — Meta retries (and may disable the webhook)
    // if we take too long.
    return res.sendStatus(200);
  }
);

// ---------------------------------------------------------------------------
// GET /api/pending — Muse fetches unanswered customer messages
// ---------------------------------------------------------------------------
app.get('/api/pending', requireApiKey, (req, res) => {
  const pending = loadInbox().filter((m) => m.status === 'pending');
  res.json({ pending });
});

// ---------------------------------------------------------------------------
// POST /api/reply — Muse sends a reply; the server delivers it via Graph API
// Body: { message_id, text }
// ---------------------------------------------------------------------------
app.post('/api/reply', requireApiKey, async (req, res) => {
  const { message_id, text } = req.body || {};

  if (!message_id || !text) {
    return res.status(400).json({ error: 'message_id and text are required' });
  }
  if (!PAGE_ACCESS_TOKEN) {
    return res.status(500).json({ error: 'server misconfigured: PAGE_ACCESS_TOKEN not set' });
  }

  // Only the Elnour Home Page feeds this bot. The «سيستم» app also has
  // the 24seven limousine Page subscribed; its messages must never be
  // queued (or answered with Elnour knowledge) here.
  const ELNOUR_PAGE_ID = '1279778485472651';
  const inbox = loadInbox();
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

    message.status = 'answered';
    message.answered_at = Date.now();
    saveInbox(inbox);
    logOutbox({ message_id, sender_id: message.sender_id, text, sent_at: Date.now(), result });
    console.log('Replied to', message.sender_id, 'for message', message_id);

    return res.json({ ok: true, result });
  } catch (err) {
    console.error('Failed to send via Graph API:', err.message);
    return res.status(502).json({ error: 'failed to reach graph api', detail: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/mark-human — Muse flags a message for Ahmad instead of replying
// Body: { message_id, reason }
// ---------------------------------------------------------------------------
app.post('/api/mark-human', requireApiKey, (req, res) => {
  const { message_id, reason } = req.body || {};
  if (!message_id) {
    return res.status(400).json({ error: 'message_id is required' });
  }
  // Only the Elnour Home Page feeds this bot. The «سيستم» app also has
  // the 24seven limousine Page subscribed; its messages must never be
  // queued (or answered with Elnour knowledge) here.
  const ELNOUR_PAGE_ID = '1279778485472651';
  const inbox = loadInbox();
  const message = inbox.find((m) => m.id === message_id);
  if (!message) {
    return res.status(404).json({ error: 'message not found in inbox' });
  }
  message.status = 'needs_human';
  message.human_reason = reason || '';
  saveInbox(inbox);
  console.log('Marked needs_human:', message_id, reason || '');
  return res.json({ ok: true, message });
});

app.listen(PORT, () => {
  console.log(`Elnour Home chatbot listening on port ${PORT}`);
  if (!VERIFY_TOKEN || !PAGE_ACCESS_TOKEN || !MUSE_API_KEY) {
    console.warn(
      'WARNING: one or more env vars missing (VERIFY_TOKEN, PAGE_ACCESS_TOKEN, MUSE_API_KEY). See .env.example.'
    );
  }
  if (!APP_SECRET) {
    console.warn('WARNING: APP_SECRET not set — webhook signature verification is off.');
  }
});
