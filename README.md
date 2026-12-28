# Mother's Passion ads

Ad images made in Canva and posted to Facebook and TikTok through Buffer.

## How posting works

- `ads/ads.json` lists every ad (id, caption, Canva link). Images live in `ads/images/<id>.jpg`.
- `.github/workflows/buffer-daily.yml` runs every 2 hours and tops up the Buffer queue (up to 14 days ahead, or until Buffer's queue limit) with 5 posts a day
  (07:30 explainer carousel, 12:15 explainer carousel, 15:30 category carousel, 17:30 single, 20:30 explainer carousel)
  at **7:30 AM, 12:15 PM, 3:30 PM, 5:30 PM and 8:30 PM Vancouver time** (DST handled automatically).
  Its last step (`buffer.mjs check`) asks Buffer how many posts are scheduled per channel and fails the run, so GitHub
  emails you, if any channel has fewer than 5 (about one day) queued. Buffer's free plan caps the queue at 10 posts per channel.
  Each slot posts the next ad in the rotation to both the Facebook page and TikTok.
- `ads/state.json` remembers where the rotation is and which time slots are already scheduled on each channel, so no slot is ever posted twice.
- The Buffer token comes from the `BUFFER_ACCESS_TOKEN` repository secret.

## Adding a new ad

1. Make the ad in Canva at 1080x1920 with the logo and `amotherspassion.ca` on it.
2. Save the JPG as `ads/images/<id>.jpg` and add an entry to `ads/ads.json`.
3. Commit to `main`. It joins the rotation the next day.

## Manual run

Actions → "Buffer daily ads" → Run workflow. Set `dry_run` to 1 to preview without posting.

## Catalog ads (from Nov 25)

New posts are generated automatically from the live store instead of hand-made Canva copies:

- `scripts/catalog.mjs` snapshots every product and category from amotherspassion.ca into `site/catalog.json` (refreshed daily).
- `scripts/generate.mjs` renders 1080x1920 ads with `templates/ad.html`: one visual system (cream, terracotta, Cormorant + Jost) with layouts hero (one product, sale price when there is one), grid (category), text (explainer/tip slide) and end (shop slide). Every image carries the website logo (`assets/site/header-logo.png`) with the brand name and a solid amotherspassion.ca pill, both inside the area TikTok's and Facebook's overlays and crops never cover (y 350 to 1590; see the comment at the top of the template).
- Post kinds (Dec 8 2026, carousel-first), each day: 3 **explainer carousels** (one product in 5 slides: cover, what it does, how to use it, why you'll love it, shop; text from the product description, with each category's `use`/`why` lines in `ads/copy.json` as fallback), 1 **category carousel** (cover grid, 4 products, 2 lower- and 2 higher-priced, then a shop slide) and 1 **single** (a product, or every 4th a category grid). `info` (one-image tips) still exists but is not scheduled. Bumping `STYLE` in generate.mjs drops unposted ads made in an older look.
- Prices alternate between the lower and upper half of the catalog. Products round-robin across categories, each once before repeats. Wording and tips per category live in `ads/copy.json`.
- Buffer allows up to 10 images per post on Facebook and TikTok; a carousel counts as one of the 10 scheduled posts per channel on the free plan.
- `scripts/buffer.mjs fill` posts generated ads first (`ads/generated.json`), falling back to the original Canva ads in `ads/ads.json`.
- "Render sample ads" (ads-samples.yml) renders a preview batch into `ads/samples/` whenever the templates or wording change.

## Supplier videos

Clips go in the Drive folder "Supplier clips", with any file name. Once a day Claude lists the folder, adds new clips to
`videos/queue.json` (`node scripts/videos.mjs add <drive id> "<file name>"`) and opens a pull request. The pull request run puts a sheet of
stills from each clip on the `video-preview` branch; Claude writes the supplier, product and captions from that and merges. The push starts
`.github/workflows/supplier-videos.yml`, which adds the outro, renders 1080x1920 under 100 MB, uploads the file to Buffer and schedules it
on Facebook and TikTok. Every clip is posted (no daily cap), spread over the times in `videos/config.json`.

- `videos/state.json` remembers posted clips by Drive id, so a clip left in the folder is never posted twice.
- While videos are on, image ads fill at most 7 of Buffer's 10 places per channel (`image_queue_cap`), leaving room for videos.
- `videos/config.json`: `enabled` turns it all on or off, `outro` is the Drive id of the outro.
