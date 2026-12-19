# Reedly helper

A tiny Cloudflare Worker that lets Reedly pull photos from subreddits, Pinterest boards, Flickr pages, RSS feeds and ordinary web pages. Phones can't read those sites directly because the browser blocks it, so the helper reads the page and sends back only the photo links.

- Answers only Reedly (github.io), not other sites.
- Returns photo links only. It doesn't act as a general proxy, and private and local addresses are refused.
- Skips Reddit posts marked NSFW. Reedly filters adult tags on top of that.
- Caches each answer for 15 minutes, which keeps it well inside Cloudflare's free plan (100,000 requests a day).

## Setup (about 5 minutes, free)

1. Sign up at dash.cloudflare.com. The free plan is enough.
2. Go to **Workers & Pages → Create → Start with Hello World**. Name it `reedly-helper` and press **Deploy**.
3. Press **Edit code**. Delete everything there and paste in all of [`worker.js`](worker.js), then press **Deploy**.
4. Copy the address it shows, which looks like `https://reedly-helper.yourname.workers.dev`.
5. In Reedly, open the **Test** tab, paste the address into the helper box and press **Save**.

To make the helper built in for everyone, put its address in `HELPER_DEFAULT` in `index.html`.
