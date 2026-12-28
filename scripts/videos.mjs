#!/usr/bin/env node
// Supplier video reposts: Google Drive -> ffmpeg (9:16 + brand outro) -> Buffer (Facebook + TikTok).
//
//   node scripts/videos.mjs add <drive id> "<file name>"   Add a clip to videos/queue.json with a draft caption.
//   node scripts/videos.mjs run                            Post every queued clip that is not posted yet (no daily cap).
//   node scripts/videos.mjs check                          On pull requests: preview every queued clip without posting (selftest if none).
//   node scripts/videos.mjs preview [drive id]             Render one clip into videos/out/ without posting. Without an id, a stand-in clip.
//   node scripts/videos.mjs selftest                       Preview with a stand-in clip, and upload it to Buffer without posting it.
//
// A clip named "Supplier - Product.mp4" gets a draft caption from site/catalog.json. For any other
// name the supplier, product and captions are written into videos/queue.json after watching the clip. The Drive folder is shared by link, so files download by id with
// no Google key. videos/queue.json holds the clips and captions, videos/state.json what was posted.
// In queue.json, `skip` (a reason) keeps a clip from ever posting, and `end` cuts it at that second.
// A clip is known by its Drive id, so it is never posted twice even if it stays in the folder.
//
// Env: BUFFER_ACCESS_TOKEN (run, selftest).

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const TZ = "America/Vancouver";
const MAX_BYTES = 95 * 1000 * 1000; // Hunter's limit is 100 MB per file; stay safely under
const MAX_SECONDS = 600; // TikTok's API limit
const REEL_MAX_SECONDS = 90; // Facebook Reels published through the API: 3 to 90 seconds

const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), "utf8"));
const writeJson = (p, v) => fs.writeFileSync(path.join(ROOT, p), JSON.stringify(v, null, 2) + "\n");
const config = readJson("videos/config.json");

// ---------- video ----------
function probe(file) {
  const out = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", file], { encoding: "utf8" }));
  const v = out.streams.find((s) => s.codec_type === "video");
  if (!v) throw new Error("the file has no video in it");
  return { seconds: Number(out.format.duration), audio: out.streams.some((s) => s.codec_type === "audio"), width: v.width, height: v.height };
}

// Clip + outro as one 1080x1920 H.264 MP4. Anything not already 9:16 is fitted whole over a
// blurred copy of itself, so nothing is cropped away. `end` cuts the clip
// there, for clips that already carry another brand's outro. The outro has no website on it, so
// config.outro_overlay (a transparent 1080x1920 PNG) adds it, inside the area the apps never cover. Silent inputs get a silent audio track.
export function render(clip, outro, out, end) {
  const inputs = [clip, outro].map(probe);
  if (end) inputs[0].seconds = Math.min(inputs[0].seconds, end);
  const seconds = inputs[0].seconds + inputs[1].seconds;
  if (inputs[1].seconds > 10) throw new Error(`the outro is ${inputs[1].seconds.toFixed(1)}s long; it should be 3 to 5 seconds`);
  if (!(seconds <= MAX_SECONDS)) throw new Error(`the finished video would be ${Math.round(seconds)}s; the limit is ${MAX_SECONDS}s`);
  const kbps = Math.min(8000, Math.floor((MAX_BYTES * 8) / 1000 / seconds) - 200);
  const video = (i) =>
    `[${i}:v:0]split[a${i}][b${i}];` +
    `[a${i}]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,gblur=sigma=10,scale=1080:1920,setsar=1[bg${i}];` +
    `[b${i}]scale=1080:1920:force_original_aspect_ratio=decrease,setsar=1[fg${i}];` +
    `[bg${i}][fg${i}]overlay=(W-w)/2:(H-h)/2,fps=30${i === 1 ? "[card];[card][2:v]overlay=0:0" : ""},format=yuv420p[v${i}]`;
  const audio = (i) =>
    inputs[i].audio
      ? `[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration=${inputs[i].seconds}[s${i}]`
      : `anullsrc=r=48000:cl=stereo,atrim=duration=${inputs[i].seconds}[s${i}]`;
  const graph = [video(0), video(1), audio(0), audio(1), "[v0][s0][v1][s1]concat=n=2:v=1:a=1[v][a]"].join(";");
  execFileSync("ffmpeg", [
    "-y", "-v", "error", "-t", String(inputs[0].seconds), "-i", clip, "-i", outro, "-i", path.join(ROOT, config.outro_overlay), "-filter_complex", graph, "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-maxrate", `${kbps}k`, "-bufsize", `${kbps * 2}k`,
    "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", out,
  ], { stdio: ["ignore", "inherit", "inherit"] });
  const done = probe(out);
  const bytes = fs.statSync(out).size;
  if (done.width !== 1080 || done.height !== 1920) throw new Error(`rendered ${done.width}x${done.height}, expected 1080x1920`);
  if (bytes > MAX_BYTES) throw new Error(`rendered file is ${(bytes / 1e6).toFixed(1)} MB, over the limit`);
  if (Math.abs(done.seconds - seconds) > 1) throw new Error(`rendered ${done.seconds.toFixed(1)}s, expected ${seconds.toFixed(1)}s`);
  return { ...done, bytes };
}

