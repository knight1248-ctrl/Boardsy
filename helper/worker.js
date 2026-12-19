// Reedly helper: a tiny Cloudflare Worker that finds the photos on a page Reedly can't read from the phone.
// It only answers Reedly itself, it only returns photo links (it is not a general proxy), and it caches answers for 15 minutes.
//
// Call: https://YOUR-HELPER.workers.dev/?url=<page or feed link>[&after=<reddit page token>]
// Answer: { title, items: [{ img, link, title }], after }

const ALLOWED_ORIGINS = [
  "https://knight1248-ctrl.github.io",
  "http://localhost:8765",
];
const UA = "Mozilla/5.0 (compatible; ReedlyHelper/1.0; +https://knight1248-ctrl.github.io/Reedly/)";
const MAX_ITEMS = 40;

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "This helper only works for Reedly." }, 403, cors);

    const sync = new URL(request.url).pathname.match(/^\/sync\/([A-Za-z0-9]{24,64})$/);
    if (sync) return syncStore(request, env, sync[1], cors);
    const photo = new URL(request.url).pathname.match(/^\/photo\/([A-Za-z0-9]{24,64})\/([A-Za-z0-9_.-]{1,100})$/);
    if (photo) return photoStore(request, env, photo[1], photo[2], cors);

    const q = new URL(request.url).searchParams;
    let target;
    try { target = new URL(q.get("url") || ""); } catch { return json({ error: "Send a full link, starting with https://" }, 400, cors); }
    if (!/^https?:$/.test(target.protocol) || isPrivate(target.hostname)) return json({ error: "That link can't be used." }, 400, cors);
    const after = (q.get("after") || "").slice(0, 40);

    const cacheKey = new Request("https://reedly-cache/" + encodeURIComponent(target.href) + "/" + encodeURIComponent(after));
    const cache = caches.default;
    const hit = await cache.match(cacheKey);
    if (hit) { const r = new Response(hit.body, hit); for (const [k, v] of Object.entries(cors)) r.headers.set(k, v); return r; }

    let out;
    try {
      const host = target.hostname.replace(/^www\.|^old\.|^m\./, "");
      if (host === "reddit.com") out = await reddit(target, after);
      else if (host.endsWith("pinterest.com") || /^pin\.it$/.test(host)) out = await pinterest(target);
      else if (host === "flickr.com") out = await flickr(target);
      else out = await page(target);
    } catch (e) {
      return json({ error: "Couldn't read that page: " + String(e.message || e).slice(0, 120) }, 502, cors);
    }
    out.items = dedupe(out.items).slice(0, MAX_ITEMS);
    const res = json(out, 200, { ...cors, "Cache-Control": "public, max-age=900" });
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  },
};

