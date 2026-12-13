// Generates new-style ad images from the live amotherspassion.ca catalog.
//   node scripts/generate.mjs ensure       keep enough unposted ads of each kind ready (see WANT)
//   node scripts/generate.mjs sample [N]   N carousels/info posts and 2N singles into ads/samples/
// Post kinds and rotation: see the planning section below. Every image (each carousel
// slide too) carries the logo and amotherspassion.ca. Rendering: Playwright + templates/ad.html.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const P = (p) => path.join(ROOT, p);
const readJson = (p, d) => (fs.existsSync(P(p)) ? JSON.parse(fs.readFileSync(P(p), "utf8")) : d);
const writeJson = (p, v) => fs.writeFileSync(P(p), JSON.stringify(v, null, 2) + "\n");
const LOCAL = process.env.PREVIEW_LOCAL === "1";

function loadCatalog() {
  const c = readJson("site/catalog.json", null);
  const age = c ? Date.now() - Date.parse(c.fetched) : Infinity;
  if (!LOCAL && age > 20 * 3600 * 1000) {
    console.log("Refreshing site catalog...");
    execFileSync("node", [P("scripts/catalog.mjs")], { stdio: "inherit", cwd: ROOT });
    return readJson("site/catalog.json");
  }
  return c;
}

const money = (v) => `$${Number(v).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const slug = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
const sized = (src, w = 1200) => src + (src.includes("?") ? "&" : "?") + `width=${w}`;

function shortTitle(t) {
  const parts = t.replace(/\s+/g, " ").split(/\s[–—|-]\s|\||:|\(|,/).map((s) => s.trim()).filter(Boolean);
  let out = parts[0] || t;
  for (let i = 1; out.length < 14 && i < parts.length; i++) out += " " + parts[i];
  if (out.length > 48) out = out.slice(0, 48).replace(/\s+\S*$/, "");
  return out.replace(/\b([A-Z]{4,})\b/g, (w) => w[0] + w.slice(1).toLowerCase());
}

// ---------- planning ----------
// Kinds of post (Hunter, Dec 8 2026: carousel-first, each explaining the product):
//   explain  - product carousel: cover, what it does, how to use it, why you'll love it, shop slide
//   carousel - category carousel: cover grid + 4 products (2 lower- and 2 higher-priced) + shop slide
//   single   - one image: a product or, every 4th, a 2x2 category grid
//   info     - one-image tip / how-to (kept for older state; not scheduled by default)
// Prices alternate between the lower and upper half of the catalog so every day mixes both.
// Every image uses templates/ad.html, which keeps the logo, headline, price and website
// inside the area TikTok and Facebook never cover (see the comment at the top of it).
export const KINDS = ["explain", "carousel", "single", "info", "xmas", "xmas-car", "xmas-single"];
// Holiday sale kinds (Hunter, Dec 13 2026): Christmas look, sale-focused, scheduled through
// HOLIDAY_END (Vancouver date) by buffer.mjs, then the normal mix comes back by itself.
export const HOLIDAY_END = "2026-12-28";
const vancouverToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Vancouver" }).format(new Date());

function ctx(catalog, copy) {
  if (ctx.cache) return ctx.cache;
  const cols = catalog.collections.filter((c) => c.count > 0);
  const catCols = cols.filter((c) => c.count >= 4);
  const byCol = Object.fromEntries(cols.map((c) => {
    const list = catalog.products.filter((p) => p.collections.includes(c.handle));
    const words = copy.collections[c.handle]?.prefer;
    if (!words) return [c.handle, list];
    const re = new RegExp(words, "i");
    return [c.handle, [...list.filter((p) => re.test(p.title)), ...list.filter((p) => !re.test(p.title))]];
  }));
  const prices = catalog.products.map((p) => Number(p.price)).sort((a, b) => a - b);
  const median = prices[Math.floor(prices.length / 2)] || 40;
  return (ctx.cache = { cols, catCols, byCol, median });
}

const isHigh = (p, median) => Number(p.price) >= median;
const priceText = (p) => `${money(p.price)} CAD`;

// Next unused product from the collection rotation, preferring the requested price tier.
function nextProduct(c, st, tier, filter = () => true) {
  const all = new Set(c.byCol && Object.values(c.byCol).flat().map((p) => p.handle));
  st.used = (st.used || []).filter((h) => all.has(h));
  const used = new Set(st.used);
  for (const wantTier of [tier, null]) {
    for (let tries = 0; tries < c.cols.length; tries++) {
      const col = c.cols[(st.col_i + tries) % c.cols.length];
      const p = c.byCol[col.handle].find((x) => !used.has(x.handle) && filter(x) && (wantTier == null || (wantTier === "high") === isHigh(x, c.median)));
      if (p) {
        st.col_i = (st.col_i + tries + 1) % c.cols.length;
        st.used.push(p.handle);
        return { product: p, col };
      }
    }
  }
  st.used = []; // every product had a turn: start a new lap
  const col = c.cols[st.col_i++ % c.cols.length];
  const p = c.byCol[col.handle].find(filter) || c.byCol[col.handle][0];
  st.used.push(p.handle);
  return { product: p, col };
}

function productSlide(product, col, copy, st, extra = {}) {
  const cc = copy.collections[col.handle] || copy.default;
  const name = shortTitle(product.title);
  const sale = product.compare_at && Number(product.compare_at) > Number(product.price);
  st.prod_n = (st.prod_n || 0) + 1;
  const pct = sale ? Math.round((1 - product.price / product.compare_at) * 100) : 0;
  return {
    template: "hero", eyebrow: cc.eyebrow, headline: name,
    price: priceText(product), was: sale ? money(product.compare_at) : "",
    save: sale ? (pct >= 5 ? `SAVE ${pct}%` : "SALE") : "", note: "",
    images: product.images.slice(0, 1), name, sale, ...extra,
  };
}

const idFor = (st, s) => `g${String(st.count++).padStart(4, "0")}-${s}`;

function planSingle(c, copy, st) {
  st.single_n = (st.single_n || 0) + 1;
  if (st.single_n % 4 === 0 && c.catCols.length) {
    const col = c.catCols[st.cat_i++ % c.catCols.length];
    const cc = copy.collections[col.handle] || copy.default;
    const list = c.byCol[col.handle];
    const lo = list.filter((p) => !isHigh(p, c.median)), hi = list.filter((p) => isHigh(p, c.median));
    const r = Math.floor(st.cat_i / c.catCols.length) * 2;
    const pick = (arr, i) => arr.length ? arr[(r + i) % arr.length] : list[(r + i) % list.length];
    const four = [pick(lo, 0), pick(hi, 0), pick(hi, 1), pick(lo, 1)];
    const ps = four.map((p) => Number(p.price)).sort((a, b) => a - b);
    return {
      id: idFor(st, `cat-${slug(col.handle)}`), slot: "single", kind: "category", ref: col.handle,
      template: "grid",
      eyebrow: cc.eyebrow, headline: cc.headline, sub: `${cc.sub} From ${money(ps[0])} to ${money(ps[3])} CAD.`,
      images: four.map((p) => p.image),
      caption: `${cc.headline} 💗\n\n${cc.sub}\n\n${four.map((p) => `• ${shortTitle(p.title)}: ${priceText(p)}`).join("\n")}\n\nShop ${col.title} at amotherspassion.ca/collections/${col.handle}`,
      tags: cc.tags,
    };
  }
  st.tier = st.tier === "high" ? "low" : "high";
  const { product, col } = nextProduct(c, st, st.tier);
  const cc = copy.collections[col.handle] || copy.default;
  const s = productSlide(product, col, copy, st);
  return {
    id: idFor(st, slug(product.handle)), slot: "single", kind: "product", ref: product.handle, ...s,
    caption: `${s.name} ✨\n\n${cc.line}\n\n${s.sale ? `On sale: ${money(product.price)} CAD (was ${money(product.compare_at)} CAD)` : priceText(product)}\n\nShop now at amotherspassion.ca/products/${product.handle}`,
    tags: cc.tags,
  };
}

function planCarousel(c, copy, st) {
  const cols = c.catCols.filter((x) => c.byCol[x.handle].length >= 6);
  const col = cols[(st.car_i = (st.car_i || 0) + 1) % cols.length];
  const cc = copy.collections[col.handle] || copy.default;
  const list = c.byCol[col.handle];
  st.car_used ||= {};
  const used = new Set(st.car_used[col.handle] || []);
  const take = (high) => {
    let p = list.find((x) => !used.has(x.handle) && isHigh(x, c.median) === high) || list.find((x) => !used.has(x.handle));
    if (!p) { used.clear(); p = list.find((x) => isHigh(x, c.median) === high) || list[0]; }
    used.add(p.handle);
    return p;
  };
  const picks = [take(false), take(true), take(false), take(true)];
  st.car_used[col.handle] = [...used];
  const ps = picks.map((p) => Number(p.price)).sort((a, b) => a - b);
  const range = `From ${money(ps[0])} to ${money(ps[3])} CAD`;
  const n = picks.length + 2;
  const id = idFor(st, `car-${slug(col.handle)}`);
  const slides = [
    { template: "grid", eyebrow: cc.eyebrow, headline: cc.headline, sub: `${range}  ·  Swipe →`, images: picks.map((p) => p.image), count: `1/${n}` },
    ...picks.map((p, i) => productSlide(p, col, copy, st, { count: `${i + 2}/${n}` })),
    { template: "end", headline: `Shop ${cc.eyebrow.toLowerCase().replace(/(^|[\s&-])\S/g, (m) => m.toUpperCase())}`, range, sub: "Tap the link in our bio", images: picks.map((p) => p.image), count: `${n}/${n}` },
  ];
  return {
    id, slot: "carousel", kind: "carousel", ref: col.handle, slides,
    caption: `${cc.headline} 💗 Swipe through our picks, ${range.replace(/^From/, "from")}:\n\n${picks.map((p) => `• ${shortTitle(p.title)}: ${priceText(p)}`).join("\n")}\n\nShop them all at amotherspassion.ca/collections/${col.handle}`,
    tags: cc.tags,
  };
}

const noEmoji = (t) => String(t || "").replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "").replace(/\s+/g, " ").trim();
// Whole sentences only (the stored blurb is cut at 700 characters, so the last one may be partial).
const sentences = (t) => (noEmoji(t).match(/[^.!?]+[.!?]+/g) || []).map((x) => x.trim()).filter((x) => /^[A-Z0-9]/.test(x));
const clip = (t, n = 150) => (t.length <= n ? t : t.slice(0, n).replace(/\s+\S*$/, "") + "…");

function infoFrom(p, strict = true) {
  const howto = p.howto || (p.blurb.match(/(?:usage instructions|how to use|directions|to use|preparation)\s*:\s*(.+)/i) || [])[1];
  if (howto) {
    const steps = sentences(howto.split(/\b(?:Ingredients|Warnings?|Caution|Storage)\s*:/i)[0]).filter((x) => x.length > 8 && x.length < 160).slice(0, 3);
    if (steps.length >= 2) return { eyebrow: "HOW TO USE", lead: "How to Use", steps };
  }
  const pts = (p.points || []).map(noEmoji).filter((x) => x.length >= 12);
  if (pts.length >= 3) return { eyebrow: "WHY WE LOVE IT", lead: "Why We Love", steps: pts.slice(0, 3) };
  if (strict) return null;
  const s = sentences(p.blurb.split(/\b(?:Ingredients|Usage Instructions|Specifications?|Features?|Size|Dimensions|Level)\s*:/i)[0]).filter((x) => x.length > 25 && x.length < 160);
  if (s.length >= 2) return { eyebrow: "GOOD TO KNOW", lead: "Good to Know:", steps: s.slice(0, 3) };
  return null;
}

const INFO_COLS = ["herbs", "beauty-1", "candles-self-care", "new-age-beauty-technology", "technology", "womens-fitness", "frontpage", "kitchen-1", "supplements-vitamins", "garden-outdoor"];

function planInfo(c, copy, st) {
  st.info_n = (st.info_n || 0) + 1;
  const tipCols = c.cols.filter((x) => copy.collections[x.handle]?.tips?.length && c.byCol[x.handle].length);
  st.tier = st.tier === "high" ? "low" : "high";
  if (st.info_n % 3 === 0 && tipCols.length) {
    const col = tipCols[(st.tip_i = (st.tip_i || 0) + 1) % tipCols.length];
    const cc = copy.collections[col.handle];
    const tip = cc.tips[Math.floor(st.tip_i / tipCols.length) % cc.tips.length];
    const list = c.byCol[col.handle];
    const product = list.find((p) => isHigh(p, c.median) === (st.tier === "high")) || list[0];
    return {
      id: idFor(st, `tip-${slug(col.handle)}`), slot: "info", kind: "tip", ref: col.handle,
      template: "text", eyebrow: "WELLNESS TIP", headline: tip.headline,
      steps: tip.steps, images: product.images.slice(0, 1),
      caption: `${tip.headline} 💡\n\n${tip.steps.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n\nFind ${col.title.toLowerCase()} favourites at amotherspassion.ca/collections/${col.handle}`,
      tags: cc.tags,
    };
  }
  const inCols = (p) => INFO_COLS.some((h) => p.collections.includes(h));
  // Prefer products whose own description has usage steps or bullet points.
  const strictOk = c.cols.some((col) => c.byCol[col.handle].some((p) => inCols(p) && infoFrom(p)));
  const { product, col } = nextProduct(c, st, st.tier, (p) => inCols(p) && infoFrom(p, strictOk ? true : false));
  const cc = copy.collections[col.handle] || copy.default;
  const info = infoFrom(product, false) || { eyebrow: "GOOD TO KNOW", lead: "Meet", steps: [cc.line] };
  const name = shortTitle(product.title);
  const steps = info.steps.map((x) => clip(x));
  return {
    id: idFor(st, `info-${slug(product.handle)}`), slot: "info", kind: "info", ref: product.handle,
    template: "text", eyebrow: info.eyebrow, headline: `${info.lead} ${name}`,
    steps, images: product.images.slice(0, 1),
    caption: `${info.lead} ${name} 🌿\n\n${steps.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n\n${priceText(product)} at amotherspassion.ca/products/${product.handle}`,
    tags: cc.tags,
  };
}

// ---------- explainer carousel ----------
// Five slides about one product. Text comes from the product's own description where it
// has enough (sentences, usage directions, bullet points) and from the category's
// "use" / "why" lines in ads/copy.json otherwise, so every slide always has something useful.
const usable = (x) => x.length >= 20 && x.length <= 170 && !/https?:|www\.|@|\b(?:sku|upc|isbn)\b/i.test(x);
// Drop spec lines, headings run into prose ("Why You Need It Grow longer...") and shouting.
const prose = (x) => usable(x) && !x.includes(":") && !/^\d/.test(x) && !/(?:\b[A-Z][\w’']*\s+){6,}/.test(x) && !/(?:\b[A-Z]{2,}\b[\s+&·]*){3,}/.test(x);
function whatItDoes(p, cc) {
  const s = sentences(p.blurb).filter(prose).filter((x, i, all) => !(i === 0 && all.length > 1 && /^(?:It|This|They) also\b|^(?:Also|Additionally|Plus)\b/.test(x)));
  let out = "";
  for (const x of s) { if ((out + " " + x).length > 230) break; out = (out + " " + x).trim(); }
  return out || cc.line;
}
function howToUse(p, cc) {
  if (p.howto) {
    const steps = sentences(p.howto).filter(usable).slice(0, 3);
    if (steps.length >= 2) return steps.map((x) => clip(x, 110));
  }
  return cc.use;
}
function whyLove(p, cc) {
  const pts = (p.points || []).map(noEmoji).filter((x) => x.length >= 12 && x.length <= 110 && !/:\s*\S{0,12}$/.test(x));
  const out = pts.slice(0, 2);
  for (const w of cc.why) if (out.length < 3) out.push(w);
  return out.map((x) => clip(x.replace(/\.$/, "") + ".", 110));
}
const richness = (p) => (p.howto ? 2 : 0) + ((p.points || []).length >= 2 ? 1 : 0) + (sentences(p.blurb).filter(prose).length >= 1 ? 2 : 0);

function planExplain(c, copy, st) {
  st.tier = st.tier === "high" ? "low" : "high";
  const ok = (p) => richness(p) >= 2 && !p.collections.every((h) => h === "partner-promo-check-out-digital-book-library");
  const { product, col } = nextProduct(c, st, st.tier, ok);
  const cc = { ...copy.default, ...(copy.collections[col.handle] || {}) };
  const name = shortTitle(product.title);
  const sale = product.compare_at && Number(product.compare_at) > Number(product.price);
  const img = (i) => [product.images[i % product.images.length]];
  const what = whatItDoes(product, cc), how = howToUse(product, cc), why = whyLove(product, cc);
  const priceLine = sale ? `${money(product.price)} CAD (was ${money(product.compare_at)})` : priceText(product);
  const cover = productSlide(product, col, copy, st, { note: "SWIPE TO LEARN MORE  →", count: "1/5" });
  const slides = [
    cover,
    { template: "text", eyebrow: name.toUpperCase(), headline: "What it does", para: what, images: img(1), count: "2/5" },
    { template: "text", eyebrow: name.toUpperCase(), headline: "How to use it", steps: how, images: img(2), count: "3/5" },
    { template: "text", eyebrow: name.toUpperCase(), headline: "Why you'll love it", steps: why, ticks: true, images: img(3), count: "4/5" },
    { template: "end", cls: "one", headline: "Ready to try it?", range: priceLine, sub: "Tap the link in our bio", images: img(0), count: "5/5" },
  ];
  return {
    id: idFor(st, `exp-${slug(product.handle)}`), slot: "explain", kind: "explain", ref: product.handle, slides,
    caption: `${name} ✨\n\nWhat it does: ${what}\n\nHow to use it:\n${how.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n\nWhy you'll love it:\n${why.map((x) => `• ${x}`).join("\n")}\n\n${priceLine} at amotherspassion.ca/products/${product.handle}`,
    tags: cc.tags,
  };
}

// ---------- holiday sale ----------
const onSale = (p) => p.compare_at && Number(p.compare_at) > Number(p.price);
const pctOff = (p) => Math.round((1 - p.price / p.compare_at) * 100);
const XM = (sl) => ({ ...sl, cls: `${sl.cls || ""} xmas`.trim() });
const notDigital = (p) => !p.collections.every((h) => h === "partner-promo-check-out-digital-book-library");
const XTAGS = "#HolidaySale #ChristmasGifts #GiftsForMom";
const salePriceLine = (p) => (onSale(p) ? `${money(p.price)} CAD (was ${money(p.compare_at)})` : priceText(p));

function planXmas(c, copy, st) {
  st.tier = st.tier === "high" ? "low" : "high";
  const { product, col } = nextProduct(c, st, st.tier, (p) => onSale(p) && notDigital(p) && richness(p) >= 2);
  const cc = { ...copy.default, ...(copy.collections[col.handle] || {}) };
  const name = shortTitle(product.title);
  const img = (i) => [product.images[i % product.images.length]];
  const what = whatItDoes(product, cc), how = howToUse(product, cc), why = whyLove(product, cc);
  const priceLine = salePriceLine(product);
  const save = onSale(product) && pctOff(product) >= 5 ? `Save ${pctOff(product)}% this Christmas` : "Gift it this Christmas";
  const slides = [
    productSlide(product, col, copy, st, { eyebrow: "HOLIDAY SALE", note: "SWIPE FOR THE DETAILS  →", count: "1/5" }),
    { template: "text", eyebrow: name.toUpperCase(), headline: "What it does", para: what, images: img(1), count: "2/5" },
    { template: "text", eyebrow: name.toUpperCase(), headline: "How to use it", steps: how, images: img(2), count: "3/5" },
    { template: "text", eyebrow: name.toUpperCase(), headline: "Why it's the perfect gift", steps: why, ticks: true, images: img(3), count: "4/5" },
    { template: "end", cls: "one", headline: save, range: priceLine, sub: "Order early for Christmas · link in bio", images: img(0), count: "5/5" },
  ].map(XM);
  return {
    id: idFor(st, `xmas-${slug(product.handle)}`), slot: "xmas", kind: "xmas", ref: product.handle, slides,
    caption: `🎄 HOLIDAY SALE: ${name}, now ${priceLine}\n\nWhat it does: ${what}\n\nHow to use it:\n${how.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n\nWhy it's the perfect gift:\n${why.map((x) => `• ${x}`).join("\n")}\n\n🎁 Shop the holiday sale at amotherspassion.ca/products/${product.handle}`,
    tags: `${cc.tags} ${XTAGS}`,
  };
}

const X_HEADS = ["Holiday Gifts She'll Love", "Stocking Stuffers on Sale", "Merry & Bright Deals", "Wrapped Up With Love", "Gifts Under the Tree"];
function planXmasCar(c, copy, st) {
  const cols = c.catCols.filter((x) => c.byCol[x.handle].filter(onSale).length >= 4 && x.handle !== "partner-promo-check-out-digital-book-library");
  const pool = cols.length ? cols : c.catCols;
  st.xcar_i = (st.xcar_i || 0) + 1;
  const col = pool[st.xcar_i % pool.length];
  const cc = copy.collections[col.handle] || copy.default;
  const list = [...c.byCol[col.handle].filter(onSale), ...c.byCol[col.handle].filter((p) => !onSale(p))];
  st.xcar_used ||= {};
  const used = new Set(st.xcar_used[col.handle] || []);
  const take = () => {
    let p = list.find((x) => !used.has(x.handle));
    if (!p) { used.clear(); p = list[0]; }
    used.add(p.handle);
    return p;
  };
  const picks = [take(), take(), take(), take()];
  st.xcar_used[col.handle] = [...used];
  const best = Math.max(0, ...picks.filter(onSale).map(pctOff));
  const n = picks.length + 2;
  const head = X_HEADS[st.xcar_i % X_HEADS.length];
  const title = cc.eyebrow.toLowerCase().replace(/(^|[\s&-])\S/g, (m) => m.toUpperCase());
  const slides = [
    { template: "grid", eyebrow: `HOLIDAY SALE · ${cc.eyebrow}`, headline: head, sub: `${best >= 5 ? `Up to ${best}% off ${title}` : title}  ·  Swipe →`, images: picks.map((p) => p.image), count: `1/${n}` },
    ...picks.map((p, i) => productSlide(p, col, copy, st, { eyebrow: "HOLIDAY SALE", count: `${i + 2}/${n}` })),
    { template: "end", headline: "Shop the Holiday Sale", range: best >= 5 ? `Up to ${best}% off until Dec 28` : "On now until Dec 28", sub: "Order early for Christmas · link in bio", images: picks.map((p) => p.image), count: `${n}/${n}` },
  ].map(XM);
  return {
    id: idFor(st, `xcar-${slug(col.handle)}`), slot: "xmas-car", kind: "xmas-car", ref: col.handle, slides,
    caption: `🎄 ${head}! Holiday sale on ${title}:\n\n${picks.map((p) => `• ${shortTitle(p.title)}: ${salePriceLine(p)}`).join("\n")}\n\n🎁 Shop them all at amotherspassion.ca/collections/${col.handle}`,
    tags: `${cc.tags} ${XTAGS}`,
  };
}

function planXmasSingle(c, copy, st) {
  st.tier = st.tier === "high" ? "low" : "high";
  const { product, col } = nextProduct(c, st, st.tier, (p) => onSale(p) && notDigital(p));
  const cc = copy.collections[col.handle] || copy.default;
  const s = XM(productSlide(product, col, copy, st, { eyebrow: "HOLIDAY SALE", note: "ON NOW UNTIL DEC 28" }));
  return {
    id: idFor(st, `xone-${slug(product.handle)}`), slot: "xmas-single", kind: "xmas-single", ref: product.handle, ...s,
    caption: `🎄 HOLIDAY SALE: ${s.name}\n\n${cc.line}\n\nNow ${salePriceLine(product)}\n\n🎁 Shop now at amotherspassion.ca/products/${product.handle}`,
    tags: `${cc.tags} ${XTAGS}`,
  };
}

function plan(kind, n, catalog, copy, st) {
  const c = ctx(catalog, copy);
  const f = { single: planSingle, carousel: planCarousel, info: planInfo, explain: planExplain, xmas: planXmas, "xmas-car": planXmasCar, "xmas-single": planXmasSingle }[kind];
  return Array.from({ length: n }, () => f(c, copy, st));
}

// Runs in the page after render(). Returns a list of problems (empty = on brand).
export function brandCheck() {
  const SAFE = { top: 340, bottom: 1600, left: 40, right: 1040 };
  const ad = [...document.querySelectorAll(".ad")].find((e) => e.style.display === "block");
  if (!ad) return ["no layout rendered"];
  const probs = [];
  const box = (sel) => {
    const e = ad.querySelector(sel);
    if (!e) return null;
    const r = e.getBoundingClientRect(), cs = getComputedStyle(e);
    if (!r.width || !r.height || cs.visibility === "hidden" || Number(cs.opacity) < 0.9) return null;
    return r;
  };
  const inSafe = (r) => r.top >= SAFE.top && r.bottom <= SAFE.bottom && r.left >= SAFE.left && r.right <= SAFE.right;
  const need = (sel, what, text) => {
    const r = box(sel);
    if (!r) return probs.push(`${what} missing`);
    if (!inSafe(r)) probs.push(`${what} outside safe area (${Math.round(r.top)}-${Math.round(r.bottom)})`);
    if (text && !ad.querySelector(sel).textContent.includes(text)) probs.push(`${what} text wrong`);
  };
  const logo = ad.querySelector(".brand img");
  if (!logo || !logo.naturalWidth) probs.push("logo image did not load");
  else if (box(".brand img")?.width < 150) probs.push("logo too small");
  need(".brand img", "logo");
  need(".brand .wm b", "brand name", "MOTHER");
  need(".brand .slogan", "slogan", "Healthy Mom");
  need(".shop span", "website", "amotherspassion.ca");
  return probs;
}

async function render(items, outDir) {
  const { chromium } = require("playwright");
  fs.mkdirSync(P(outDir), { recursive: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  const placeholders = LOCAL
    ? fs.readdirSync(P("ads/images")).filter((f) => f.endsWith(".jpg")).map((f) => pathToFileURL(P("ads/images/" + f)).href)
    : [];
  const done = [];
  const shoot = async (it, i, file) => {
    await page.goto(pathToFileURL(P("templates/ad.html")).href);
    const images = LOCAL ? it.images.map((_, j) => placeholders[(i + j) % placeholders.length]) : it.images.map((s) => sized(s));
    const logo = pathToFileURL(P("assets/site/header-logo.png")).href; // the logo on the website and TikTok profile
    await page.evaluate((d) => window.render(d), { ...it, images, logo });
    // Hard gate (Hunter, Dec 12): never produce an image without the logo, brand name,
    // slogan and website inside the area TikTok and Facebook never cover. Fails the run.
    const bad = await page.evaluate(brandCheck);
    if (bad.length) throw new Error(`Brand check failed for ${file}: ${bad.join("; ")}`);
    const broken = await page.evaluate(
      () => [...document.querySelectorAll(".ad img")].filter((im) => im.offsetParent && !im.naturalWidth).length,
    );
    if (broken) return false;
    await page.screenshot({ path: P(file), type: "jpeg", quality: 88, clip: { x: 0, y: 0, width: 1080, height: 1920 } });
    return true;
  };
  for (const [i, it] of items.entries()) {
    const slides = it.slides || [it];
    const files = [];
    for (const [j, sl] of slides.entries()) {
      const file = `${outDir}/${it.id}${it.slides ? `-${j + 1}` : ""}.jpg`;
      if (!(await shoot(sl, i + j, file))) break;
      files.push(file);
    }
    if (files.length < slides.length) {
      console.log(`skip ${it.id}: an image failed to load`);
      for (const f of files) fs.unlinkSync(P(f));
      continue;
    }
    console.log(`rendered ${files.join(", ")}`);
    done.push({ ...it, files });
  }
  await browser.close();
  return done;
}

const [cmd = "ensure", nArg] = process.argv.slice(2);
const catalog = loadCatalog();
const copy = readJson("ads/copy.json");
// How many unposted ads of each kind to keep ready (2 days of queue + margin).
// Daily mix (buffer.mjs SLOT_KIND): 3 explainer carousels, 1 category carousel, 1 single.
const HOLIDAY = vancouverToday() <= HOLIDAY_END;
// Holiday (8 a day, buffer.mjs HOLIDAY_KIND): 6 holiday explainers, 1 holiday category carousel, 1 holiday single.
const WANT = HOLIDAY
  ? { xmas: 10, "xmas-car": 2, "xmas-single": 2, explain: 3, carousel: 1, single: 1, info: 0 }
  : { explain: 12, carousel: 4, single: 4, info: 0, xmas: 0, "xmas-car": 0, "xmas-single": 0 };
const slotOf = (a) => a.slot || "single";
const STYLE = 3; // bump when the look changes so unposted old-look ads are re-made (3: slogan + brand gate, Dec 12)

if (cmd === "sample") {
  const st = { count: 0, col_i: 0, cat_i: 0, used: [] };
  const n = Number(nArg || 2);
  const kinds = process.env.SAMPLE_KINDS ? process.env.SAMPLE_KINDS.split(",") : KINDS;
  const items = kinds.flatMap((k) => plan(k, k === "explain" || k === "xmas" ? n * 2 : n, catalog, copy, st));
  await render(items, process.env.SAMPLE_DIR || "ads/samples");
} else if (cmd === "ensure") {
  const scale = Number(nArg || 0) ? Number(nArg) / 20 : 1;
  const gen = readJson("ads/generated.json", { ads: [] });
  const state = readJson("ads/state.json", {});
  const next = nextByKind(state, gen.ads);
  const st = readJson("ads/gen-state.json", { count: 0, col_i: 0, cat_i: 0, used: [] });
  // Dec 2026 redesign: unposted ads in the old look are dropped (and re-made in the new one).
  // Only entries after each kind's posted position go, so Buffer's per-kind counters stay right.
  for (const kind of KINDS) {
    const list = gen.ads.filter((a) => slotOf(a) === kind);
    const stale = new Set(list.slice(next[kind]).filter((a) => (a.style || 1) < STYLE));
    if (!stale.size) continue;
    for (const a of stale) for (const img of a.images || [a.image]) { const f = P("ads/" + img); if (fs.existsSync(f)) fs.unlinkSync(f); }
    gen.ads = gen.ads.filter((a) => !stale.has(a));
    console.log(`${kind}: dropped ${stale.size} unposted ads in the old style`);
  }
  for (const kind of KINDS) {
    const want = Math.ceil(WANT[kind] * scale);
    const have = () => gen.ads.filter((a) => slotOf(a) === kind).length - next[kind];
    for (let round = 0; have() < want && round < 5; round++) {
      const ok = await render(plan(kind, want - have(), catalog, copy, st), "ads/gen");
      for (const it of ok) {
        const images = it.files.map((f) => f.replace(/^ads\//, ""));
        gen.ads.push({ id: it.id, slot: kind, image: images[0], ...(images.length > 1 ? { images } : {}), caption: it.caption, tags: it.tags, kind: it.kind, ref: it.ref, template: it.template || "carousel", style: STYLE });
      }
    }
    console.log(`${kind}: ${have()} unposted ready`);
  }
  // Images for ads posted long ago are no longer needed by Buffer.
  for (const kind of KINDS) {
    const list = gen.ads.filter((a) => slotOf(a) === kind);
    for (const a of list.slice(0, Math.max(0, next[kind] - 30))) {
      for (const img of a.images || [a.image]) {
        const f = P("ads/" + img);
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  writeJson("ads/generated.json", gen);
  writeJson("ads/gen-state.json", st);
}

// Per-kind position of the next unposted generated ad. Older state used one
// counter (gen_next) when every generated ad was a single image.
export function nextByKind(state, ads) {
  const n = { ...Object.fromEntries(KINDS.map((k) => [k, 0])), ...(state.gen_next_by_kind || {}) };
  if (!state.gen_next_by_kind && state.gen_next) n.single = ads.slice(0, state.gen_next).filter((a) => slotOf(a) === "single").length;
  return n;
}