// ---------- captions ----------
// Product names that suggest a health effect are never repeated in a caption.
const CLAIM = /\b(cur(e|es|ing)|heal(s|ing)?|therap\w*|reliev\w*|relief|pain|anxi\w*|arthrit\w*|inflam\w*|detox\w*|immun\w*|disease|depress\w*|insomnia|weight.?loss|fat.?burn\w*|anti.?ag(e)?ing|medical|clinical\w*|doctor)\b/i;
const HOOKS = [
  "A little something we love for healthy moms and happy homes. 💗",
  "Mama, this one's worth a watch. ✨",
  "Small finds, happier days. 🌿",
  "Take a minute for you, and take a peek at this. 💗",
];
const words = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter((w) => w.length > 1);
const same = (a, b) => words(a).join(" ") === words(b).join(" ");
const shortTitle = (t) => t.split(/\s+[|–—-]\s+/)[0].trim();

// "Supplier - Product.mp4" -> { supplier, product, item }. Without a supplier in the name, the
// catalog's vendor for a clearly matching product is used.
export function identify(filename, catalog) {
  const base = filename.replace(/\.[a-z0-9]{2,4}$/i, "").replace(/_/g, " ").trim();
  const cut = base.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  const product = (cut ? cut[2] : base).replace(/\s*\(?\b\d+\)?$/, "").trim();
  const vendor = cut && catalog.products.find((p) => same(p.vendor, cut[1]))?.vendor;
  const want = words(product);
  let item = null, best = 0;
  for (const p of catalog.products) {
    if (vendor && p.vendor !== vendor) continue;
    const have = new Set(words(p.title));
    const hit = want.filter((w) => have.has(w)).length;
    const score = hit / want.length + hit / have.size / 10;
    if (want.length >= 2 && hit / want.length >= 0.8 && score > best) { best = score; item = p; }
  }
  const supplier = vendor || cut?.[1].trim() || item?.vendor;
  if (!supplier) throw new Error('no supplier to credit. Rename it like "Supplier - Product.mp4"');
  return { supplier, product: item ? shortTitle(item.title) : product, item };
}

export function captions(filename, catalog, copy) {
  const { supplier, product, item } = identify(filename, catalog);
  const category = item?.collections?.map((h) => copy.collections[h]).find(Boolean) || copy.default;
  const pick = (list) => list[crypto.createHash("md5").update(filename).digest()[0] % list.length];
  const name = CLAIM.test(product) ? null : product;
  const line = CLAIM.test(category.line) ? copy.default.line : category.line;
  const page = item ? `${config.site}/products/${item.handle}` : config.site;
  const body = (link) => [
    pick(HOOKS),
    `${name ? `${name} from ${supplier.replace(/\.$/, "")}.` : `A lovely find from ${supplier.replace(/\.$/, "")}.`} ${line}`,
    `Shop now at ${link}`,
    `🎥 Video: ${supplier}`,
    `${config.hashtags} ${category.tags || ""}`.trim(),
  ].join("\n\n");
  return { supplier, product: name || `A lovely find from ${supplier}`, facebook: body(page), tiktok: body(new URL(config.site).host) };
}

