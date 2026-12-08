# Elnour Home — Messenger Chatbot (Muse replies)

بوت ماسنجر لصفحة النور هوم — العقل بتاعه هو Muse (المساعد الشخصي)،
والسيرفر ده مجرد وسيط: بيستقبل رسايل العملاء ويبعت ردود Muse.

A Messenger chatbot for the Elnour Home Page. Muse is the brain;
this server only queues customer messages and sends Muse's replies.

## How it works / إزاي بيشتغل

1. Customer messages the Page → Meta POSTs to `/webhook`.
2. The server queues the message in `data/inbox.json` (status `pending`).
3. Muse checks `GET /api/pending` every 5 minutes, writes a reply
   following `knowledge.md`, and calls `POST /api/reply`.
4. The server sends the reply via the Graph API.

## Setup / خطوات التركيب

### 1. Create a Meta developer app / اعمل تطبيق مطوّرين

- Go to https://developers.facebook.com → **My Apps → Create App**
  (type: Business).
- Add the **Messenger** product.
- In Messenger settings → **Access Tokens**: generate a **Page access
  token** for the Elnour Home Page. Save it as `PAGE_ACCESS_TOKEN`
  (secret — only in Railway env vars, never in chat or files).
- Note your **App Secret** (Settings → Basic) for `APP_SECRET`.

### 2. Deploy to Railway / ارفع السيرفر على Railway

- New project on https://railway.app → deploy this folder
  (from GitHub or the Railway CLI).
- Set these env vars in Railway → Variables:
  - `VERIFY_TOKEN` — any random string you invent (you will reuse it in step 3).
  - `PAGE_ACCESS_TOKEN` — from step 1.
  - `MUSE_API_KEY` — generate a random string, e.g. `openssl rand -hex 32`.
  - `APP_SECRET` — from step 1 (recommended; leave empty only for testing).
  - `PORT` — Railway sets this automatically.
- Copy the public domain Railway gives you, e.g. `https://elnour-bot.up.railway.app`.

### 3. Connect the webhook in Meta / اربط الـ webhook في فيسبوك

- In the Meta app → Messenger → **Webhooks**: add callback URL
  `https://<your-railway-domain>/webhook` and the same `VERIFY_TOKEN`.
- Subscribe the webhook to the **`messages`** event.
- Subscribe the **Elnour Home Page** to the webhook (Add Subscriptions →
  select the Page).

### 4. Test / جرّب

```sh
# Health check
curl https://<your-railway-domain>/

# Webhook verification (should print the challenge)
curl "https://<your-railway-domain>/webhook?hub.mode=subscribe&hub.verify_token=<VERIFY_TOKEN>&hub.challenge=test123"

# Pending messages (needs the API key)
curl -H "X-Api-Key: <MUSE_API_KEY>" https://<your-railway-domain>/api/pending

# Send a reply (needs the API key)
curl -X POST -H "X-Api-Key: <MUSE_API_KEY>" -H "Content-Type: application/json" \
  -d '{"message_id": "<mid>", "text": "reply text here"}' \
  https://<your-railway-domain>/api/reply

# Flag a message for Ahmad instead of replying
curl -X POST -H "X-Api-Key: <MUSE_API_KEY>" -H "Content-Type: application/json" \
  -d '{"message_id": "<mid>", "reason": "customer wants to negotiate"}' \
  https://<your-railway-domain>/api/mark-human

# List customers flagged needs_human (their PSIDs — /api/pending only
# shows status=pending, so flagged threads are listed here instead)
curl -H "X-Api-Key: <MUSE_API_KEY>" https://<your-railway-domain>/api/needs-human
```

- Send a test message to the Page from another account and watch it
  appear in `GET /api/pending`, then reply through `/api/reply`.

### 5. Give Muse the URL + key / ادّي Muse الرابط والمفتاح

Give Muse the deployed Railway URL and the `MUSE_API_KEY` so Muse can
create the 5-minute check job that reads the queue, writes replies
from `knowledge.md`, and sends them. Do **not** paste the
`PAGE_ACCESS_TOKEN` in chat — it lives only in Railway env vars.

## Sending design photos to customers

When a customer asks for designs (or gives the size for a product),
the bot fetches the design images from the catalog and sends them as
photos — it never sends the catalog link (the link is internal only;
its image URLs are signed leases that die in about a minute).

```sh
# 1. Fetch fresh images for a section (Node only, no browser needed)
node fetch-catalog-images.js --section partition --count 6
#    --out defaults to catalog-images/<section>/; prints saved paths
#    + a designs.json manifest (title/detail/size/price per image).
#    Sections: partition, gates, stand, tables, wall-decor, doors,
#    railings, window, shelves, lighting, entry, wardrobe, grills,
#    beds, swing, dining, misc.

# 2. Send an image to the customer (same X-Api-Key auth as /api/send)
curl -X POST -H "X-Api-Key: <MUSE_API_KEY>" \
  -F "psid=<customer psid>" \
  -F "image=@catalog-images/partition/GWV7EMCI.jpg" \
  https://<your-domain>/api/send-image
```

