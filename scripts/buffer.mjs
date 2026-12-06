#!/usr/bin/env node
// Schedules A Mother's Passion ads to Buffer (Facebook + TikTok).
//
// Commands:
//   node scripts/buffer.mjs discover            List the Buffer channels this token can post to.
//   node scripts/buffer.mjs check               Fail (exit 1) unless every slot left today and all of tomorrow is scheduled on every channel.
//   node scripts/buffer.mjs fill [days]         Queue 5 posts/day (2 single, 2 carousel, 1 educational) from today through N days ahead (default 14),
//                                               stopping at Buffer's queue limit. Safe to run repeatedly.
//
// Env:
//   BUFFER_ACCESS_TOKEN  required
//   IMAGE_BASE_URL       public base URL for ads/images (default: raw.githubusercontent.com on main)
//   DRY_RUN=1            print what would be scheduled without calling Buffer
//   CHANNEL_SERVICES     comma list of Buffer services to post to (default: facebook,tiktok)

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const TZ = "America/Vancouver";
// Peak phone-use times (Vancouver local): morning scroll, lunch, after work, evening wind-down.
// 15:30 is school pickup / afternoon break, added Dec 2026 for 5 posts a day.
const SLOTS = ["07:30", "12:15", "15:30", "17:30", "20:30"];
// What runs in each slot (Hunter, Dec 2026): 2 regular single-image posts, 2 carousels, 1 educational.
const SLOT_KIND = { "07:30": "single", "12:15": "carousel", "15:30": "info", "17:30": "single", "20:30": "carousel" };

const TOKEN = process.env.BUFFER_ACCESS_TOKEN || "";
const DRY = process.env.DRY_RUN === "1";
const SERVICES = (process.env.CHANNEL_SERVICES || "facebook,tiktok").split(",").map((s) => s.trim().toLowerCase());
const IMAGE_BASE =
  process.env.IMAGE_BASE_URL ||
  "https://raw.githubusercontent.com/HunterDBN/mothers-passion-ads/main/ads/images";

const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));
const writeJson = (p, v) => fs.writeFileSync(path.join(ROOT, p), JSON.stringify(v, null, 2) + "\n");

// ---------- time helpers ----------
function vancouverToUtc(dateStr, hhmm) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const fmt = (tz) => new Date(new Date(guess).toLocaleString("en-US", { timeZone: tz }));
  const offset = fmt("UTC") - fmt(TZ); // ms that Vancouver is behind UTC
  return new Date(guess + offset);
}
function vancouverToday() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return parts; // YYYY-MM-DD
}

// ---------- Buffer API (GraphQL first, legacy v1 fallback) ----------
const GQL_ENDPOINTS = ["https://api.buffer.com", "https://api.buffer.com/graphql"];
let gqlEndpoint = null;

async function gql(query, variables = {}) {
  const tries = gqlEndpoint ? [gqlEndpoint] : GQL_ENDPOINTS;
  let lastErr;
  for (const url of tries) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ query, variables }),
      });
      const text = await res.text();
      let body;
      try { body = JSON.parse(text); } catch { throw new Error(`HTTP ${res.status} non-JSON from ${url}: ${text.slice(0, 200)}`); }
      if (!res.ok && !body.data) throw new Error(`HTTP ${res.status} from ${url}: ${JSON.stringify(body).slice(0, 400)}`);
      gqlEndpoint = url;
      if (body.errors?.length) throw new Error(`GraphQL errors: ${JSON.stringify(body.errors).slice(0, 800)}`);
      return body.data;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

