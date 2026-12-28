#!/usr/bin/env node
// Schedules A Mother's Passion ads to Buffer (Facebook + TikTok).
//
// Commands:
//   node scripts/buffer.mjs discover            List the Buffer channels this token can post to.
//   node scripts/buffer.mjs purge               Delete scheduled posts whose ad is off-brand (old look) and free their slots.
//   node scripts/buffer.mjs check               Fail (exit 1) if any channel has fewer than MIN_QUEUED posts scheduled.
//   node scripts/buffer.mjs fill [days]         Queue 5 posts/day (3 explainer carousels, 1 category carousel, 1 single) from today through N days ahead (default 14),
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
// What runs in each slot (Hunter, Dec 8 2026: carousel-first, explaining each product):
// 3 explainer carousels (what it does / how to use / why buy), 1 category carousel, 1 single.
const SLOT_KIND = { "07:30": "explain", "12:15": "explain", "15:30": "carousel", "17:30": "single", "20:30": "explain" };
// Holiday sale (Hunter, Dec 13 2026): 8 posts a day spread through the day, Christmas look,
// sale-focused, through HOLIDAY_END (Vancouver date). After that the normal 5 come back.
const HOLIDAY_END = "2026-12-28";
const HOLIDAY_SLOTS = ["07:00", "09:00", "11:00", "13:00", "15:00", "17:00", "19:00", "21:00"];
const HOLIDAY_KIND = { "07:00": "xmas", "09:00": "xmas", "11:00": "xmas-single", "13:00": "xmas", "15:00": "xmas-car", "17:00": "xmas", "19:00": "xmas", "21:00": "xmas" };
const isHoliday = (date) => date <= HOLIDAY_END;
const slotsFor = (date) => (isHoliday(date) ? HOLIDAY_SLOTS : SLOTS);
const kindsFor = (date, slot) => (isHoliday(date)
  ? [HOLIDAY_KIND[slot], "xmas", "xmas-car", "xmas-single", "explain", "carousel", "single"]
  : [SLOT_KIND[slot] || "single", "explain", "carousel", "single"]);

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

