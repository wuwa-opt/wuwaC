# WuWa Optimizer

**Live:** https://wuwa-opt.github.io/wuwaC/

Local-first web app for Wuthering Waves: a personal Echo inventory plus a
solver that searches your own Echoes for the best build per character —
the Genshin Optimizer loop, translated to Echoes/Sonatas and (v2) teams.

Project memory and architecture rules: [`AGENTS.md`](AGENTS.md).
Game-mechanics ground truth: [`docs/WUWA_GAME_REFERENCE.md`](docs/WUWA_GAME_REFERENCE.md).

```bash
npm run dev      # local dev server
npm run test     # vitest (single run)
npm run build    # tsc + production build (also emits the service worker)
npm run preview  # serve dist/ at http://localhost:4173/wuwaC/
npm run lint     # eslint
npm run perf     # measure dist/ and run a short optimizer benchmark
npm run test:e2e # run Chromium against dist/ with a temporary profile
```

Game data is sourced from the encore.moe community API by a sync script
(`npm run sync`, run weekly in CI; every update is a reviewed pull request)
and never hand-typed from memory. Browsers only download the reviewed copy
this site publishes, and load game art from encore.moe. No backend,
no accounts: user data lives in IndexedDB (Dexie.js), in each visitor's own
browser. **Database → Your data → Export everything** is the only durable
copy — clearing site data erases it.

## Compare and plan upgrades

- In **Calculator → Echo Loadout → Compare builds**, choose two loadouts
  for the selected character. Each optimizer result also has **Compare this
  result**. Both columns use the same current weapon, character settings,
  rotation and enemy. The stat rows exclude rotation buffs. Rotation DPR
  includes them. Pick the main Echo for equipped gear since the inventory
  records who wears each Echo but has no slot order.
- Shared links opened with **Optimize with my Echoes** and saved reference
  builds are comparison options. They never enter your inventory.
- In **Echo pins and exclusions**, keep a slot fixed, require or exclude an
  owned copy, or limit replacements from your current five picks. Reordering
  costs no replacements. These settings apply only to Calculator searches.
  If a search fails, check the feedback on your filters, cost, Sonata pieces
  and minimum stats.
- Use **Rotation Builder → My rotations** to save named timelines per
  character. Loading replaces the actions, buffs, timing, Crit mode and
  Resonance Mode. Your equipment and enemy settings stay in place.
- In **Calculator → Rotation Builder → Echo upgrades and farming**, pick
  five Echoes and add a damaging action. Select an unfinished 5★ Echo to
  see its current roll quality and best-case damage per rotation at +25.
  The planner keeps existing substats and tries every combination of
  distinct top-tier rolls on the open lines. Roll probabilities are unknown.
  It upgrades a selected piece in place or tries an outside copy in each
  legal slot, keeping the other four fixed.
- **Farming targets** ranks one swap per slot. Each comparison puts both
  pieces at 5★ +25 with identical recorded substats to isolate the effect
  of the Echo, main stats and Sonata. Gains are independent. Check the
  listed inventory matches before farming. Both previews respect the cost
  cap, required main Echo and minimum stats. Optimizer pins and inventory
  filters apply only to searches.
- In **Teams → Allocate Echoes across this team**, choose **Compare all 6
  orders** to see how picking first or last affects each character's score.
  Each character takes the best build left at their turn, so even all six
  orders can miss the joint optimum. Select an order to preview, save or
  equip its builds. Previewing leaves the team's saved priority unchanged.

## Backup reminders

**Database → Your data** offers in-app reminders every 30 days by default,
every 7 days, or off. The timer starts when saved data is first detected
and resets on an export request. Check that your browser actually saved
the file. A reminder can be snoozed for a week.

Backup format v2 includes custom rotations. Version 1 still imports.
Merging a v1 backup preserves your rotations. Replacing all data with it
clears them. Reminder preferences stay in this browser.

## Checking a production build

Run `npm run build` first. Both checks below use the resulting files in
`dist/`. CI, Pages builds and changed game-data syncs run both checks.

- Install the browser once with `npx playwright install --only-shell chromium`.
  On Linux, add `--with-deps` if system libraries are missing. Run
  `npm run test:e2e` with port 4173 free. Playwright starts and stops the
  preview server. The tests use synthetic backups, a blank scanner image
  and separate browser profiles. They cover offline reloads, OCR caching,
  rotation persistence, worker searches, team allocation and share links.
- Run `npm run perf` for a Markdown report in the terminal and the GitHub
  Actions job summary. The gzip limits are 165 KiB for JS and CSS linked
  from the HTML and 455 KiB for all JS and CSS in `dist/assets` excluding
  the game snapshot. The snapshot must stay separate. Review the cause of
  growth before changing limits in `scripts/bundleMetrics.ts`.
- The short benchmark measures the median of three searches after a warmup
  on fixed 18- and 120-Echo inventories. The 18-Echo cases also check the
  top five results and legal combination count against brute force.
  Inconsistent results fail the check. Timings are informational and vary
  by machine. Use `npm run bench` for the full benchmark.

## Deploying

Pushing to `main` runs `.github/workflows/deploy.yml` (lint → test → build →
performance and browser checks → GitHub Pages). Other branches and PRs run
`ci.yml` with the production checks and a dependency audit.

- `base` in `vite.config.ts` must match the repo name (`/wuwaC/`). The
  canonical address is the one `CANONICAL_URL` constant in `src/site.ts`
  (`index.html` is filled from it); update both if the repo is renamed or moved.
- `.github/workflows/sync-gamedata.yml` syncs game data weekly and opens a PR
  for review. It needs "Allow GitHub Actions to create and approve pull
  requests" enabled in the repo settings, and only runs in `wuwa-opt/wuwaC`.
- The build ships a service worker (vite-plugin-pwa): the app works offline
  and is installable. Open tabs show a "new version available" banner after a
  deploy rather than swapping code underneath the user.

## Moving from the old address

WuWa Optimizer now lives at **https://wuwa-opt.github.io/wuwaC/**. Browsers
store data per web address, so your Echoes, roster, builds and teams did not
move automatically:

1. Open the old site, https://carmukyo.github.io/wuwaC/. It still works and
   shows a "moved" banner.
2. Click **Export backup** and save the file.
3. Open the new site, go to **Database → Restore from backup…**, and pick the
   file. Merge shows matching ID counts and lets you keep current rows or
   use backup rows on conflicts. Replace deletes all current rows before
   restoring the file, including anything absent from the backup.

Shared build links (`#b=…`) keep working. On the old site, use "Open this
shared build on the new site". Older rotations that include an Echo skill
may lack its source. Equip the intended Echo in slot 1, remove the old skill
blocks and add them again in the Calculator before optimizing. Save a new
build to use the corrected rotation for team allocation.

Fan-made tool; not affiliated with or endorsed by Kuro Games.
