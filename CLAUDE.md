# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Restaurant lunch menu aggregator for [reporyje.info](https://reporyje.info). Scrapes 10 local restaurants every 15 minutes via GitHub Actions, stores results as static JSON, and serves a vanilla JS frontend via GitHub Pages.

**Live site:** https://jidlo.reporyje.info/ (custom domain, see `docs/CNAME`; GitHub Pages default `dat0s.github.io/restaurace-menu-reporyje` also resolves)

No test suite or linter is configured — verification is running the scraper and diffing/inspecting `docs/menu-data.json`.

## Commands

```bash
npm run scrape          # Run all scrapers, output to docs/menu-data.json
npm ci                  # Install dependencies (clean)
node scripts/check-freshness.js   # Check live site for stale/fallback daily menus (all non-static restaurants)
node scripts/generate-og-image.js # Regenerate docs/og-image.png (puppeteer screenshot; bump ?v= in index.html meta tags)
node scrapers/run-local.js        # Local-PC scrape of Kantýna+Svoboda (FORCE_SCRAPE=1 skips freshness check)
node scripts/prerender.js         # Regenerate the pre-rendered HTML block in docs/index.html from menu-data.json
```

Test a single scraper:

```bash
node -e "const {scrapeKavarna} = require('./scrapers/kavarna.js'); scrapeKavarna().then(d => console.log(JSON.stringify(d, null, 2)))"
```

Svoboda and Pivovar return a weekend card on Sat/Sun without touching the network (`getDay()` guard), so a weekend test of them proves nothing; Kantýna has no such guard. Kantýna/Svoboda need `FB_COOKIES`/`IG_COOKIES` in the env (contents of a cookies.txt export) to get past the login wall.

Trigger GitHub Actions manually:

```bash
gh workflow run scrape.yml
gh run watch <run-id> --exit-status
gh run view <run-id> --log | grep -E "Scraping|OK: |fallback|stale|login|SESSION|429"   # per-restaurant tier outcome
```

When Node isn't available locally, this is also the way to verify a scraper change end-to-end: push, run the workflow, then inspect `git show origin/master:docs/menu-data.json`. The CI run commits the regenerated `menu-data.json` + `index.html` itself.

## Architecture

```
GitHub Actions (cron */15) → scrapers/run-light.js → docs/menu-data.json
                                                     → scripts/prerender.js → docs/index.html → GitHub Pages

Kantýna + Svoboda backups (Mon/Tue/Fri 7–11 h, only when the live site is stale), both → scrapers/run-local.js → git push:
  Coolify container: scripts/server-scheduler.js → scripts/server-scrape.sh   ("data: update menu (server)")
  Windows task:      scripts/local-scrape.ps1                                 ("data: update menu (local)") — disabled since 2026-11-23
```

All three writers commit to master, so pushes race; the backups reset to `origin/master` before each run. On a failed push `server-scrape.sh` re-applies the scraped restaurants onto the latest master (`scripts/reapply-menu.js`) and retries, up to 5 pushes; the disabled Windows script only retries on its next run.