async function v1(method, pathname, form) {
  const url = new URL(`https://api.bufferapp.com/1/${pathname}`);
  url.searchParams.set("access_token", TOKEN);
  const init = { method };
  if (form) {
    init.headers = { "Content-Type": "application/x-www-form-urlencoded" };
    init.body = new URLSearchParams(form).toString();
  }
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`v1 ${pathname} HTTP ${res.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

let apiMode = null; // "gql" | "v1"

async function listChannels() {
  try {
    const data = await gql(`query { account { organizations { id name } } }`);
    const orgs = data.account.organizations || [];
    const out = [];
    for (const org of orgs) {
      const d = await gql(
        `query Channels($input: ChannelsInput!) { channels(input: $input) { id name service } }`,
        { input: { organizationId: org.id } },
      );
      for (const c of d.channels || []) out.push({ id: c.id, name: c.name, service: String(c.service).toLowerCase(), org: org.name });
    }
    apiMode = "gql";
    return out;
  } catch (e) {
    console.log(`GraphQL API unavailable (${e.message}). Trying legacy v1 API.`);
  }
  const profiles = await v1("GET", "profiles.json");
  apiMode = "v1";
  return profiles.map((p) => ({ id: p.id, name: p.formatted_username || p.service_username, service: String(p.service).toLowerCase() }));
}

async function createPost(channel, text, imageUrls, dueAt) {
  const urls = [].concat(imageUrls);
  const imageUrl = urls[0];
  if (apiMode === "v1") {
    const form = {
      "profile_ids[]": channel.id,
      text,
      "media[photo]": imageUrl,
      "media[thumbnail]": imageUrl,
      scheduled_at: dueAt.toISOString(),
    };
    const r = await v1("POST", "updates/create.json", form);
    if (!r.success) throw new Error(`v1 create failed: ${JSON.stringify(r).slice(0, 400)}`);
    return r.updates?.[0]?.id;
  }
  const input = {
    text,
    channelId: channel.id,
    schedulingType: "automatic",
    needsApproval: false,
    mode: "customScheduled",
    dueAt: dueAt.toISOString(),
    assets: urls.slice(0, 10).map((url) => ({ image: { url } })), // carousel: up to 10 images, in order
  };
  if (channel.service === "facebook") input.metadata = { facebook: { type: "post" } };
  // TikTok photo posts reject the isAiGenerated flag, so only the title is sent.
  if (channel.service === "tiktok") input.metadata = { tiktok: { title: text.split("\n")[0].slice(0, 90) } };
  const d = await gql(
    `mutation Create($input: CreatePostInput!) {
      createPost(input: $input) {
        ... on PostActionSuccess { post { id dueAt } }
        ... on MutationError { message }
      }
    }`,
    { input },
  );
  const r = d.createPost;
  if (r?.message) throw new Error(`createPost: ${r.message}`);
  return r?.post?.id;
}

// ---------- commands ----------
async function describeType(name) {
  try {
    const d = await gql(`query T($n: String!) { __type(name: $n) { name kind inputFields { name type { kind name ofType { kind name ofType { kind name } } } } } }`, { n: name });
    const t = d.__type;
    if (!t) return console.log(`  type ${name}: not found`);
    const show = (ty) => (ty ? `${ty.kind === "NON_NULL" ? "!" : ty.kind === "LIST" ? "[]" : ""}${ty.name || ""}${ty.ofType ? show(ty.ofType) : ""}` : "");
    console.log(`  type ${name}: ${(t.inputFields || []).map((f) => `${f.name}:${show(f.type)}`).join(", ")}`);
  } catch (e) {
    console.log(`  type ${name}: introspection failed (${e.message.slice(0, 120)})`);
  }
}

async function discover() {
  const channels = await listChannels();
  console.log(`API mode: ${apiMode}${gqlEndpoint ? ` (${gqlEndpoint})` : ""}`);
  console.log(`Found ${channels.length} channel(s):`);
  for (const c of channels) console.log(`  - ${c.service}: ${c.name} [${c.id}]`);
  const targets = channels.filter((c) => SERVICES.includes(c.service));
  if (apiMode === "gql") {
    for (const n of ["CreatePostInput", "AssetInput", "AssetsInput", "ImageAssetInput", "PostInputMetaData", "FacebookPostMetadataInput", "TikTokPostMetadataInput"]) await describeType(n);
  }
  console.log(`Will post to: ${targets.map((c) => `${c.service}:${c.name}`).join(", ") || "NONE"}`);
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

const isLimitError = (msg) => /limit|maximum|max(imum)? (number|posts)|queue (is )?full|upgrade|too many/i.test(msg);

function loadState() {
  const st = readJson("ads/state.json");
  st.slots ||= {};
  // Migrate the first version, which only tracked whole days (ads 1-4 on both channels).
  if (Array.isArray(st.scheduled_days)) {
    for (const day of st.scheduled_days) {
      SLOTS.forEach((slot, i) => {
        st.slots[`${day} ${slot}`] ||= { ad: null, done: ["facebook", "tiktok"] };
      });
    }
    delete st.scheduled_days;
  }
  return st;
}

// Fill every slot from today through `days` days ahead, skipping slots already queued.
// Stops cleanly when Buffer refuses because the queue limit is reached; the next run
// (every few hours) picks up where it left off as posts go out and free up room.
async function fill(daysArg) {
  const days = Number(daysArg || process.env.FILL_DAYS || 14);
  const { ads: legacy, hashtags } = readJson("ads/ads.json");
  // Generated catalog ads (scripts/generate.mjs) are used in order; the original
  // Canva ads are the fallback if none are ready.
  const genPath = path.join(ROOT, "ads/generated.json");
  const generated = fs.existsSync(genPath) ? readJson("ads/generated.json").ads : [];
  const ads = [...generated, ...legacy];
  const skip = new Set(fs.existsSync(path.join(ROOT, "ads/skip.json")) ? readJson("ads/skip.json") : []);
  const state = loadState();
  // Per-kind position in generated.json (older state had one gen_next counter for singles only).
  const nextKind = { single: 0, carousel: 0, info: 0, ...(state.gen_next_by_kind || {}) };
  if (!state.gen_next_by_kind && state.gen_next) nextKind.single = generated.slice(0, state.gen_next).filter((a) => (a.slot || "single") === "single").length;
  const channels = DRY
    ? SERVICES.map((s) => ({ service: s, name: "dry-run", id: "-" }))
    : (await listChannels()).filter((c) => SERVICES.includes(c.service));
  if (channels.length === 0) throw new Error(`No ${SERVICES.join("/")} channels found in Buffer.`);

  // Self-repair: a slot marked done whose post is no longer scheduled in Buffer (it failed,
  // or was deleted) is re-queued. Only when Buffer could be read in full, to avoid duplicates.
  if (!DRY) {
    try {
      const have = await scheduledInBuffer(channels);
      const cutoff = Date.now() + GRACE_MS;
      const gaps = [];
      let matched = 0;
      for (const [key, rec] of Object.entries(state.slots)) {
        const due = vancouverToUtc(key.slice(0, 10), key.slice(11)).getTime();
        if (due <= cutoff || !SLOTS.includes(key.slice(11))) continue;
        for (const ch of channels) {
          if (!(rec.done || []).includes(ch.service)) continue;
          if (covers(have[ch.id], due)) matched += 1; else gaps.push([key, rec, ch]);
        }
      }
      // Sanity guard: if nothing we scheduled can be matched, the comparison itself is off; don't touch anything.
      if (gaps.length && !matched) console.log(`::warning::None of ${gaps.length} scheduled slots matched Buffer's queue; skipping self-repair.`);
      else for (const [key, rec, ch] of gaps) {
        console.log(`::warning::${key} ${ch.service} was marked scheduled but is not in Buffer. Re-queuing it.`);
        rec.done = rec.done.filter((s) => s !== ch.service);
      }
    } catch (e) {
      console.log(`::warning::Could not read Buffer's queue for self-repair: ${e.message.slice(0, 200)}`);
    }
  }
  const today = vancouverToday();
  const now = Date.now();
  let created = 0;
  let limitHit = null;
  let lastCovered = null;
  const failures = [];

  outer: for (let i = 0; i < days; i++) {
    const date = addDays(today, i);
    for (const slot of SLOTS) {
      const key = `${date} ${slot}`;
      const due = vancouverToUtc(date, slot);
      const rec = state.slots[key];
      const pending = channels.filter((c) => !(rec?.done || []).includes(c.service));
      if (pending.length === 0) { lastCovered = key; continue; }
      if (due.getTime() < now + 10 * 60 * 1000) continue;
      const entry = rec || { ad: null, done: [] };
      if (!entry.ad) {
        // Next generated ad of this slot's kind; a single if none of that kind is ready.
        let picked = null;
        for (const kind of [SLOT_KIND[slot] || "single", "single"]) {
          const list = generated.filter((a) => (a.slot || "single") === kind);
          let gi = nextKind[kind] || 0;
          while (gi < list.length && skip.has(list[gi].id)) gi += 1; // ads pulled by hand (ads/skip.json)
          if (gi < list.length) { picked = list[gi]; nextKind[kind] = gi + 1; break; }
        }
        state.gen_next_by_kind = nextKind;
        if (picked) {
          entry.ad = picked.id;
        } else {
          entry.ad = legacy[state.next_index % legacy.length].id;
          state.next_index = (state.next_index + 1) % legacy.length;
        }
      }
      state.slots[key] = entry;
      const ad = ads.find((a) => a.id === entry.ad) || ads[0];
      const text = `${ad.caption}\n\n${hashtags} ${ad.tags || ""}`.trim();
      const base = IMAGE_BASE.replace(/\/images\/?$/, "");
      const imageUrl = ad.images
        ? ad.images.map((im) => `${base}/${im}`)
        : ad.image
          ? `${base}/${ad.image}`
          : `${IMAGE_BASE}/${ad.id}.jpg`;
      for (const ch of pending) {
        const label = `${key} ${TZ} -> ${ch.service}:${ch.name} :: ${ad.id}`;
        if (DRY) { console.log(`[dry] ${label}`); entry.done.push(ch.service); continue; }
        try {
          const id = await createPost(ch, text, imageUrl, due);
          entry.done.push(ch.service);
          created += 1;
          console.log(`Scheduled ${label} (post ${id})`);
        } catch (e) {
          if (isLimitError(e.message)) {
            limitHit = `${ch.service}: ${e.message}`;
            console.log(`Queue limit reached at ${label}: ${e.message}`);
            break outer;
          }
          console.log(`FAILED ${label}: ${e.message}`);
          failures.push(label);
        }
      }
      if (channels.every((c) => entry.done.includes(c.service))) lastCovered = key;
    }
  }

  // Forget slots more than a week old so the file stays small.
  const cutoff = addDays(today, -7);
  for (const k of Object.keys(state.slots)) if (k.slice(0, 10) < cutoff) delete state.slots[k];
  if (!DRY) writeJson("ads/state.json", state);

  console.log(`Created ${created} post(s). Queue now covers through: ${lastCovered || "nothing yet"} (${TZ}).`);
  if (limitHit) console.log(`Stopped at Buffer's queue limit (${limitHit}). Will top up on the next run.`);
  if (failures.length) { console.log(`${failures.length} failure(s).`); process.exitCode = 1; }
}