// ---------- Google Drive ----------
async function download(id, to) {
  const res = await fetch(`https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`);
  if (!res.ok || /text\/html/.test(res.headers.get("content-type") || "")) {
    throw new Error(`Google Drive did not hand over the file (HTTP ${res.status}). Check that it still exists and that the folder is shared as "anyone with the link"`);
  }
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(to));
  return to;
}

// ---------- Buffer ----------
const TOKEN = process.env.BUFFER_ACCESS_TOKEN || "";
async function gql(query, variables = {}) {
  const res = await fetch("https://api.buffer.com", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`Buffer HTTP ${res.status}: ${text.slice(0, 200)}`); }
  if (!res.ok || body.errors?.length) throw new Error(`Buffer HTTP ${res.status}: ${JSON.stringify(body.errors || body).slice(0, 600)}`);
  return body.data;
}

async function bufferChannels() {
  const { account } = await gql("query { account { organizations { id } } }");
  const found = [];
  for (const org of account.organizations) {
    const { channels } = await gql("query C($input: ChannelsInput!) { channels(input: $input) { id name service } }", { input: { organizationId: org.id } });
    for (const c of channels) found.push({ id: c.id, name: c.name.trim(), service: String(c.service).toLowerCase(), org: org.id });
  }
  return config.services.map((service) => {
    const channel = found.find((c) => c.service === service);
    if (!channel) throw new Error(`no ${service} channel is connected in Buffer`);
    return channel;
  });
}

async function queuedCount(channel) {
  const d = await gql(
    "query Q($input: PostsInput!, $first: Int) { posts(input: $input, first: $first) { edges { node { id } } } }",
    { first: 100, input: { organizationId: channel.org, filter: { status: ["scheduled"], channelIds: [channel.id] } } },
  );
  return d.posts.edges.length;
}