- **scrapers/** — One file per restaurant, each exports an async function returning a standardized object
- **scrapers/run-light.js** — Orchestrator: runs all scrapers, upserts into JSON, sorts daily-menu restaurants first, then static-menu ones (each group by Czech collation)
- **scrapers/utils.js** — `readData()`, `writeData()`, `upsertRestaurant()` for docs/menu-data.json, plus helpers shared by the OCR parsers: `isMenuFresh()`, `CLOSED_DAY_RE`, `stripAllergens()`, `weekRangeOf()` (see Key Gotchas)
- **scripts/prerender.js** — Injects static HTML for each restaurant between `<!-- PRE-RENDERED-MENU -->` markers in `docs/index.html` so crawlers without JS still see menu content; `docs/script.js` replaces it client-side with the interactive version. Runs after every scrape (CI and local task alike) — a manual edit to `menu-data.json` without re-running this leaves the pre-rendered HTML stale.
- **docs/** — Static frontend (index.html, script.js, style.css) served by GitHub Pages from /docs on master, custom domain via `docs/CNAME`
- **menu-images/** — Manual fallback intake folder: user uploads `kantyna.jpg` / `svoboda.jpg` weekly via github.com when automated Meta scraping fails

## Scraper Return Schema

Every scraper must return this shape:

```javascript
{
  name: 'Restaurant Name',        // Used as unique key for upsert
  source: 'https://...',          // Link shown in card footer
  phone: '+420 xxx xxx xxx',      // Shown in card footer (optional)
  menuDate: 'Úterý 17. 3.',      // Shown under restaurant name (or '' to hide)
  scrapedAt: new Date().toISOString(),
  sections: [{
    title: 'Section Name',        // e.g. 'Hlavní jídla', 'POLÉVKA'
    items: [{
      name: 'Dish name',
      price: '159 Kč',
      soldOut: true,              // Optional, renders strikethrough red
      link: 'https://...'        // Optional, renders name as clickable link (https only)
    }]
  }]
}
```

## Scraper Types

| Type                                                       | Tool                                                               | Restaurants                                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------- |
| Static HTML (fetch + cheerio)                              | cheerio                                                            | Kavárna na Náměstí, Řeporyjská Sokolovna                              |
| JSON API                                                   | fetch                                                              | Jídelna Pohotovka (pohotovka.cz/menu/menu.json, needs Referer header) |
| Dynamic + OCR                                              | puppeteer + tesseract.js                                           | Pivovar Řeporyje (image menu → Czech OCR → text)                      |
| 4-tier cascade (puppeteer → Python → local OCR → fallback) | puppeteer + Python (facebook-scraper / instaloader) + tesseract.js | Kantýna STAPO (Facebook), Řeznictví Svoboda (Instagram)               |
| Hardcoded static                                           | none                                                               | Papa Cipolla, HQ Pippi Grill, DÖNER KEBAB HOUSE, Mama Bowl            |

## Adding a New Restaurant

1. Create `scrapers/newrestaurant.js` exporting an async function
2. In `scrapers/run-light.js`: require it, add to the `scrapers` array. If its menu is permanent, also add the name to the static-menu lists in `scrapers/run-light.js` (sorting), `docs/script.js` (`staticMenuNames`, shows "Stálé menu") and `scripts/check-freshness.js` (`STATIC_MENUS`, excluded from the alert); a multi-day (Po–Pá sections) menu needs its name in `isMultiDay` in `docs/script.js`
3. Add a card border color in `docs/style.css` (`.card:nth-child(N)`)
4. Run `npm run scrape` to verify output
5. Commit scraper + updated menu-data.json

## Frontend Behavior

- Fetches menu-data.json with `cache: 'no-store'` and timestamp cache-bust
- Hides "Polední menu" section title when it's the only section (redundant with page heading)
- Shows sold-out items in red with strikethrough and "Vyprodáno" label
- Items with a `link` field render as `<a href>` (scheme validated to `https?://` before use)
- Auto-refreshes page every 12 hours
- Stale data warning if >24 hours old
- Multi-day restaurants (Kantýna, Svoboda, Pivovar): today's section shown first; rest collapsed behind "Zobrazit celý týden"

## Key Gotchas

- **Kantýna & Svoboda — Meta IP blocking**: anonymous requests from GitHub Actions datacenter IPs are blocked by Facebook/Instagram, but with _valid_ `FB_COOKIES`/`IG_COOKIES` secrets the puppeteer tier does work from CI (verified 2026-10-19: FB group feed loaded, Kantýna parsed, IG profile loaded). So when both restaurants sit on the fallback card, suspect expired secrets first (`gh secret list` shows their age) before the IP. Scrapers use a 4-tier cascade: `tryAutomated()` (fetch → cookie'd fetch → puppeteer, and for Svoboda a second cookie-less puppeteer retry since a dead session's login-wall redirect can poison even the anonymous view) → Python tier (`scrapers/py/fb_group_images.py` via facebook-scraper / `ig_profile_images.py` via instaloader, spawned through `scrapers/py-bridge.js`) → `ocrLocalImage()` → `fallbackResult()`. Each tier must return `null` (not the fallback) on failure so the next tier runs.
- **Python tier needs cookies**: the FB group redirects to /login and IG graphql returns 403 without a session — `FB_COOKIES`/`IG_COOKIES` secrets must hold cookies of a throwaway account that is a member of the Kantýna FB group. Setup guide: `scrapers/py/README.md`. Without valid cookies the Python tier fails gracefully and the cascade continues.
- **Dead IG/FB session diagnosis**: an expired/invalidated session makes _every_ tier fail, and Instagram's failure mode is a misleading `429 Too Many Requests` on `web_profile_info` (both direct fetch and instaloader) rather than a clean auth error — it is not a real rate limit. The puppeteer tier is the reliable signal: it logs `IG SESSION INVALID/EXPIRED` when the profile page redirects off `/svoboda_reznictvi`. Fix is re-exporting cookies per `scrapers/py/README.md` §4, not backing off request rate.
- **Freshness guard**: every tier result passes `isMenuFresh(menuDate)` (`scrapers/utils.js`) — menus dated before Monday of the current week are discarded so a stale `menu-images/*.jpg` can never keep last week's menu on the site. Empty/unparseable dates are treated as fresh. `run-light.js` also refuses to copy a stale previous `menuDate` onto a result with an empty date.
- **Stale-menu e-mail alert**: `.github/workflows/notify.yml` (Mon/Tue/Fri ~11:15 Prague) runs `scripts/check-freshness.js` against the live site; if any non-static restaurant is fallback/stale (dated before this week's Monday) the job exits 1 and GitHub e-mails the owner about the failed run — that's the whole notification mechanism, no SMTP.
- **Local scheduled task** (disabled 2026-11-23, superseded by the Coolify container; still registered — `Enable-ScheduledTask ReporyjeMenuScrape` revives it as a fallback): the task lives on whichever PC ran `scripts/setup-local-task.ps1` — not necessarily the machine you're on (`Get-ScheduledTask -TaskName ReporyjeMenuScrape` / `%LOCALAPPDATA%\reporyje-menu` missing means it's elsewhere; `git log --grep='(local)'` shows when it last pushed). Windows task `ReporyjeMenuScrape` (Mon/Tue/Fri 7–11 h) runs `scripts/local-scrape.ps1` in a dedicated clone at `%LOCALAPPDATA%\reporyje-menu\repo` — first checks live freshness, scrapes only Kantýna+Svoboda (`WATCHED` in `run-local.js` — other stale restaurants are ignored) from the residential IP (cookies in `%LOCALAPPDATA%\reporyje-menu\`), runs `scripts/prerender.js`, and pushes `data: update menu (local)`. Setup: `scripts/setup-local-task.ps1` (see `scrapers/py/README.md`). Wed/Thu are skipped (weekly menus don't change midweek) — a missed run is caught up whenever the PC next wakes (`StartWhenAvailable`; if that lands on Wed/Thu, `run-local.js`'s day guard makes it a no-op, use `FORCE_SCRAPE=1` to scrape by hand), and the script waits up to ~3 min for DNS before `git fetch` since such catch-up runs start before the network is up. Log at `%LOCALAPPDATA%\reporyje-menu\scrape.log` — check it first when the task's `LastTaskResult` is non-zero; exit 1 usually just means "scraped but no fresh menu found," not a task failure (`Get-ScheduledTaskInfo -TaskName ReporyjeMenuScrape` shows run history).
- **Coolify server scrape (replacement for the local task)**: `Dockerfile` (Node 24 — puppeteer 25 needs ≥22.12; `unzip` is required for puppeteer's Chrome download; Python venv with `scrapers/py/requirements.txt`; `TZ=Europe/Prague`) runs as an app on coolify.vavo.cz (team "Přívětivé Řeporyje", project reporyje.info / production, volume on `/data`). Entrypoint `scripts/server-scheduler.js` runs `scripts/server-scrape.sh` every 20 min Mon/Tue/Fri 7–11 h Prague time (scheduling is in-container, not Coolify scheduled tasks); the script mirrors `local-scrape.ps1` in a clone at `$DATA_DIR/repo` and pushes `data: update menu (server)`. Env: `DEPLOY_KEY` (repo deploy key "coolify-server-scrape", read-write) or `GITHUB_TOKEN`, `FB_COOKIES`, `IG_COOKIES`, `RUN_TOKEN` (guards `GET /?token=` status+log and `POST /run?token=[&force=1]` on port 3000; `/health` is open). Operating it: the instance's REST API is off, so REST-based Coolify MCP servers don't work — use the web UI; the app's repo URL must be `…/tree/master` (Coolify otherwise assumes `main`); changing env vars shows "Changes pending" and only takes effect after **Redeploy**; to test by hand open the app's Terminal and run `FORCE_SCRAPE=1 bash /app/scripts/server-scrape.sh` (this really pushes). Verified 2026-11-22 (Kantýna scraped + pushed) and 2026-11-23 (scheduled weekday run pushed with Svoboda fresh). Without cookies both FB and IG redirect to login from this datacenter IP (unlike the home PC, where anonymous IG sometimes works), so dead cookies take out this path entirely.
- **Cookie expiry dates lie**: a cookies.txt whose `c_user`/`xs`/`sessionid` expire in 2027 can still be dead — Meta revokes sessions server-side. The real signal is the scrape log (`Redirected to login` for Kantýna, `IG SESSION INVALID/EXPIRED` for Svoboda). Fresh exports go to GitHub secrets (`gh secret set FB_COOKIES < file`) and the Coolify env vars (+ Redeploy); `%LOCALAPPDATA%\reporyje-menu\{fb,ig}_cookies.txt` only matters if the Windows task is re-enabled.
- **Node version**: puppeteer 25 requires Node ≥22.12, so both workflows (`scrape.yml`, `notify.yml`) and the `Dockerfile` pin Node 24 — keep them in sync when bumping puppeteer or Node.
- **menu-images/ fallback**: When automation returns `null`, the scraper OCRs `menu-images/kantyna.jpg` (or `svoboda.jpg`) using Tesseract `ces`. User replaces the file weekly via github.com upload. File must be JPEG or PNG — magic-byte validated before OCR.
- **Holiday / closure days**: both `parseMenuText`s reject a parse where any day has <3 items (dropped OCR line), _except_ a day whose only items match `CLOSED_DAY_RE` (`scrapers/utils.js` — "STÁTNÍ SVÁTEK", "ZAVŘENO", …), which is kept as a single price-less item. Without that exemption a public-holiday Monday discards the whole week's menu.
- **Kantýna full-res photos**: the FB group feed serves posters at ~526 px, where Tesseract drops whole lines (then the <3-items check rejects the menu). `collectFullResPhotos()` opens the newest few group photo pages (`/photo/?fbid=…&set=g…`) and OCRs their 1536×2048 version first; feed-sized images are only the fallback.
- **Svoboda undated posters**: normally the image carries "DENNÍ MENU 21.9.- 25.9."; some weeks (e.g. after a holiday) it's just ÚTERÝ…PÁTEK with dishes and no header/date. `ocrImages` accepts such an image only if the IG post's `taken_at` is in the current week and the text parses into day sections, and sets `menuDate` to the post's Mon–Fri range (`weekRangeOf`). DOM-scraped images have no `taken_at`, so they still need the header.
- **Allergen noise in OCR'd dish names**: every OCR parser (Kantýna, Svoboda, Pivovar) passes item names through `stripAllergens()` (`scrapers/utils.js`), which removes allergen lists in parentheses or at the end of a name, including OCR-garbled "A" prefixes ("omáčka NA7", "kroupami L3,7,9", "15357", "13:7"). Apply it to item names only, never to raw lines — dates and prices must survive. Kantýna's `parseMenuText` additionally strips trailing digits per line but guards the "CENA POLEDNÍHO MENU NNN" price line so the default price is still extracted.
- **Mama Bowl is hand-maintained**: mamabowl.cz/menu (Zyro builder) renders the whole menu as images, so `scrapers/mamabowl.js` only checks the page is reachable and returns hardcoded items. To re-sync, grep the page HTML for `assets.zyrosite.com/.../dsxDcPXJrU02q8vj/<file>` image names, download each via `https://assets.zyrosite.com/cdn-cgi/image/format=auto,w=1024/dsxDcPXJrU02q8vj/<file>` and compare names/prices by eye. Struck-through prices on combo images are the "before discount" sum — use the green price tag. The "Happy Hour" section is a promo copied from a poster on the page; remove it when the poster disappears.
- **Pivovar OCR**: Daily menu is an image on pivovarfood.cz (Weblium). The scraper scrolls to trigger lazy loading, finds the image by Weblium resource group ID `6685145de189dbc54c372591`, then runs Czech OCR. Day names (Pondělí–Pátek) are parsed as section headers.
- **Sokolovna data path**: Uses `nextData.props.app` (NOT `pageProps.app`). Prices are in haléře (÷100). The site's top-level `sections` list only carries permanent menus (currently burger + wing) — the daily "Polední menu" lunch section can disappear from it entirely (the restaurant stopped publishing one), in which case the scraper falls back to `menuDate: 'Polední menu nenalezeno'` while still returning the permanent sections correctly. This is a real site-content state, not a scrape failure — don't "fix" it by treating it as broken.
- **Frontend menuDate is not always a date**: `docs/script.js`'s date-line renderer only prefixes `menuDate` with "Na webu restaurace je k dispozici menu z ..." when it matches a `D.M.` pattern; a non-matching value (e.g. Sokolovna's "Polední menu nenalezeno") is shown as plain status text instead. Any scraper returning a human-readable status in `menuDate` relies on this — don't remove the date-pattern check when touching that code.
- **Kavárna closed on Mondays**: the site keeps showing Sunday's menu then, so on Monday (unless the header is a "Pondělí" date) `scrapers/kavarna.js` drops the daily "Hlavní jídla" section, prepends the Sokolovna-style "Na dnes není žádné denní menu" marker and sets `menuDate: 'V pondělí zavřeno'` (non-date, so `check-freshness.js` doesn't alert on Sunday's date).
- **Pohotovka API**: Requires `User-Agent` and `Referer: https://pohotovka.cz/` headers or returns 401.
- **menu-data.json conflicts**: GitHub Actions commits this file every 15 min. When pushing local changes, expect merge conflicts — resolve by re-running `npm run scrape` after rebase.
- **Sort order**: daily-menu restaurants first, then the static ones (DÖNER KEBAB HOUSE, HQ Pippi Grill, Mama Bowl, Papa Cipolla), each group via `localeCompare('cs')`. Restaurant names in the code must match the scraper's `name` exactly (e.g. Kavárna is "Bistro a Kavárna Na náměstí").

## Language

The UI and all user-facing text is in Czech. Restaurant names, section titles, and item names are Czech.