// Every scheduled post in Buffer for these channels: { channelId: Set(dueAt ms) }.
// Throws if Buffer can't be read, so callers never act on a partial picture.
// Buffer may round times slightly, so a slot counts as covered within 2 minutes.
const covers = (set, ms) => [...set].some((t) => Math.abs(t - ms) <= 2 * 60 * 1000);
async function scheduledInBuffer(channels) {
  const out = Object.fromEntries(channels.map((c) => [c.id, new Set()]));
  const data = await gql(`query { account { organizations { id } } }`);
  for (const org of data.account.organizations || []) {
    let after = null;
    for (let page = 0; ; page++) {
      if (page >= 40) throw new Error("too many pages of scheduled posts");
      const d = await gql(
        `query Q($input: PostsInput!, $first: Int, $after: String) { posts(input: $input, first: $first, after: $after) { edges { node { id channelId dueAt } } pageInfo { hasNextPage endCursor } } }`,
        { first: 50, after, input: { organizationId: org.id, filter: { status: ["scheduled"], channelIds: channels.map((c) => c.id) }, sort: [{ field: "dueAt", direction: "asc" }] } },
      );
      for (const e of d.posts?.edges || []) out[e.node.channelId]?.add(new Date(e.node.dueAt).getTime());
      if (!d.posts?.pageInfo?.hasNextPage) break;
      after = d.posts.pageInfo.endCursor;
    }
  }
  return out;
}

