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

## Notes

- **24-hour rule:** Meta only allows the bot to reply within 24 hours
  of the customer's last message. Older messages are flagged for Ahmad.
- **Storage:** `data/inbox.json` is a local JSON file — fine for testing
  and low volume. A real database (e.g. Railway Postgres) is a later
  upgrade if message volume grows.
- **Security:** set `APP_SECRET` in production so webhook signatures
  are verified. Rotate `MUSE_API_KEY` and `PAGE_ACCESS_TOKEN` if they
  ever leak.