`POST /api/send-image` forwards the image to the Graph API as a
message attachment and logs the send to the outbox like `/api/send`.
It respects Meta's 24-hour messaging window the same way: outside it
the Graph API refuses and the endpoint returns the error (no retry).

## Learning from Ahmad's replies / البوت بيتعلم من ردود أحمد

The bot learns from the replies Ahmad writes himself, with no one
intervening:

1. When Ahmad replies to a customer in Messenger, Meta POSTs a
   **message echo** to `/webhook`. The server stores each echo in
   `elnour:human-replies` (Redis) / `data/human-replies.json` (file
   fallback) with status `unlearned`, together with the customer's
   most recent messages (max 5) as context — so the learner knows what
   Ahmad was answering. Echoes are never queued as pending customer
   messages. The bot's own sends are also echoes; the server skips
   them by matching against the outbox log (same recipient + same text
   within 2 minutes), so the bot never "learns" from its own replies.
   For echoes to arrive at all, the Meta app's webhook must be
   subscribed to the **`message_echoes`** event (in addition to
   `messages`).
2. The watcher (`elnour-bot-pending` hook, every 30s) polls
   `GET /api/has-unlearned` alongside `/api/has-pending` and wakes
   Muse when unlearned replies exist (distinct wake reason, only when
   nothing is pending).
3. Muse fetches `GET /api/human-replies`, reads `knowledge.md`, and
   extracts ONLY facts Ahmad explicitly stated (a price, an address,
   availability yes/no, a delivery/payment detail, a reply rule).
   It NEVER infers or guesses. New facts are appended to the
   `## Learned from Ahmad's replies` section of `knowledge.md`, each
   with its source (customer question + Ahmad's reply + date).
4. If a learned fact CONFLICTS with existing knowledge, it is NOT
   applied — the old fact stays and the conflict is flagged for Ahmad
   in the worker's summary.
5. Muse then calls `POST /api/mark-learned` with the echo ids, so
   they are not processed again. No message is ever sent to a customer
   during a learning run.

```sh
# Unlearned replies (needs the API key)
curl -H "X-Api-Key: <MUSE_API_KEY>" https://<your-domain>/api/human-replies

# Public learning-queue check (no auth, count only — never message text)
curl https://<your-domain>/api/has-unlearned

# Mark replies learned after updating knowledge.md (needs the API key)
curl -X POST -H "X-Api-Key: <MUSE_API_KEY>" -H "Content-Type: application/json" \
  -d '{"ids": ["<echo mid>"], "learnings": "factory address recorded"}' \
  https://<your-domain>/api/mark-learned
```

## Full conversation context / سياق المحادثة الكامل

The server stores the FULL thread of every customer — not just the
unanswered messages — so the reply worker can understand short replies
("القاهرة", "9500 للمتر المسطح", "ايوه") from what was asked or quoted
earlier in the conversation, instead of flagging them `needs_human`
for lack of context.

- Storage: `elnour:thread:<psid>` (Redis) / `data/threads/<psid>.json`
  (file fallback), one entry per customer, capped at the last 50
  messages. Each entry is `{ id, sender, text, timestamp }`, sender
  `customer` (their messages) or `page` (the bot's and Ahmad's replies).
- Recorded from: inbound customer messages (`/webhook`), message
  echoes (Ahmad's replies AND the bot's own sends), `POST /api/reply`,
  `POST /api/send`, and `POST /api/send-image` (recorded as
  `[image: <filename>]`). A sent message is deduped by id: the Graph
  API result and the echo of the same message share one mid, so the
  echo does not create a second thread entry.
- Served: `GET /api/thread/<psid>` (X-Api-Key auth), and the `threads`
  map in `GET /api/pending` (keyed by sender PSID) so the worker gets
  each pending sender's thread in the same call.
- The reply worker (hook `elnour-bot-pending`, REPLY MODE) reads the
  full thread before drafting. Short replies are answered from the
  thread; `needs_human` is only for cases the thread still does not
  settle — never guess.
- Threads start accumulating at the deploy that introduced them. A
  thread's first read is seeded from the inbox, human-replies, and
  outbox stores so recent history is not lost; older conversations
  have no stored history before that.

```sh
# One customer's full thread (needs the API key)
curl -H "X-Api-Key: <MUSE_API_KEY>" https://<your-domain>/api/thread/<psid>
```

Flagged threads stay readable: `GET /api/needs-human` lists every
customer whose messages were marked `needs_human` — one entry per
customer with `psid`, the flagged `messages`, `last_message` and
`last_message_at`, and the `human_reason`. (`name` is always null:
Meta message events carry no customer name and the bot stores none.)
Read the full thread with `GET /api/thread/<psid>` — it already
returns `needs_human` threads once the PSID is known — and send an
approved reply with `POST /api/send` to that PSID.

## Notes

- **24-hour rule:** Meta only allows the bot to reply within 24 hours
  of the customer's last message. Older messages are flagged for Ahmad.
- **Storage:** `data/inbox.json` is a local JSON file — fine for testing
  and low volume. A real database (e.g. Railway Postgres) is a later
  upgrade if message volume grows.
- **Security:** set `APP_SECRET` in production so webhook signatures
  are verified. Rotate `MUSE_API_KEY` and `PAGE_ACCESS_TOKEN` if they
  ever leak.