// Slots that must already be in Buffer: every slot left today (more than GRACE away)
// and all of tomorrow, Vancouver time. With 5 a day this is at most 10 per channel,
// which always fits Buffer's free-plan cap of 10 scheduled posts per channel.
const GRACE_MS = 30 * 60 * 1000;
function requiredSlots() {
  const today = vancouverToday();
  const now = Date.now();
  const out = [];
  for (const date of [today, addDays(today, 1)]) {
    for (const slot of SLOTS) {
      const due = vancouverToUtc(date, slot);
      if (due.getTime() > now + GRACE_MS) out.push({ key: `${date} ${slot}`, date, due });
    }
  }
  return out;
}

// Health check: every required slot (rest of today + all of tomorrow) must have a
// scheduled post in Buffer on every channel. Any gap fails the run (red X, GitHub email).
async function check() {
  const channels = (await listChannels()).filter((c) => SERVICES.includes(c.service));
  if (channels.length < SERVICES.length) {
    console.log(`::error::Only found ${channels.map((c) => c.service).join(",") || "no"} channel(s) in Buffer; expected ${SERVICES.join(",")}. Reconnect the missing channel in Buffer.`);
    process.exitCode = 1;
  }
  let have;
  try {
    have = await scheduledInBuffer(channels);
  } catch (e) {
    console.log(`::error::Could not read scheduled posts from Buffer: ${e.message.slice(0, 300)}`);
    process.exitCode = 1;
    return;
  }
  const req = requiredSlots();
  for (const ch of channels) {
    const set = have[ch.id];
    const byDay = {};
    const missing = [];
    for (const r of req) {
      const ok = covers(set, r.due.getTime());
      byDay[r.date] ||= { ok: 0, need: 0 };
      byDay[r.date].need += 1;
      if (ok) byDay[r.date].ok += 1; else missing.push(r.key);
    }
    const days = Object.entries(byDay).map(([d, v]) => `${d}: ${v.ok}/${v.need}`).join(", ");
    const label = `${ch.service}:${ch.name.trim()} (${set.size} scheduled in total)`;
    if (missing.length) { console.log(`::error::MISSING POSTS ${label}. ${days}. Missing: ${missing.join(", ")} (${TZ})`); process.exitCode = 1; }
    else console.log(`OK ${label}. ${days} (${TZ})`);
  }
}

const [cmd, arg] = process.argv.slice(2);
if (!TOKEN && !DRY) { console.error("BUFFER_ACCESS_TOKEN is not set"); process.exit(1); }
if (cmd === "discover") await discover();
else if (cmd === "fill" || cmd === "schedule-day") await fill(arg);
else if (cmd === "check") await check();
else { console.error("usage: buffer.mjs discover | fill [days] | check"); process.exit(2); }