// Sends the file itself (not a link) and waits until Buffer has processed it.
async function uploadToBuffer(file, name, org) {
  const b64 = (s) => Buffer.from(s).toString("base64");
  const res = await fetch("https://uploads.buffer.com/uploads", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Tus-Resumable": "1.0.0",
      "Content-Type": "application/offset+octet-stream",
      "Upload-Length": String(fs.statSync(file).size),
      "Upload-Metadata": `filename ${b64(name)},organizationId ${b64(org)}`,
    },
    body: fs.readFileSync(file),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Buffer upload: HTTP ${res.status} ${text.slice(0, 400)}`);
  const asset = JSON.parse(text);
  let status = asset.status;
  for (let wait = 5; status !== "ready"; wait = Math.min(wait * 2, 60)) {
    if (status === "failed" || wait >= 60) throw new Error(`Buffer could not process the video (status: ${status})`);
    await new Promise((r) => setTimeout(r, wait * 1000));
    const d = await gql(`query A($input: AssetsInput!) { assets(input: $input) { edges { node { id status } } } }`, { input: { organizationId: org, ids: [asset.id] } });
    status = d.assets.edges[0]?.node.status;
  }
  return asset.id;
}

async function createPost(channel, clip, text) {
  const metadata = channel.service === "facebook"
    ? { facebook: { type: clip.seconds <= REEL_MAX_SECONDS ? "reel" : "post" } }
    : { tiktok: { title: clip.title.slice(0, 90) } };
  const { createPost: r } = await gql(
    `mutation Create($input: CreatePostInput!) {
      createPost(input: $input) { ... on PostActionSuccess { post { id } } ... on MutationError { message } }
    }`,
    { input: { text, channelId: channel.id, schedulingType: "automatic", mode: "customScheduled", dueAt: clip.due, assets: [{ video: { id: clip.asset } }], metadata } },
  );
  if (!r?.post) throw new Error(r?.message || "Buffer returned no post");
  return r.post.id;
}

// ---------- times ----------
const vancouverDate = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
function vancouverToUtc(date, hhmm) {
  const guess = Date.parse(`${date}T${hhmm}:00Z`);
  const local = (tz) => Date.parse(`${new Date(guess).toLocaleString("en-US", { timeZone: tz })} UTC`);
  return new Date(guess + local("UTC") - local(TZ));
}
// The first free time: today's slots in order of preference (config.slots), then tomorrow's, and so on.
export function nextSlot(taken, now = Date.now()) {
  for (let day = 0; ; day++) {
    const date = new Date(Date.parse(`${vancouverDate(now)}T00:00:00Z`) + day * 86400000).toISOString().slice(0, 10);
    for (const slot of config.slots) {
      const due = vancouverToUtc(date, slot).toISOString();
      if (Date.parse(due) > now + 30 * 60 * 1000 && !taken.has(due)) return due;
    }
  }
}

// ---------- commands ----------
const isLimit = (msg) => /posts? limit|limit reached|queue (is )?full/i.test(msg);

function add(id, name) {
  if (!id || !name) throw new Error('usage: videos.mjs add <drive id> "<file name>"');
  const queue = readJson("videos/queue.json");
  if (queue.some((c) => c.id === id)) return console.log(`"${name}" is already in the queue.`);
  const clip = { id, name, added: new Date().toISOString() };
  try {
    Object.assign(clip, captions(name, readJson("site/catalog.json"), readJson("ads/copy.json")));
  } catch (e) {
    console.log(`No draft caption (${e.message}). Fill in supplier, product, facebook and tiktok in videos/queue.json after watching the clip.`);
  }
  writeJson("videos/queue.json", [...queue, clip]);
  console.log(JSON.stringify(clip, null, 2));
}

// Captions may be reworded by hand in queue.json, so the rules are checked again before posting.
export function checkCaption(clip) {
  if (!clip.supplier || !clip.product) throw new Error("it has no supplier or caption in videos/queue.json yet");
  for (const service of config.services) {
    const text = clip[service] || "";
    if (!text.includes(new URL(config.site).host)) throw new Error(`the ${service} caption does not link the website`);
    if (!text.includes(clip.supplier)) throw new Error(`the ${service} caption does not credit ${clip.supplier}`);
    const claim = text.replaceAll(clip.supplier, "").replace(/https?:\S+/g, "").match(CLAIM);
    if (claim) throw new Error(`the ${service} caption sounds like a medical claim ("${claim[0]}")`);
  }
}

const unposted = (state) => readJson("videos/queue.json").filter((c) => !c.skip && config.services.some((s) => !state.clips[c.id]?.done[s]));

async function run() {
  if (!config.enabled) return console.log("::notice::Supplier videos are switched off (videos/config.json).");
  const state = readJson("videos/state.json");
  const save = () => writeJson("videos/state.json", state);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videos-"));
  const waiting = unposted(state);
  console.log(`${waiting.length} clip(s) to post.`);
  if (!waiting.length) return;

  const channels = await bufferChannels();
  const room = {};
  for (const ch of channels) room[ch.service] = config.buffer_queue_limit - (await queuedCount(ch));
  let outro = null;

  for (const entry of waiting) {
    const { id, name } = entry;
    const clip = state.clips[id] ||= { done: {} };
    try {
      checkCaption(entry);
      const pending = channels.filter((ch) => !clip.done[ch.service]);
      if (pending.some((ch) => room[ch.service] < 1)) {
        console.log(`Buffer's queue is full; "${name}" waits for the next run.`);
        if (Date.now() - Date.parse(entry.added) > 3 * 86400000) throw new Error("it has waited more than 3 days for room in the Buffer queue");
        continue;
      }
      if (!clip.asset) {
        outro ||= await download(config.outro, path.join(dir, "outro"));
        const src = await download(id, path.join(dir, id)), out = path.join(dir, `${id}.mp4`);
        const made = render(src, outro, out, entry.end);
        clip.asset = await uploadToBuffer(out, `${id}.mp4`, channels[0].org);
        clip.seconds = Math.round(made.seconds);
        fs.rmSync(src); fs.rmSync(out);
        console.log(`Rendered "${name}": ${made.seconds.toFixed(1)}s, ${(made.bytes / 1e6).toFixed(1)} MB.`);
      }
      const taken = new Set(Object.values(state.clips).filter((c) => c !== clip).map((c) => c.due));
      if (!clip.due || Date.parse(clip.due) < Date.now() + 10 * 60 * 1000) clip.due = nextSlot(taken);
      save();
      for (const ch of pending) {
        clip.done[ch.service] = await createPost(ch, { ...clip, title: entry.product }, entry[ch.service]);
        room[ch.service] -= 1;
        save();
        console.log(`Scheduled "${name}" on ${ch.service} for ${new Date(clip.due).toLocaleString("en-CA", { timeZone: TZ })}.`);
      }
      delete clip.problem;
    } catch (e) {
      if (isLimit(e.message)) { console.log(`Buffer's queue is full; "${name}" waits for the next run.`); continue; }
      // A red run emails Hunter, so the same clip only turns a run red once a day.
      if (!clip.problem || Date.now() - Date.parse(clip.problem.reported) > 23 * 3600000) {
        clip.problem = { error: e.message.slice(0, 300), reported: new Date().toISOString() };
        process.exitCode = 1;
      }
      console.log(`::error::"${name}": ${e.message}`);
    } finally {
      save();
    }
  }
}