// ---------- brand gate ----------
// Only ads rendered by scripts/generate.mjs in the current look (STYLE there) may be posted:
// those passed its brand check (logo, name, slogan, website inside the platform-safe area).
const MIN_STYLE = 3;
function onBrand(ad) {
  if (!ad || (ad.style || 1) < MIN_STYLE) return false;
  return (ad.images || [ad.image]).every((im) => im && fs.existsSync(path.join(ROOT, "ads", im)));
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
  const state = loadState();
  // Per-kind position in generated.json (older state had one gen_next counter for singles only).
  const nextKind = { single: 0, carousel: 0, info: 0, explain: 0, xmas: 0, "xmas-car": 0, "xmas-single": 0, ...(state.gen_next_by_kind || {}) };
  if (!state.gen_next_by_kind && state.gen_next) nextKind.single = generated.slice(0, state.gen_next).filter((a) => (a.slot || "single") === "single").length;
  const channels = DRY
    ? SERVICES.map((s) => ({ service: s, name: "dry-run", id: "-" }))
    : (await listChannels()).filter((c) => SERVICES.includes(c.service));
  if (channels.length === 0) throw new Error(`No ${SERVICES.join("/")} channels found in Buffer.`);

  const today = vancouverToday();
  const now = Date.now();
  let created = 0;
  let limitHit = null;
  // While supplier videos are on (scripts/videos.mjs), leave them some of Buffer's 10 queue places per channel.
  const videos = readJson("videos/config.json");
  const cap = videos.enabled ? videos.image_queue_cap : Infinity;
  const queued = {};
  if (!DRY && videos.enabled) for (const p of await scheduledPosts(channels)) queued[p.channelId] = (queued[p.channelId] || 0) + 1;
  let lastCovered = null;
  const failures = [];

  outer: for (let i = 0; i < days; i++) {
    const date = addDays(today, i);
    for (const slot of slotsFor(date)) {
      const key = `${date} ${slot}`;
      const due = vancouverToUtc(date, slot);
      const rec = state.slots[key];
      const pending = channels.filter((c) => !(rec?.done || []).includes(c.service));
      if (pending.length === 0) { lastCovered = key; continue; }
      if (due.getTime() < now + 10 * 60 * 1000) continue;
      const entry = rec || { ad: null, done: [] };
      // A slot holding an off-brand ad that no channel has posted yet gets a new ad.
      if (entry.ad && !entry.done.length && !onBrand(generated.find((a) => a.id === entry.ad))) entry.ad = null;
      if (!entry.ad) {
        // Next on-brand generated ad of this slot's kind, else of another kind. Never the old
        // Canva ads and never an ad made before the current look (Hunter, Dec 12).
        let picked = null;
        for (const kind of kindsFor(date, slot)) {
          const list = generated.filter((a) => (a.slot || "single") === kind);
          let gi = nextKind[kind] || 0;
          while (gi < list.length && !onBrand(list[gi])) gi += 1;
          if (gi < list.length) { picked = list[gi]; nextKind[kind] = gi + 1; break; }
          nextKind[kind] = gi;
        }
        state.gen_next_by_kind = nextKind;
        if (!picked) {
          console.log(`::error::No on-brand ad ready for ${key}; left empty rather than post an off-brand image.`);
          failures.push(key);
          continue;
        }
        entry.ad = picked.id;
      }
      state.slots[key] = entry;
      const ad = ads.find((a) => a.id === entry.ad);
      if (!onBrand(ad)) {
        console.log(`::error::${key} holds ${entry.ad}, which is not on-brand; not posting it. Run purge.`);
        failures.push(key);
        continue;
      }
      const text = `${ad.caption}\n\n${hashtags} ${ad.tags || ""}`.trim();
      const base = IMAGE_BASE.replace(/\/images\/?$/, "");
      const imageUrl = ad.images
        ? ad.images.map((im) => `${base}/${im}`)
        : ad.image
          ? `${base}/${ad.image}`
          : `${IMAGE_BASE}/${ad.id}.jpg`;
      // Buffer fetches images from GitHub; make sure they are really there first.
      if (!DRY) {
        const urls = Array.isArray(imageUrl) ? imageUrl : [imageUrl];
        const missing = [];
        for (const u of urls) { try { const r = await fetch(u, { method: "HEAD" }); if (!r.ok) missing.push(u); } catch { missing.push(u); } }
        if (missing.length) {
          console.log(`::error::${key} ${ad.id}: ${missing.length} image(s) not reachable yet (${missing[0]}); not scheduling it this run.`);
          failures.push(key);
          continue;
        }
      }
      for (const ch of pending) {
        const label = `${key} ${TZ} -> ${ch.service}:${ch.name} :: ${ad.id}`;
        if (DRY) { console.log(`[dry] ${label}`); entry.done.push(ch.service); continue; }
        if ((queued[ch.id] || 0) >= cap) {
          limitHit = `${ch.service}: keeping ${10 - cap} places free for supplier videos`;
          break outer;
        }
        try {
          const id = await createPost(ch, text, imageUrl, due);
          entry.done.push(ch.service);
          queued[ch.id] = (queued[ch.id] || 0) + 1;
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

// Health check: ask Buffer how many posts are actually scheduled per channel and
// fail loudly (non-zero exit, so the GitHub run goes red and emails) if any channel
// is running low. Falls back to ads/state.json if the posts query is unavailable.
async function check() {
  const min = Number(process.env.MIN_QUEUED || 5);
  const channels = (await listChannels()).filter((c) => SERVICES.includes(c.service));
  if (channels.length < SERVICES.length) {
    console.log(`::error::Only found ${channels.map((c) => c.service).join(",") || "no"} channel(s) in Buffer; expected ${SERVICES.join(",")}. Reconnect the missing channel in Buffer.`);
    process.exitCode = 1;
  }
  const counts = {};
  let source = "buffer";
  try {
    const data = await gql(`query { account { organizations { id } } }`);
    for (const org of data.account.organizations || []) {
      let after = null;
      for (let page = 0; page < 20; page++) {
        const d = await gql(
          `query Q($input: PostsInput!, $first: Int, $after: String) { posts(input: $input, first: $first, after: $after) { edges { node { id channelId dueAt } } pageInfo { hasNextPage endCursor } } }`,
          { first: 50, after, input: { organizationId: org.id, filter: { status: ["scheduled"], channelIds: channels.map((c) => c.id) }, sort: [{ field: "dueAt", direction: "asc" }] } },
        );
        for (const e of d.posts?.edges || []) {
          const c = counts[e.node.channelId] ||= { n: 0, last: null };
          c.n += 1;
          if (!c.last || e.node.dueAt > c.last) c.last = e.node.dueAt;
        }
        if (!d.posts?.pageInfo?.hasNextPage) break;
        after = d.posts.pageInfo.endCursor;
      }
    }
  } catch (e) {
    source = "state.json";
    console.log(`::warning::Could not read scheduled posts from Buffer (${e.message.slice(0, 300)}). Using ads/state.json instead.`);
    const st = loadState();
    const now = Date.now();
    for (const [k, rec] of Object.entries(st.slots)) {
      const due = vancouverToUtc(k.slice(0, 10), k.slice(11));
      if (due.getTime() <= now) continue;
      for (const ch of channels) if ((rec.done || []).includes(ch.service)) {
        const c = counts[ch.id] ||= { n: 0, last: null };
        c.n += 1;
        if (!c.last || due.toISOString() > c.last) c.last = due.toISOString();
      }
    }
  }
  for (const ch of channels) {
    const c = counts[ch.id] || { n: 0, last: null };
    const until = c.last ? new Date(c.last).toLocaleString("en-CA", { timeZone: TZ, dateStyle: "medium", timeStyle: "short" }) : "nothing";
    const line = `${ch.service}:${ch.name.trim()} has ${c.n} post(s) scheduled, last one ${until} (${TZ}) [source: ${source}]`;
    if (c.n < min) { console.log(`::error::LOW QUEUE ${line}. Need at least ${min}.`); process.exitCode = 1; }
    else console.log(`OK ${line}`);
  }
}

// Every scheduled post in Buffer on these channels: [{ id, channelId, dueAt }].
async function scheduledPosts(channels) {
  const out = [];
  const data = await gql(`query { account { organizations { id } } }`);
  for (const org of data.account.organizations || []) {
    let after = null;
    for (let page = 0; ; page++) {
      if (page >= 40) throw new Error("too many pages of scheduled posts");
      const d = await gql(
        `query Q($input: PostsInput!, $first: Int, $after: String) { posts(input: $input, first: $first, after: $after) { edges { node { id channelId dueAt } } pageInfo { hasNextPage endCursor } } }`,
        { first: 50, after, input: { organizationId: org.id, filter: { status: ["scheduled"], channelIds: channels.map((c) => c.id) }, sort: [{ field: "dueAt", direction: "asc" }] } },
      );
      for (const e of d.posts?.edges || []) out.push(e.node);
      if (!d.posts?.pageInfo?.hasNextPage) break;
      after = d.posts.pageInfo.endCursor;
    }
  }
  return out;
}

async function deletePost(id) {
  const d = await gql(
    `mutation D($input: DeletePostInput!) { deletePost(input: $input) { __typename ... on DeletePostSuccess { id } ... on MutationError { message } } }`,
    { input: { id } },
  );
  if (d.deletePost?.message) throw new Error(d.deletePost.message);
  if (d.deletePost?.__typename !== "DeletePostSuccess") throw new Error(`unexpected ${JSON.stringify(d.deletePost)}`);
}

// Remove every scheduled post whose slot holds an off-brand ad (old look, old Canva ads,
// or anything that did not pass the brand check), then free the slot so fill re-queues
// it with an on-brand ad. Posts Buffer has that we did not schedule are left alone.
async function purge() {
  const generated = fs.existsSync(path.join(ROOT, "ads/generated.json")) ? readJson("ads/generated.json").ads : [];
  const state = loadState();
  const channels = (await listChannels()).filter((c) => SERVICES.includes(c.service));
  const svc = Object.fromEntries(channels.map((c) => [c.id, c.service]));
  const posts = await scheduledPosts(channels);
  let removed = 0, kept = 0, failed = 0;
  for (const post of posts) {
    const t = new Date(post.dueAt).getTime();
    const key = Object.keys(state.slots).find((k) => Math.abs(vancouverToUtc(k.slice(0, 10), k.slice(11)).getTime() - t) <= 2 * 60 * 1000);
    const rec = key && state.slots[key];
    if (!rec || !rec.ad) { console.log(`::warning::Scheduled post ${post.id} (${post.dueAt}, ${svc[post.channelId]}) is not one of ours; left alone.`); continue; }
    // Also remove our posts at times that are not slots of that day any more (e.g. the normal
    // 5-a-day times on holiday-sale days), so the day gets the right schedule.
    const inSchedule = slotsFor(key.slice(0, 10)).includes(key.slice(11));
    if (inSchedule && onBrand(generated.find((a) => a.id === rec.ad))) { kept += 1; continue; }
    if (DRY) { console.log(`[dry] would delete ${key} ${svc[post.channelId]} :: ${rec.ad}`); continue; }
    try {
      await deletePost(post.id);
      rec.done = (rec.done || []).filter((s) => s !== svc[post.channelId]);
      removed += 1;
      console.log(`Deleted off-brand post ${key} ${svc[post.channelId]} :: ${rec.ad}`);
    } catch (e) {
      failed += 1;
      console.log(`::error::Could not delete ${post.id} (${key} ${svc[post.channelId]}): ${e.message.slice(0, 300)}`);
    }
  }
  for (const rec of Object.values(state.slots)) if (rec.ad && !(rec.done || []).length && !onBrand(generated.find((a) => a.id === rec.ad))) rec.ad = null;
  if (!DRY) writeJson("ads/state.json", state);
  console.log(`Purge: ${removed} off-brand post(s) deleted, ${kept} on-brand kept, ${failed} failed.`);
  if (failed) process.exitCode = 1;
}

const [cmd, arg] = process.argv.slice(2);
if (!TOKEN && !DRY) { console.error("BUFFER_ACCESS_TOKEN is not set"); process.exit(1); }
if (cmd === "discover") await discover();
else if (cmd === "fill" || cmd === "schedule-day") await fill(arg);
else if (cmd === "check") await check();
else if (cmd === "purge") await purge();
else { console.error("usage: buffer.mjs discover | fill [days] | check"); process.exit(2); }