// ---- Sync: one private copy of a person's hearts, boards and sources per sync code, kept in Cloudflare KV ----
// The sync code is long and random, so only phones that were given it can read or change that copy.
async function syncStore(request, env, id, cors) {
  if (!env.SYNC) return json({ error: "Sync isn't set up in Cloudflare yet (add the SYNC storage to the helper)." }, 501, cors);
  const key = "s:" + id;
  if (request.method === "GET") {
    const v = await env.SYNC.get(key, "arrayBuffer");
    if (!v) return json({ error: "Nothing synced yet." }, 404, cors);
    return new Response(v, { headers: { ...cors, "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
  }
  if (request.method === "PUT") {
    const body = await request.arrayBuffer();
    if (body.byteLength > 20e6) return json({ error: "Too much to sync." }, 413, cors);
    await env.SYNC.put(key, body);
    return json({ ok: true }, 200, cors);
  }
  return json({ error: "Not allowed." }, 405, cors);
}

// ---- Saved photos: one picture per saved photo, kept in Cloudflare R2 under the sync code ----
async function photoStore(request, env, id, k, cors) {
  if (!env.PHOTOS) return json({ error: "Photo storage isn't set up in Cloudflare yet (add the PHOTOS storage to the helper)." }, 501, cors);
  const key = "p/" + id + "/" + k;
  if (request.method === "GET") {
    const o = await env.PHOTOS.get(key);
    if (!o) return json({ error: "Not uploaded yet." }, 404, cors);
    return new Response(o.body, { headers: { ...cors, "Content-Type": o.httpMetadata?.contentType || "image/jpeg", "Cache-Control": "private, max-age=86400" } });
  }
  if (request.method === "PUT") {
    const type = request.headers.get("Content-Type") || "";
    if (!/^image\/(jpeg|png|webp)$/.test(type)) return json({ error: "Only photos can be stored." }, 415, cors);
    const body = await request.arrayBuffer();
    if (body.byteLength > 10e6) return json({ error: "That photo is too big." }, 413, cors);
    await env.PHOTOS.put(key, body, { httpMetadata: { contentType: type } });
    return json({ ok: true }, 200, cors);
  }
  if (request.method === "DELETE") { await env.PHOTOS.delete(key); return json({ ok: true }, 200, cors); }
  return json({ error: "Not allowed." }, 405, cors);
}

// ---- Reddit: a subreddit or user, newest-hot photo posts ----
async function reddit(u, after) {
  const path = u.pathname.replace(/\/+$/, "").replace(/\.(json|rss)$/, "") || "/r/pics";
  const r = await get("https://www.reddit.com" + path + "/.json?limit=50&raw_json=1" + (after ? "&after=" + encodeURIComponent(after) : ""));
  const d = await r.json(), items = [];
  for (const c of d?.data?.children || []) {
    const p = c.data || {};
    if (p.over_18 || p.is_video) continue;
    const link = "https://www.reddit.com" + (p.permalink || "");
    if (p.is_gallery && p.media_metadata) {
      for (const g of p.gallery_data?.items || []) { const m = p.media_metadata[g.media_id]; const s = m?.s?.u; if (s && m.e === "Image") items.push({ img: s, link, title: p.title }); }
    } else if (/\.(jpe?g|png|webp)(\?|$)/i.test(p.url || "") || p.post_hint === "image") {
      items.push({ img: p.url, link, title: p.title });
    }
  }
  return { title: d?.data?.children?.[0]?.data?.subreddit_name_prefixed || path, items, after: d?.data?.after || null };
}

// ---- Pinterest: a board or a user's pins, through their public RSS feed ----
async function pinterest(u) {
  let path = u.pathname.replace(/\/+$/, "").replace(/\.rss$/, "");
  if (/\/pin\//.test(path)) return page(u);
  const parts = path.split("/").filter(Boolean);
  const feed = "https://www.pinterest.com/" + parts.slice(0, 2).join("/") + (parts.length >= 2 ? ".rss" : "/feed.rss");
  return rss(await head(await get(feed)), "Pinterest · " + parts.slice(0, 2).join("/"), x => x.replace(/\/\d+x\//, "/736x/").replace(/\/236x\//, "/736x/"));
}

// ---- Flickr: a user's or group's public photos, through Flickr's public feed ----
async function flickr(u) {
  const m = u.pathname.match(/\/(photos|groups)\/([^/]+)/);
  if (!m) return page(u);
  const feedUrl = m[1] === "groups" ? "https://www.flickr.com/services/feeds/groups_pool.gne?format=rss2&id=" : "https://www.flickr.com/services/feeds/photos_public.gne?format=rss2&id=";
  let id = m[2];
  if (!/@N\d+$/.test(id)) {   // a vanity name: the page itself carries the numeric id
    const html = await (await get(u.href)).text(); const n = html.match(/"nsid":"([0-9]+@N[0-9]+)"/); if (n) id = n[1];
  }
  return rss(await head(await get(feedUrl + encodeURIComponent(id))), "Flickr · " + m[2], x => x.replace(/_[mstnqz]\.jpg$/, "_b.jpg"));
}

// ---- Any page: an RSS/Atom feed, or the photos on a web page ----
async function page(u) {
  const r = await get(u.href), type = r.headers.get("content-type") || "", text = await head(r);
  if (/xml|rss|atom/.test(type) || /^\s*<\?xml|<rss[\s>]|<feed[\s>]/i.test(text.slice(0, 500))) return rss(text, u.hostname);
  const items = [], title = (text.match(/<title[^>]*>([^<]{1,120})/i) || [])[1] || u.hostname;
  // a page that points to its own feed: use that, it lists far more photos
  const feed = text.match(/<link[^>]+type=["']application\/(rss|atom)\+xml["'][^>]*href=["']([^"']+)["']/i);
  if (feed) { try { const f = await rss(await head(await get(new URL(feed[2], u).href)), title.trim()); if (f.items.length >= 3) return f; } catch {} }
  for (const m of text.matchAll(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]*content=["']([^"']+)["']/gi)) items.push({ img: abs(m[1], u), link: u.href });
  for (const m of text.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    if (/\b(width|height)=["']?([0-9]{1,2})["'\s>]/i.test(tag)) continue;   // icons and spacers
    const srcset = (tag.match(/\b(?:data-)?srcset=["']([^"']+)["']/i) || [])[1];
    let src = srcset ? srcset.split(",").map(s => s.trim().split(/\s+/)).sort((a, b) => parseInt(b[1] || 0) - parseInt(a[1] || 0))[0][0] : (tag.match(/\b(?:data-src|data-lazy-src|src)=["']([^"']+)["']/i) || [])[1];
    if (!src || /^data:|\.svg(\?|$)|logo|icon|avatar|sprite|pixel|spacer|emoji|badge/i.test(src)) continue;
    items.push({ img: abs(src, u), link: u.href });
  }
  return { title: title.trim(), items };
}

function rss(xml, title, fix = x => x) {
  const items = [], name = (xml.match(/<title>(?:<!\[CDATA\[)?([^<\]]{1,120})/i) || [])[1];
  for (const block of xml.split(/<item[\s>]|<entry[\s>]/i).slice(1)) {
    const link = decode((block.match(/<link>([^<]+)<\/link>/i) || block.match(/<link[^>]+href=["']([^"']+)["']/i) || [])[1] || "");
    const t = decode((block.match(/<title>(?:<!\[CDATA\[)?([^<\]]*)/i) || [])[1] || "");
    const imgs = [
      ...[...block.matchAll(/<media:content[^>]+url=["']([^"']+)["']/gi)].map(m => m[1]),
      ...[...block.matchAll(/<media:thumbnail[^>]+url=["']([^"']+)["']/gi)].map(m => m[1]),
      ...[...block.matchAll(/<enclosure[^>]+url=["']([^"']+)["'][^>]+type=["']image/gi)].map(m => m[1]),
      ...[...decode(block).matchAll(/<img[^>]+src=["']([^"']+)["']/gi)].map(m => m[1]),
    ];
    if (imgs[0]) items.push({ img: fix(decode(imgs[0])), link, title: t });
  }
  return { title: name ? decode(name).trim() : title, items };
}

// Read only the start of a page: huge feeds (Gear Patrol is 3 MB) would use up the free plan's time limit, and the newest photos come first anyway.
async function head(r, max = 300000) {
  const reader = r.body.getReader(), dec = new TextDecoder(); let out = "";
  while (out.length < max) { const { done, value } = await reader.read(); if (done) break; out += dec.decode(value, { stream: true }); }
  reader.cancel().catch(() => {});
  return out.slice(0, max);
}
async function get(url) {
  const r = await fetch(url, { headers: { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml,application/xml,application/json;q=0.9,*/*;q=0.8" }, redirect: "follow", cf: { cacheTtl: 600 } });
  if (!r.ok) throw new Error("the site answered " + r.status);
  return r;
}
const decode = s => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x2F;/gi, "/");
const abs = (s, base) => { try { return new URL(decode(s), base).href; } catch { return s; } };
const dedupe = items => { const seen = new Set(); return items.filter(i => i.img && /^https:\/\//.test(i.img) && !seen.has(i.img) && seen.add(i.img)); };
const isPrivate = h => /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|169\.254\.|\[?::1\]?$|.*\.local$|.*\.internal$)/i.test(h);
const json = (o, status, headers) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
