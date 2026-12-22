/*
 * Flightradar24 Airport Cams — Cloudflare Worker
 * Copyright (c) 2026 RJLcode (https://github.com/RJLcode). All rights reserved.
 * Proprietary and confidential — NOT open source. No part of this source code,
 * data, design, or documentation may be copied, modified, distributed, or used
 * in any form without explicit written permission. See the LICENSE file.
 */

// Lists the Flightradar24 airport cameras that are live on YouTube right now.
//   GET / -> {"updated":"<ISO time>","streams":[{"id":"<YouTube video ID>","title":".."}]}
//
// The cameras get a new video ID whenever a stream restarts, so the page asks for whatever is live
// instead of keeping a fixed list. Results are cached for 5 minutes per Cloudflare edge location.
//
// Needs one secret, a YouTube Data API v3 key: npx wrangler secret put YOUTUBE_KEY

// Every video on Flightradar24's YouTube channel (@Flightradar24DotCom), newest first
const FR24_UPLOADS = "UUcGI_kXwKl_QhyW9jK_8gIA";
const YT_API = "https://www.googleapis.com/youtube/v3/";
// A stream keeps its place in the list by start date, so one that has run for a year sits well down it.
// Each page is 50 videos and costs 2 of the key's 10,000 free daily quota units.
const PAGES = 3;
const CAMS_TTL = 300; // seconds

// Only the live site may read the list from a browser
const CORS = {
  "Access-Control-Allow-Origin": "https://rjlcode.github.io",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Vary": "Origin",
};
const CHECK_TIMEOUT_MS = 9000; // for all YouTube calls together; the page gives up on the worker after 10 s

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
}

async function youtube(env, signal, method, params) {
  const res = await fetch(YT_API + method + "?" + new URLSearchParams({ ...params, key: env.YOUTUBE_KEY }), { signal });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // e.g. "quotaExceeded". Only the short reason code is passed on, never the request URL, which holds the key.
    const err = data.error && data.error.errors && data.error.errors[0];
    throw new Error("YouTube returned " + res.status + (err && err.reason ? " (" + err.reason + ")" : ""));
  }
  return data;
}

async function findLiveStreams(env) {
  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const pages = [];
  let pageToken = "";
  for (let i = 0; i < PAGES; i++) {
    const page = await youtube(env, signal, "playlistItems", {
      part: "contentDetails", playlistId: FR24_UPLOADS, maxResults: "50", ...(pageToken && { pageToken }),
    });
    pages.push((page.items || []).map((v) => v.contentDetails.videoId));
    pageToken = page.nextPageToken;
    if (!pageToken) break;
  }

  const details = await Promise.all(pages.filter((ids) => ids.length).map((ids) =>
    youtube(env, signal, "videos", { part: "snippet", id: ids.join(","), fields: "items(id,snippet(title,liveBroadcastContent))" })));
  return details.flatMap((d) => d.items || [])
    .filter((v) => v.snippet.liveBroadcastContent === "live")
    .map((v) => ({ id: v.id, title: v.snippet.title || v.id }));
}

async function liveCams(env, ctx) {
  const cache = caches.default;
  const key = new Request("https://cams.cache/fr24");
  const hit = await cache.match(key);
  if (hit) {
    // Headers.set replaces the cached value. Spreading into a plain object would keep the cached lowercase
    // "access-control-allow-origin" next to ours and send both values in one header, which browsers reject.
    const headers = new Headers(hit.headers);
    for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
    headers.set("X-Cams-Cache", "HIT");
    return new Response(hit.body, { headers });
  }

  if (!env.YOUTUBE_KEY) return json({ error: "YOUTUBE_KEY is not configured" }, 500);
  const streams = await findLiveStreams(env);
  if (!streams.length) return json({ error: "no live streams found" }, 502);

  const out = json({ updated: new Date().toISOString(), streams }, 200, { "Cache-Control": "public, max-age=" + CAMS_TTL });
  ctx.waitUntil(cache.put(key, out.clone()));
  return out;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
    try {
      return await liveCams(env, ctx);
    } catch (err) {
      return json({ error: err.message }, 502);
    }
  },
};