const OUT = path.join(ROOT, "videos/out");

async function preview(id, name = "preview", end = undefined) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "videos-"));
  const outro = await download(config.outro, path.join(dir, "outro"));
  const clip = path.join(dir, "clip.mp4");
  if (id) await download(id, clip);
  else execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:d=4:r=24", "-f", "lavfi", "-i", "sine=d=4", "-pix_fmt", "yuv420p", clip]);
  fs.mkdirSync(OUT, { recursive: true });
  const out = path.join(OUT, `${name}.mp4`);
  console.log(`${name}: clip ${JSON.stringify(probe(clip))}, outro ${JSON.stringify(probe(outro))}`);
  const made = render(clip, outro, out, end);
  // Ten evenly spaced stills on one sheet, the last ones from the outro.
  execFileSync("ffmpeg", ["-y", "-v", "error", "-i", out, "-vf", `fps=${10 / made.seconds},scale=480:-2,tile=5x2:padding=8:color=white`, "-frames:v", "1", path.join(OUT, `${name}.jpg`)]);
  console.log(`Rendered ${made.width}x${made.height}, ${made.seconds.toFixed(1)}s, ${(made.bytes / 1e6).toFixed(1)} MB, audio: ${made.audio}`);
  return out;
}

// Runs on pull requests: shows what each queued clip looks like, so captions can be written from
// the video itself. Only the first clip keeps its full video; the others keep the sheet of stills.
async function check() {
  const waiting = unposted(readJson("videos/state.json"));
  if (!waiting.length) return selftest();
  for (const [i, c] of waiting.entries()) {
    const file = await preview(c.id, c.id, c.end);
    if (i) fs.rmSync(file);
  }
}

async function selftest() {
  const file = await preview();
  const channels = await bufferChannels();
  for (const ch of channels) console.log(`${ch.service}: ${ch.name}, ${await queuedCount(ch)} queued`);
  // An upload that no post uses is deleted by Buffer after 7 days.
  console.log(`Uploaded to Buffer as asset ${await uploadToBuffer(file, "selftest.mp4", channels[0].org)}; nothing was posted.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const [name, ...args] = process.argv.slice(2);
  const command = { add, run, check, preview, selftest }[name];
  if (!command) { console.error("usage: videos.mjs add | run | check | preview | selftest"); process.exit(2); }
  await command(...args);
}
