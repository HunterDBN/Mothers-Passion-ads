# Mother's Passion ads

Ad images made in Canva and posted to Facebook and TikTok through Buffer.

## How posting works

- `ads/ads.json` lists every ad (id, caption, Canva link). Images live in `ads/images/<id>.jpg`.
- `.github/workflows/buffer-daily.yml` runs about every 2 hours (each run starts the next one itself, with cron as a second trigger) and tops up the Buffer queue (up to 14 days ahead, or until Buffer's queue limit) with 5 posts a day
  (07:30 single, 12:15 carousel, 15:30 educational, 17:30 single, 20:30 carousel)
  at **7:30 AM, 12:15 PM, 3:30 PM, 5:30 PM and 8:30 PM Vancouver time** (DST handled automatically).
  Its last step (`buffer.mjs check`) asks Buffer how many posts are scheduled per channel and fails the run, so GitHub
  emails you, unless every slot left today and all 5 of tomorrow's are scheduled on both channels. Each run also re-queues any slot whose post disappeared from Buffer (failed or deleted). Buffer's free plan caps the queue at 10 posts per channel.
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
- `scripts/generate.mjs` renders 1080x1920 ads with `templates/ad.html` (layouts: arch, framed, sale with was-price, category grid, educational card, and a carousel end slide). Every image carries the logo (`assets/logo.png`) and amotherspassion.ca.
- Three post kinds (Dec 2026), each day: 2 **single** posts (a product, or every 4th a 2x2 category grid), 2 **carousels** (cover, 4 products from one category, 2 lower- and 2 higher-priced, then a shop slide; one Buffer post with 6 images), and 1 **educational** post (how to use a product or why we love it, from the product's own description, or a category how-to tip from `ads/copy.json`).
- Prices alternate between the lower and upper half of the catalog. Products round-robin across categories, each once before repeats. Wording and tips per category live in `ads/copy.json`.
- Buffer allows up to 10 images per post on Facebook and TikTok; a carousel counts as one of the 10 scheduled posts per channel on the free plan.
- `scripts/buffer.mjs fill` posts generated ads first (`ads/generated.json`), falling back to the original Canva ads in `ads/ads.json`.
- "Render sample ads" (ads-samples.yml) renders a preview batch into `ads/samples/` whenever the templates or wording change.
