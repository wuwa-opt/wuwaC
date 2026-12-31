# Agents.md — WuWa Optimizer

This file is project memory. Read it at the start of every
session. Full game-mechanics detail lives in
`docs/WUWA_GAME_REFERENCE.md` — read that too before touching anything in
the domain/calculation layer. Where this file and your own background
knowledge about Wuthering Waves disagree, this file (and the reference
doc) win — the game patches often and your training data may predate the
current patch.

## What this project is

A local-first, client-only web app for Wuthering Waves that mirrors what
frzyc's Genshin Optimizer does for Genshin: a personal Echo/character
database plus a solver that searches the user's own Echo inventory for the
best gear combination for a given character and objective. No backend, no
account system — everything lives in the browser (IndexedDB).

## Tech stack & commands

- React + TypeScript (Vite), strict mode.
- Zustand for state, Dexie.js over IndexedDB for persistence.
- Tailwind for styling.
- Vitest for tests.
- Optimizer search runs inside a Web Worker.

```
npm run dev       # local dev server
npm run test       # vitest
npm run build       # production build (+ service worker, manifest)
npm run preview    # serve dist/ at http://localhost:4173/wuwaC/
npm run lint       # eslint
npm run perf       # after build, check gzip budgets and report short optimizer benchmarks
npm run test:e2e   # after build, Playwright Chromium on port 4173 (npx playwright install --only-shell chromium)
npm run sync       # encore.moe -> src/data/generated/ (CLI; CI runs it weekly via sync-gamedata.yml — avoid ad-hoc full syncs, ~370 requests)
npm run bench      # optimizer benchmark vs the brute-force oracle (manual; synthetic + realistic inventories, n = 12..300; WORKERS=k, INVENTORY=, REFERENCE_MAX=; OBJECTIVE=rotation = Jiyan's 11-block rotation)
npx tsx scripts/gamedata-summary.ts <before.json> <after.json>   # Markdown change summary used in sync PRs
```

## Hosting (GitHub Pages)

Canonical deploy: https://wuwa-opt.github.io/wuwaC/ (repo `wuwa-opt/wuwaC`),
by `.github/workflows/deploy.yml` on push to `main`; `ci.yml` runs
lint/test/build on other branches and PRs. Still client-only: the app must
work offline and from any static host.

Two deploy modes from one codebase, picked at build time (`src/site.ts`,
`siteMode()` in `vite.config.ts`):

- **Live** (default, `wuwa-opt/wuwaC`): the app, plus a dismissible
  first-run hint ("Coming from carmukyo.github.io/wuwaC? Import your
  backup") when the DB is empty (`ImportHint`, key
  `wuwa-import-hint-dismissed`).
- **Moved** (`VITE_MOVED_TO=<https URL ending in />`, set from the repo
  variable `MOVED_TO`): the original `carmukyo/wuwaC`, kept up as a
  migration page. It works normally but shows a persistent banner with an
  Export backup button and a link to the new site (`MovedBanner`). A pending
  `#b=` share link gets an "Open this shared build on the new site" link
  with the same fragment. The value is validated at build time
  (`parseMovedTo`) and is never derived from the page.

The canonical URL lives in one constant, `CANONICAL_URL` in `src/site.ts`.
`index.html` uses a `%SITE_URL%` placeholder that `vite.config.ts` fills.
Never hand-copy the host into HTML or components.

- `base: '/wuwaC/'` (`vite.config.ts`) must match the repo name. Reference
  `public/` files via `import.meta.env.BASE_URL`, never a leading `/`.
  Routing is hash-based (`#section`, `#b=`), so no 404.html fallback exists.
- Service worker via vite-plugin-pwa (`registerType: 'prompt'`, build-only).
  `UpdatePrompt.tsx` (mounted in `main.tsx`, outside `App`) shows the
  reload banner. Never let the SW cache encore.moe or `gamedata/**`;
  `activeSnapshot.ts` owns game data via IndexedDB.
- **Build chunks.** `snapshot` (game data), `vendor`, and app code are split
  (`codeSplitting.groups`) so a code-only deploy doesn't re-download the
  data. Pages are lazy-loaded per section (`App.tsx` `PAGE_IMPORTS`, with
  idle prefetch), so the shell entry chunk carries no page or snapshot code.
  `build.rolldownOptions.plugins` ships the snapshot as a minified JSON
  string.
- **Game data publication.** `vite.config.ts` `gamedataPublication()` emits
  `gamedata/manifest.json` and the content-addressed
  `gamedata/snapshot-<checksum>.json` from the committed snapshot on every
  build (also served by `npm run dev`). New data reaches users only by
  merging a reviewed PR:
  - `.github/workflows/sync-gamedata.yml` (weekly + manual, guarded to
    `wuwa-opt/wuwaC`) runs `npm run sync` and every gate in a read-only job.
  - A write job that runs no npm then commits the artifact to
    `data/gamedata-sync` and opens or updates a PR with a
    `scripts/gamedata-summary.ts` change summary.
  - A timestamp-only sync opens no PR. Nothing auto-merges.
  - It needs the repo setting "Allow GitHub Actions to create and approve
    pull requests".
- **Security headers.** A build-only `<meta>` CSP (`contentSecurityPolicy()`
  in `vite.config.ts`):
  - `connect-src 'self'` (browsers never call the provider API);
  - `img-src` adds `https://api.encore.moe` for game art;
  - `media-src blob:` only, for the Echo scanner's picked screen recording
    (opened via an object URL; Chromium rejects it without this);
  - the inline theme script is allowed by an auto-computed sha256, never
    `'unsafe-inline'`/`'unsafe-eval'`.

  Any new origin the app talks to needs a matching directive there. Meta CSP
  can't set `frame-ancestors`. zod runs jitless (`data/zodConfig.ts`, the
  first import of `data/schema.ts`), so it needs no `eval`. The referrer
  policy is `no-referrer`. Fonts are self-hosted (`@fontsource` woff2 via
  `@font-face` in `index.css`, latin subset, precached); never load Google
  Fonts or another font CDN.
- **CI.** After building, CI, deploy and changed game-data syncs run
  `npm run perf` and `npm run test:e2e`. See README for the thresholds
  and browser setup. Every action is pinned to a full commit SHA (Dependabot updates
  them). `pages: write`/`id-token: write` live on the deploy job only, never
  on a job that runs `npm ci`. CI also runs
  `npm audit --omit=dev --audit-level=high`.
- **Dependabot and `main`.** One PR per major version. Gate and merge them
  one at a time, and watch the next deploy after an Actions major (CI
  doesn't run `deploy.yml` or `sync-gamedata.yml`). Never add a
  `version-update:semver-major` ignore to `.github/dependabot.yml`: an
  `ignore` rule also suppresses security updates. The ruleset
  `protect-main` blocks force-push and deletion on `main`. Don't make a
  check required: sync PRs opened with `GITHUB_TOKEN` never run `ci.yml`.
- User data lives only in visitors' browsers. `state/backup.ts` is the
  whole-DB export/restore (versioned `wuwa-optimizer-backup` JSON, zod-validated);
  `state/persistence.ts` requests non-evictable storage. A new user table
  must be added to the backup format (bump `BACKUP_VERSION`, keep reading
  previous versions). Dexie v2 and backup v2 add saved rotations. Version
  1 backups still import with an empty rotations table.
- **Storage is per origin.** The app lives on its own origin
  (`wuwa-opt.github.io`), so other Pages repos can't read or poison its
  IndexedDB / Cache Storage. Keep IndexedDB/localStorage names prefixed
  (`wuwa-optimizer`, `wuwa-*`) and never rename existing ones: users'
  backups and the first-run hint rely on them. Never transfer or delete
  `carmukyo/wuwaC`; it is the only place existing users' data can still be
  exported from. Keep third-party JS out of the `wuwa-opt` org's Pages sites
  for the same reason.

(Update this block as the real scripts are set up — keep it accurate.)

## Architecture — one-way dependency, do not violate

```
UI (React components)
   -> Optimizer layer (worker-hosted search)
      -> Domain/calculation layer (pure TS functions, no React)
         -> Data layer (static character/weapon/echo/sonata data)
```

- **Data layer**: character/weapon/echo/Sonata data is sourced from the
  encore.moe API (`https://api-v2.encore.moe/api/en`) via an offline sync
  step, not hand-typed — see `docs/WUWA_GAME_REFERENCE.md` section 8 for
  the full fetch-validate-cache-fallback pipeline. What the rest of the
  app actually reads at runtime is a bundled/cached snapshot, never a
  direct blocking fetch on page load.

  Runtime contract (`data/activeSnapshot.ts`, React bridge
  `state/snapshotStore.ts`). The fallback order is:
  1. **Validated IndexedDB cache** (`gamedataCache`/`active` row: payload +
     FNV checksum). The checksum is recomputed on every read; zod validation
     is memoised once per (production build, checksum).
  2. **Bundled `snapshot.json`**, imported as a string and `JSON.parse`d. It
     is trusted at runtime, gated by `src/data/index.test.ts`.
  3. **Background revalidation** against the reviewed same-origin
     publication, which never blocks load: one
     `<base>gamedata/manifest.json` check per session
     (`cache: 'no-store'`), plus manual "Check for updates" on the Database
     page. The payload `<base>gamedata/snapshot-<checksum>.json` is
     downloaded only when the manifest is strictly newer. It must match the
     manifest's checksum, version and `fetchedAt` and pass zod before
     `writeCachedSnapshot` adopts it.

  Version decides who serves (matching-or-newer cache wins), adoption needs
  a strictly newer candidate, and newer-than-app publications are held out.
  Anything else keeps serving current data silently.

  Browsers never call the provider API (CSP `connect-src 'self'`).
  `data/providerSync.ts` is the single provider pipeline. It runs only in
  `npm run sync` (CLI) and the scheduled CI sync; never fork a second one.
  `data/gamedataPublication.ts` (pure) builds the manifest and payload for
  the build plugin and holds the client's manifest schema. Beyond that
  sync step, this layer is plain data; no game-math functions live here.
- **Domain layer**: pure functions, e.g. `computeStats(character, weapon,
  echoes, sonataBonuses) -> StatSheet` and `computeDamage(statSheet,
  skill, enemy) -> number`. Fully unit-testable without rendering
  anything. This is where the formulas from
  `docs/WUWA_GAME_REFERENCE.md` live.
- **Optimizer layer**: takes the domain layer's pure functions and
  searches combinations of Echoes, off the main thread. The search is
  exact:
  - **Search:** `searchExhaustive` uses cost-pattern enumeration plus
    branch-and-bound over an additive decomposition derived from
    `computeStats` and verified at runtime. It must return exactly what
    `searchReference` (brute force) returns. `search.test.ts` holds a
    seeded equivalence suite (including real-set inventories); keep it
    green for any search change.
    - The Sonata part of a bound (`addSetBound`) splits the remaining slots
      among sets per stat, each set capped by the distinct defs it still
      has among the remaining slots' candidates. Crediting every set's best
      bonus everywhere made 37-set inventories 20–25x slower.
    - The cut threshold starts at `seedFloor`, the N-th score of an exact
      search over each cost's 8 best Echoes. It is only a threshold: its
      combos are never inserted.
  - **Workers:** it runs in `defaultConcurrency` Web Workers as
    deterministic shards (`SearchShard`; units are first-two-Echo pairs
    dealt by position), merged by `mergeShardResults`.
    Domain math stays in `src/domain`; the optimizer only adds and compares
    vectors `computeStats` produced. The progress tracker
    (`createProgressTracker`, `protocol.ts`) fires the search's opening
    `report(0)` once, so the page learns `total` right after setup, not
    after the first step.
    - **Count:** `defaultConcurrency(poolSize, cores, device)` is pure.
      Pools under 40 Echoes get 1 worker; otherwise cores − 1, capped at
      8, at 4 on a phone and at 2 under 4 GB (`navigator.deviceMemory`).
      `readDeviceHints` counts as a phone Chromium's
      `userAgentData.mobile` or a touch-only device (coarse pointer, no
      fine pointer anywhere; a touch laptop isn't one).
    - Measured 2026-10-30 on the 240-Echo seed inventory
      (`npm run bench`):
      - 12 threads: 4 workers 14.6 s, 7 workers 12.5 s;
      - pinned to 4 cores: 4 workers 13.9 s, 7 workers 14.9 s;
      - each worker adds ~17-20 MB in Chromium.
    - CDP CPU throttling doesn't reach workers, so a slowed browser can't
      time this. Phone heat is unmeasured.
    - The count changes only the time: `search.test.ts` checks that 1, 2,
      4, 7 and 8 shards merge to the single-run result.
  - **Prepared scoring:** `search.ts` scores through
    `prepareObjective(spec, ctx)` (`domain/objectives.ts`, built on
    `domain/preparedScoring.ts`). It resolves everything that doesn't depend
    on the sheet once per search or shard. It returns exactly (`Object.is`)
    what `scoreSheet` returns, and defers errors to the first call, as
    `scoreSheet` does.
    - `scoreSheet` / `computeDamage` / `scoreRotationBlocks` stay the
      Calculator's path and the oracle.
    - Any change to them or their kit hooks must be mirrored in
      `preparedScoring.ts`, in the same floating-point operation order.
    - `preparedScoring.equivalence.test.ts` is the gate. Extend its random
      generators when adding a kit-state field or block kind. The search
      equivalence suite can't catch a scorer mismatch, because
      `searchReference` scores through the same `prepare()`.
    - Damage functions must not throw on sheet values: the prepared path
      validates inputs once, on an empty sheet.
    - Measured on 2026-10-30, Jiyan's 11-block rotation, 1 thread:
      - one score call: 19 µs -> 0.8 µs;
      - search on the bench's 4-set inventory: 3.5 s -> 0.4 s (n=200);
      - search on a 37-set, 240-Echo inventory: 90 s -> 39 s. There the
        search itself, not scoring, takes most of the time.
    - Time two code versions in separate processes. Loading both trees
      into one process distorted the measurements 2-5×.
  - **Pruning:** dominance pruning (`optimizer/prune.ts`) must never change
    the top-N result.
    - An Echo is dropped only with ≥ k + topN − 1 counted same-cost,
      same-set dominators, where k = `maxSameCostInCombo` (the most Echoes
      of that cost in one legal combo under the budget).
    - Def rules are in the `pruneDominated` comment; main-slot carriers
      need same-def dominators.
    - `prune.soundness.test.ts` (a seeded pruned-vs-unpruned property test)
      is the regression gate.
    - Relevant stats and main-slot carriers come only from `pruneInputs`
      (`optimizer/prune.ts`), shared by `prepare()` and the unused-Echo
      finder. Never re-derive them elsewhere.
  - **Cost budget:** the app always searches with 12 (Calculator, team
    allocation, unused-Echo finder) and never offers 10. 12 is a cap that
    covers every layout (4-4-1-1-1, 4-3-3-1-1, …), so a lower cap never
    scores higher. The engine still accepts `OptimizeRequest.costBudget:
    10 | 12` (the game caps at 10 before Data Bank upgrades, reference doc
    §2), and its tests cover both.
  - **Sonata lock tip:** the Calculator tells users with ≥ 100 candidate
    Echoes and no 5-piece lock that a 5-piece lock is many times faster.
    Re-measured after the Sonata-bound speedup on a 240-Echo dev-seed
    inventory in Chromium: no lock 8.6 s, 5-piece 1.0 s, 2+2 2.6 s. No
    numbers in the UI. Re-measure if the search changes.

    One dominator is unsound: several same-cost Echoes share a combo, and
    duplicate defs don't add Sonata pieces.
  - **minStats** are checked per slot-1 choice.
  - **Bounds and pruning both assume monotonicity:** the score never
    decreases when a sheet stat rises. A new objective that breaks this must
    disable both.
- **UI layer**: rendering and user input only. If you find yourself
  writing a stat formula inside a `.tsx` file, stop — it belongs in the
  domain layer.

## Core data model (adjust field names as the schema firms up, but keep this shape)

```ts
type Attribute = "Glacio" | "Fusion" | "Electro" | "Aero" | "Spectro" | "Havoc";

interface StatSheet {
  hp: number; atk: number; def: number;
  critRate: number; critDmg: number; energyRegen: number;
  healingBonus: number;
  attributeDmgBonus: Record<Attribute, number>;
  // basic/heavy/skill/liberation DMG bonus buckets, def ignore/shred,
  // resistance shred, etc. — see reference doc's stat list.
}

interface Character {
  id: string; name: string; attribute: Attribute; weaponType: string;
  baseStatsByLevel: /* curve or formula */ unknown;
  forteTree: unknown;         // skill tree, levels, passive unlocks
  resonanceChain: unknown[];  // S1..S6 effects
  skills: { id: string; motionValue: number; damageType: string }[];
  // TODO per character: verify against a live source before shipping,
  // see docs/WUWA_GAME_REFERENCE.md "Data sources"
}

interface Echo {
  id: string; setId: string; cost: 1 | 3 | 4;
  level: number; rarity: number;
  mainStat: { stat: keyof StatSheet | string; value: number };
  substats: { stat: string; value: number }[]; // up to 5
}

interface EchoSet {
  id: string; name: string;
  bonuses: { pieceCount: 2 | 3 | 5; effect: string /* structured later */ }[];
}

interface Build {
  id: string; characterId: string; weaponId: string;
  echoIds: string[]; // exactly 5, respecting cost budget
  notes?: string;
  context?: RosterEntry;  // the context the optimizer run used (see below)
  reference?: SharedBuild; // a saved share-link payload ("reference build")
}

// Build.context: the RosterEntry the optimizer run actually used, saved with
//   the build. It may be a calculator draft, not the Roster, and it must match
//   the build's character and weapon. Share links prefer it; builds without it
//   (saved before 2026-10-21) fall back to the current Roster entry.
// Build.reference: a saved v2 share-link payload. Its Echoes live only there,
//   never in ownedEchoes, and its echoIds are the placeholders ref:0..ref:4.
//   Code that resolves library echoIds against the inventory must skip
//   reference builds (isReferenceBuild).
// Build.enemy / Build.resonanceMode: the Calculator enemy settings
//   (EnemySettings {kind, level, baseRES}, domain/enemy.ts; the zod shape
//   repeats it and domain/enemy.test.ts keeps the two assignable) and the
//   Resonance Mode the run used. Every
//   save-from-a-run path writes them (RotationBuildList saveBuild,
//   allocation saveBuilds). resonanceMode is a plain string that consumers
//   check against characterResonanceModes(id); an unknown one counts as
//   unset. v3 share links carry them; only a mode the character has counts.
// Build.minStats: the sheet minimums the run used (OptimizeRequest.minStats,
//   as sheet fractions: 0.7 = 70% Crit Rate). Energy Regen is the sheet's
//   bonus, since no base is seeded. RotationBuildList saveBuild writes it,
//   allocation drafts copy it, and allocation and the unused-Echo finder
//   read it, only via optimizer/minStats.ts (effectiveMinStats: positive
//   finite entries, else absent). v3 share links carry it (1-8 positive
//   finite entries, each <= 100 000).
//   Editable after saving: the Builds page "Edit minimum stats" (own builds
//   only) calls updateBuild(id, { minStats }), which stores only positive
//   finite entries (effectiveMinStats), removes the key when none remain
//   (null clears) and throws on a negative or non-finite entry. The saved
//   Echoes and score are NOT recomputed. Fields and parsing are shared with
//   the Calculator (ui/minStatFields.ts).
// All five fields are optional and unindexed: no Dexie version bump, and
// backup format v1 is unchanged (new backups are a superset).

interface Team {
  id: string; name: string; characterIds: [string, string, string];
  priority?: [string, string, string]; // team-allocation order (below)
}

// Team.priority: a permutation of characterIds, read only via teamPriority
//   (anything else means team order; a malformed value parses as absent).
//   setPriority writes it once per reorder; setMembers drops it when it no
//   longer matches.
```

## Game-mechanics cheat sheet (see reference doc for full detail)

- **Stats**: HP, ATK, DEF, Crit Rate (base 5%), Crit DMG (base 150%),
  Energy Regen, Healing Bonus, and per-attribute DMG bonus (one of the 6
  elements), plus Basic/Heavy/Skill/Liberation DMG bonus buckets.
- **Echoes**: 5 slots, each Cost 1/3/4; a full loadout is normally capped
  at 12 total cost (commonly 1×4 + 2×3 + 2×1). Only slot 1's Echo skill is
  usable in combat; the rest are pure stat sticks. Main stat pool depends
  on cost (1-cost primary is HP%/ATK%/DEF%-only with a fixed flat-HP
  secondary; 4-cost has the widest pool including Crit Rate/Crit
  DMG/Healing Bonus). Up to 5 substats, unlocked
  by "Tuning," fixed once rolled.
- **Sonata sets**: equipping same-Sonata Echoes grants bonuses at 2 and 5
  pieces (a few sets instead use 1/3). You can run one 5-piece set, or mix
  two different 2-piece sets, across the 5 slots.
- **Forte tree**: per-character skill-upgrade tree (passive stat/damage
  nodes + active skill leveling).
- **Resonance Chain**: character's duplicate-copy upgrade track, S0–S6,
  each rank changing the kit (Genshin's Constellation equivalent).
- **Concerto Energy / Intro & Outro Skills**: each character has a
  Concerto gauge filled by basic attacks/dodges/skills; swapping
  characters at full gauge fires the outgoing character's Outro Skill and
  the incoming character's Intro Skill simultaneously — this is where
  cross-character buffs and off-field damage come from, and it's the
  mechanic the v2 team/rotation layer needs to model.
- **Damage formula** (source: the Wuthering Waves Fandom wiki's Damage
  page — see `docs/WUWA_GAME_REFERENCE.md` section 6 for the full,
  authoritative derivation; don't approximate from memory):
  `Damage = BaseDamage × Resistances × Bonuses`, where `Resistances =
  ResMultiplier × DefMultiplier × DmgReductionTotal × ElemReductionTotal`
  and `Bonuses = DmgBonusPercent × DmgAmplifyTotal × SpecialDmgPercent ×
  CritMultiplier` — these are each independent multiplicative terms, not
  one summed bucket. Implement one small pure function per term.

## Coding conventions

- TypeScript strict mode; no `any` in the domain/optimizer layers.
- Every function in the domain layer gets a unit test with a
  hand-computed expected value — not just a snapshot test.
- File layout mirrors the architecture: `src/data/`, `src/domain/`,
  `src/optimizer/`, `src/ui/` (or `src/components/` + `src/pages/`).
- Prefer small, pure, composable functions in the domain layer over one
  large `calculateEverything()` function — it needs to be testable piece
  by piece.

## Guardrails

- Real users hold Dexie v1 data in the wild. Never edit an existing
  `this.version(n).stores(...)`; schema changes add `version(n+1)` with an
  `.upgrade()` and a test that migrates a v-n row.
- Never fabricate a specific character's exact multipliers/stats and
  present them as fact. If a real source isn't available, use a
  clearly-labeled placeholder and leave a TODO citing what needs
  verification.
- Don't add a backend, analytics, or account system without asking first
  — this is meant to stay a local-first, offline-capable app.
- Don't bundle copyrighted character art in the repo; reference official
  image URLs at runtime or use placeholders.
- When in doubt about a mechanic, check `docs/WUWA_GAME_REFERENCE.md`
  before guessing.

## Code Map

- `src` — application source
- `docs` — project documentation
- UI styling ("Pixel Arcade", spec in `docs/design/PIXEL_ARCADE_HANDOFF.md`):
  `src/index.css` `@theme static` tokens (light default + `[data-theme="ink"]`
  dark overrides) consumed via `src/ui/components/classes.ts` (class strings)
  and `src/ui/components/ui.tsx` (`Window`, `SegmentMeter`, `CostPips`,
  `PageHeader`, `Alert`). Never raw hex in components — add a token instead.
  The accent fill is `seal`; the accent as *text* / focus ring is
  `accent-text` (never `text-seal`). `text-dim` is decorative only — use
  `text-fog` for readable secondary text. Pixel frames/buttons are the
  `px-frame` / `px-card` / `px-button(-primary|-cyan|-danger)` / `px-tag`
  utilities in `src/index.css` (stepped corners via offset box-shadows, no
  border-radius — don't put a `shadow-*` utility on them). Pixel icons:
  bitmaps in `src/ui/components/pixelIcons.ts`, rendered by `PixelIcon.tsx`
  (colours from `--color-icon-*`). Mascot: `Mascot.tsx` renders `public/aemeath-ames.gif` (own
  animation; nothing bounces it) with `public/aemeath-ames-still.png` for
  prefers-reduced-motion, falling back to a pixel placeholder if the art is
  absent; hover (mouse) or tap (touch) freezes her on the current frame via
  canvas. Phones (<md) get a fixed bottom tab bar instead of the top nav. The art is user-supplied — don't add more character art. Theme
  state lives in `src/state/theme.ts`.
- Echo scanner (screenshots or a screen recording of the in-game Echo
  Management panel -> OCR -> review -> import; plan + measurements in
  `.agents/plans/2026-10-16-echo-scanner.md`) is the `src/scanner/` layer,
  beside the optimizer (UI -> scanner -> domain -> data). Pure:
  `parse.ts` (content-located fields, closed-vocab matching with I/l/1 and
  O/0 folded, nothing silently corrected — every non-exact read is
  flagged, with the row it came from; a fuzzy "Family: Own" name such
  as "Reminiscence: …" also needs at most 0.5 edits per character of
  its own part, so a shared prefix alone never names an Echo),
  `values.ts` (tier/range
  validation), `layout.ts` + `pipeline.ts` (passes 1–4, then pass 5
  re-reads only flagged rows in single-line mode and keeps a strip only
  if `parseCost` drops — unread fields outrank flag counts), `draft.ts`,
  `review.ts` (in-scan repeats start unticked), `sync.ts` (rescan: which
  owned row each scanned Echo is, and the writes), `video.ts`
  (panel-change detector: name line x < 0.55 + stat block, threshold 2.5,
  measured on a real recording; dark Filter-sheet samples, stat block mean
  < 75, are never emitted; each segment offers a second frame `alt`), `pixels.ts` (gold "Equipped by" check:
  gold in `equipCheckRect`, a fixed lower part of the panel band never
  placed from OCR, with no line read is an error flag whose row pass 5
  re-reads, plus the filter-tag box finder), `sonata.ts` (set per row).
  Browser-only: `engine.ts` (tesseract.js
  pool) and `videoFrames.ts` (4× playback via requestVideoFrameCallback,
  gaps over 0.25 s refilled by seeking, so dropped frames cost time, never
  an Echo), both lazily imported by `state/scanStore.ts`.
  - **Sonata** is never read from the panel's icon (no reference art can be
    bundled). It comes from the in-game filter's tag (dark box found in
    pixels, read as one line); with the grid bar visible and no tag, no
    filter is set and the app's pick is NOT applied; only a region capture
    without that area uses the pick. An Echo that rolls one set needs
    neither. Rarity still comes from the batch.
  - **Frame shapes.** Fractions are of `designWidth` (the frame width up
    to 16:9, 16/9 × height beyond). The panel band keeps its 16:9 size.
    On a wide frame (`isWideFrame`: > 1% wider than 16:9; phones at
    18:9–20:9, ultrawide) it is placed by the panel's Upgrade button,
    found in pixels (`findUpgradeButtonRight`), with the same slack as on
    16:9; with no button found it sits on the right edge. Other frames
    (all 16:9 fixtures, the 0.3–0.4% wider desktop captures) never use
    the button, so their reads are unchanged word for word.
    - Measured on the user's phone recording (2026-10-31, 2400×1080 HEVC,
      38 Echoes): the game keeps ~120 px side margins (a safe area), and
      the panel ends 126 px before the edge (64 px at 16:9). The
      right-edge band started 1 px before the Echo name; shifted 40 / 80
      px further in, it read with 20 / 47 silent errors. Other phones may
      size the margin differently.
    - The video walk places its detector band once per recording (probes
      at 0/25/50/75%), and each scan frame keeps the button's own box
      (`buttonBox`) so the reader and the thumbnail place the band the
      same way.
    - The tag is searched from x 0 to the band, and the grid bar is read
      strip by strip (`gridBarRects`).
    - A black pillarbox still hides the tag: with no set picked, its
      multi-set Echoes are flagged; a picked set applies, as for a region
      capture.
    - HEVC (most phones' recorder) does not play in Chromium on Linux;
      the app says so. On the phone itself it was not tried.
  - **On a phone** (scanning on the device that recorded): the screen is
    kept on while a scan runs (`ui/wakeLock.ts`, Screen Wake Lock, asked
    for again when the page is visible again). The walk pauses while the
    page is hidden, and the progress line says so. The Apply bar is pinned
    above the bottom tab bar. With the CPU slowed 4× / 8× in Chromium, a
    32.7 s recording took 52 / 95 s with the same reads.
  - A frame whose pass 1 shows no panel stops after pass 1. A flagged
    video row re-reads its segment's `alt` frame (`openFrameGrabber`, a
    second <video>) and keeps it only if `parseCost` drops. `alt` is the
    second-to-last sample, never the last: a re-seek next to the switch
    can show the next panel, whose read then replaces the flagged one
    (an Echo lost, 2026-10-31). And a re-read that names a different
    Echo than the first read never replaces it, whatever its cost
    (`state/scanStore.ts`); a first read with no name still can be. Same-roll rows that disagree on "Equipped by" start
    unticked. "Phantom: X" is X (cosmetic, user-confirmed).
  - **Rescan** (`sync.ts`, applied by `inventory.applyScan` in one
    transaction, Undo via `undoScan` on the Inventory page). A scanned
    Echo pairs with an owned row by identical rolls (the copy on the same
    character first) or as an upgrade. An upgrade means the same
    def/set/rarity/main stat at a lower level, with its substats among the
    scanned ones. It is paired only when certain, otherwise it is added as
    new with a note; it is never guessed.
    - An upgrade is updated in place: same id, so builds resolve, with the
      origin, nickname, lock and unchanged substats' `rolls` kept.
    - The scan wins on "Equipped by" (user decision), except while a Rover
      pick is pending.
    - A character the scan shows wearing exactly 5 gets its other recorded
      Echoes sent back to the bag. More than 5 is a warning and changes
      nothing for them.
    - Owned Echoes of the scanned sets/rarities that no row matched are
      listed as "Not in this scan"; deleting one is opt-in, and locked
      Echoes are never deleted.
  OCR runtime is self-hosted under `ocr/<tesseract version>/` by the
  `ocrAssets` plugin in `vite.config.ts` (never precached, never a CDN;
  tesseract's own IndexedDB cache stays off — unprefixed store name).
  Screenshots are checked by `scanner/imageLimits.ts` before any decode:
  20 MiB, 16 MP (4K = 8.3 MP, 5K = 14.7 MP), PNG/JPEG/WebP only, with the
  size read from the header. A refused file fails its own row with a
  message, and the rest of the batch is read.
  Regression gate: `src/scanner/fixtures/panels.json` (135 panels: 84
  desktop + 51 phone frames; real OCR words, tag words, gold line +
  hand-read truth incl. `filterTag`) must
  keep ZERO silent errors, Sonata included. Real screenshots live
  only in gitignored `scan-fixtures/` (video frames in
  `scan-fixtures/video/`, `video2/`); re-measure engine changes with
  `npx tsx scripts/scan-spike.ts <frames>` then
  `npx tsx scripts/scan-eval.ts scan-fixtures/ocr js6`. The 4× video walk
  samples different frames per run: judge it over several browser runs.
- Roll quality (Echo substat tiers, 10-block roll value) is the pure module
  `src/domain/rollValue.ts` over `SUB_STAT_TIERS`; UI only renders it.
- Unused-Echo finder: the pure optimizer module `src/optimizer/unused.ts`
  (`findUnusedEchoes`), memoised by the Inventory page and filtered with
  `filterByUsage` (`src/ui/filter.ts`). It is derived, never stored.
  Under the Safe fodder filter the Inventory page offers a bulk delete of
  the visible fodder behind a confirm step. It re-runs the finder at click
  time and deletes nothing if any confirmed Echo is no longer fodder.
  - **Unused**: `equippedTo === null` and in no saved non-reference build.
  - **Safe fodder**: unused, at least one saved build has an `objective`,
    and `pruneDominated` drops it for every such build (`topN: 1`,
    `costBudget: 12`) in both the whole inventory and the
    equipped-elsewhere-excluded pool (`selectCandidates`).
  - **Locked**: `OwnedEcho.locked?: true` protects an Echo, like the
    in-game lock. It is unindexed: no Dexie bump, backup v1 unchanged.
    - A locked Echo is never fodder (verdict `unused`, reason `locked`).
      It stays in the pruning pool, so it never changes another Echo's
      verdict.
    - `removeEcho` refuses it, `removeEchoes` skips it, and the UI disables
      Delete until it's unlocked.
    - Lock doesn't filter the optimizer and never appears in share links.
  - Each build's saved `minStats` keys count as relevant stats in
    `pruneInputs`, so an Echo a build needs to meet its minimum is never
    fodder.
  - That covers the top-1 result at minimum level 0, for the saved
    objectives and minimums only. A build that can't be checked against the current
    snapshot blocks all fodder.
- **Echo edits.** The Echo form submits an `EchoFormDraft` (no
  `equippedTo`, `locked`, `origin` or `id`). `replaceEcho` replaces every
  form-owned field, so an absent optional one is cleared, and keeps those
  four from the stored row. A new Echo starts unequipped.
  - A substat's `rolls` (the form never shows it) is kept when the edit
    submits the same stat with the same value (within 1e-9: the form
    round-trips values through display text). A changed value or a new
    stat has none. Nothing in the app writes `rolls`; it only arrives
    through a backup or pasted JSON.
- **Def checks use the active snapshot.** `state/inventory.ts` and
  `EchoForm` read `useSnapshotStore`, never `loadBundledSnapshot()`. Only
  `data/`, `snapshotStore`, the dev seed and the Database page's bundled
  date use the bundle directly.
- **Delete undo.** Every Echo delete, single or bulk, shows an Undo toast
  (10 s, paused while hovered or focused). `useInventoryStore.removeEchoes`
  and `restoreEchoes` each run in one Dexie transaction. `removeEchoes`
  skips locked Echoes.
  - `restoreEchoes` takes only `removeEchoes` output. It writes those rows
    back verbatim under the same ids, with no schema parse (`load()` never
    validates rows), and never overwrites an id that exists again.
  - Undo lives in memory only. It is dropped when `load()` bumps
    `generation` (a backup restore) and when the toast goes. It survives a
    section switch, because toasts live in one app-wide store.
  - **Builds** work the same way (2026-10-30). The Builds page Delete
    shows an Undo toast. `useLibraryStore.removeBuild`/`removeBuilds`
    return the removed rows. `restoreBuilds` takes only that output, runs
    in one transaction, writes the rows back verbatim under the same ids,
    never overwrites an id that exists again (reported as `skipped`), and
    puts each row back at its old place in the list.
    - Allocation picks and the Builds page's per-build state (open
      details) key on the build id, so they apply again after Undo.
    - The library has its own `generation` (bumped by `load()`), and
      `LIBRARY_UNDO_SCOPE` toasts go when it changes. The Teams page's
      "Save as builds" Undo uses that scope too, so after a backup
      restore it can't delete builds that came back with the same ids.
- **Team allocation** (Teams page, `ui/components/TeamAllocation.tsx`;
  optimizer side `optimizer/allocate.ts` + `allocateMembers.ts`). It is
  greedy, not a joint optimum, and the UI must keep saying so.
  - **Search:** members search in a user-ordered priority with the
    existing exact search (`runOptimization`, injectable `run`). Each
    searches the inventory minus the Echoes earlier members took. The
    priority order is saved on the Team (`Team.priority`).
  - **Pool:** it ignores `equippedTo`, keeps locked Echoes and honours a
    minimum level. Cost budget always 12 (`ALLOCATION_COST_BUDGET`), used
    for every step and for the baseline's legality. No Sonata lock, top 1.
  - **Inputs:** the objective and context come from a saved build
    (`Build.objective`, `Build.context`, else the Roster entry on the same
    weapon).
    - The enemy is `Build.enemy`, else the Calculator's session-only
      setting. Each member row says which one it uses.
    - A dual-mode character's mode is `Build.resonanceMode`, else a
      required per-member picker (`characterResonanceModes`). It is passed
      as `SearchData.resonanceMode`.
  - **Minimum stats:** the source build's `minStats` go into every step's
    request and the baseline's, into `planKey` and into the saved drafts.
    A baseline that misses them gets no comparison.
  - **Baseline:** the same search over exactly the five `equippedTo`
    Echoes (best slot-1 order).
  - **Cancel:** `handle.cancel()` never settles its promise, so
    `runAllocation` races it against an `AbortSignal`.
  - **Stale preview:** Save is disabled when `planKey` changes: every Echo
    field except `locked`/`origin`, each member's objective, context,
    weapon, enemy and Resonance Mode, the minimum level,
    and `dataStamp` (snapshot version and `fetchedAt`).
  - **Save:** "Save as builds" is `saveBuilds` (one transaction) with an
    Undo (`removeBuilds`). Saving never writes `equippedTo`.
  - **Mark as equipped** (`MarkEquipped.tsx`, pure `optimizer/equip.ts`
    `planEquip`). `equippedTo` mirrors the game, which the app can't
    change, so this only *records* a re-gear done in the game. The copy
    says so.
    - Rules: each member with a result gets its 5 Echoes, and its other
      recorded Echoes go back to the bag. An Echo worn by anyone else
      moves (assignment beats unequip). Members without a result are
      untouched, and locks don't matter.
    - It is enabled only for a non-stale preview, behind a confirm step
      that lists counts per character (Cancel focused) and is recomputed
      at click time.
    - `reassignEquipped` is one Dexie transaction that returns the previous
      `equippedTo` of the changed rows. `restoreEquipped(previous,
      applied)` restores only rows still holding the value it set.
    - The Undo toast lives on the Teams page, in memory only, and is
      dropped on an inventory `generation` change.
    - After marking, the preview is stale by design (`equippedTo` is in
      `planKey`): run again to compare against the new gear.
- **Toasts.** One store (`ui/toasts.ts`: `pushToast`, `dismissToast`,
  `holdToast`, `dismissToastScope`), rendered once by `ToastHost` in
  `App.tsx`. Pages never render a `ToastStack`.
  - Timers live in the store, so a toast and its Undo survive a section
    switch.
  - An Undo tied to the loaded inventory uses `scope:
    INVENTORY_UNDO_SCOPE`; `ToastHost` drops that scope when
    `useInventoryStore.generation` changes.
  - A page test that expects a toast must render `<ToastHost />`.
- **Builds page detail.** A saved own build's card expands (`BuildDetail`)
  to its five Echoes as they are in the inventory now, plus the weapon and
  the saved enemy, Resonance Mode and minimum stats. A deleted
  Echo is marked in its slot and on the card. A reference build expands
  (`ReferenceBuildDetail`) to its saved payload on `SharedBuildCard`
  (`hideTitle`), with `viewSharedBuild` computed only while open. It never
  resolves against the inventory, so nothing is marked missing.
  An own build's detail also has "Edit minimum stats" (`MinStatsEditor`).
  Save shows an Undo toast (in memory) that restores the previous
  `minStats`, absent staying absent, and is skipped with a notice if the
  build changed since. Reference builds have no editor.
- UI dynamics: live-feedback primitives in `src/ui/components/feedback.tsx` +
  `src/ui/toasts.ts`, motion hooks in `src/ui/motion.ts` (`useAnimatedNumber`,
  `useReveal` for scroll-in Windows, `useTypewriter` for the mascot bubble), command palette in
  `src/ui/components/palette.tsx`, free-text suggest in
  `src/ui/components/SuggestInput.tsx`. All keyframes
  live in the Motion section of `src/index.css` (reduced-motion safe);
  section routing (`#section`) lives in `src/state/store.ts`.
  - **Long runs:** `RunClock` (`feedback.tsx`, with `useElapsedSeconds` in
    `motion.ts`) shows the pixel activity blocks and "Running for m:ss" in
    the Calculator and Team allocation. It is `aria-hidden`; the live
    region changes only per phase or per quarter checked. Mount it only
    while the run lasts, since unmounting stops its timer. The Calculator
    says "Preparing the search…" until `total` is known, and never shows an
    ETA (progress isn't linear).
- **Phones and touch** (audit and measurements:
  `.agents/plans/2026-10-30-agents/reports/mobile.md`).
  - Touch sizing goes through Tailwind's `pointer-coarse:` variant, so
    mouse layouts keep their density:
    - 44 px targets: `classes.ts` buttons, inputs and chips, plus the rows
      and tabs that set their own;
    - 16 px inputs on any touch screen (iOS zooms below 16 whatever the
      width);
    - a 28 px slider box with a 24 px thumb;
    - `touch-action: manipulation` on controls.

    New controls use the shared classes or add `pointer-coarse:min-h-11`.
  - `--tabbar-offset` (root variable in `index.css`) is the phone bottom
    tab bar's height including the home-indicator inset, and 0 from `md`
    up. Fixed or sticky things at the bottom sit on it: the Inventory
    Status sheet, toasts and the scanner's Apply bar.
  - Header, main and tab bar pad by `env(safe-area-inset-*)`
    (`viewport-fit=cover`).
  - A section switch scrolls to the top (App, before paint). Tapping the
    current bottom tab again scrolls up.
  - **Inventory:**
    - Phones (below `md`) show the first Echo row on the first screen.
      The mascot and bubble sit under the Echo Box (CSS order). The cost
      tiles are one 44 px row of chips (pips hidden). The two filters sit
      side by side (`Window` `actionsClassName`). At 360×740 with 700
      Echoes the first row moved from y 845 to 609, above the tab bar at
      681 (2026-10-30). `md` and up are unchanged.
    - The Echo list renders in batches of 30 (`ui/incremental.ts`
      `useIncrementalCount`: a sentinel ~2 screens ahead plus a "Show N
      more" button; a filter change starts over). 700 Echoes rendered at
      once froze a 4×-slowed phone for ~5 s per visit; `content-visibility`
      did not help. Find in page only sees rendered rows; the filters and
      the fodder bulk delete cover every Echo.
    - Below `lg`, Status is a bottom sheet (`ui/media.ts` `useMediaQuery`,
      `NARROW_QUERY`), not a window under the list. Add/Edit scroll their
      window into view and restore the scroll position on close.
  - The Screen Wake Lock (`ui/wakeLock.ts`) is held during a scan, a
    Calculator search and a Team allocation.
  - The idle page prefetch is skipped under Save-Data / 2G.
  - Overlays lock page scroll with `.scroll-locked` on `<html>`.
  - Information must not live only in a `title` (no hover on touch).
- **Share links.** A `#b=` link opens Builds and is held as
  `useAppStore.shareLink`, captured at load and on `hashchange`; `syncHash`
  won't overwrite it.
  - **Format:** v2/v3 links (`#b=<tag>.<base64url(deflate-raw JSON)>`,
    `state/share.ts`, schema `sharedBuildSchema`, `v: 2 | 3`) are
    self-contained. They carry the 5 Echoes' stats (slot 1 first), the
    character/weapon context (`Build.context`, else the current Roster
    entry) and, opt-in, the objective.
    - A v3 link also carries the run settings the build was optimized with,
      each only when the build has it: `enemy`, `resonanceMode` (only a mode
      the character has) and `minStats` (via `effectiveMinStats`, 1–8
      entries, each ≤ 100 000).
    - The encoder emits v2 when there are none, so plain links still open
      in app copies from before v3. A v2 payload must not carry them, and
      the tag must equal the payload's `v`. A `4.` tag is "unsupported build
      link version 4".
    - Links never carry Echo ids, `equippedTo`, `origin`, labels or notes.
      v1 links (`#b=<base64url JSON>`) still decode.
  - **Untrusted input:** the hash is ≤ 16 384 characters before decoding,
    and the inflated payload ≤ 64 KiB, checked while streaming. The zod
    schema is strict. Values are flagged against `data/echoStats.ts`, never
    corrected.
  - **Preview:** nothing is written until the user acts. The options are
    Save as reference, Optimize with my Echoes (a non-persisted Calculator
    draft; the roster is never written) and Dismiss. Each resolves the link
    to `#builds`.
    - The card lists the run settings when present. Optimize applies the
      enemy and Resonance Mode when the link carries them; otherwise the
      Calculator's current values stay.
    - The Minimum stats boxes (`calculator.minStatTexts`, session-local, set
      by `BuildsPage` via `minStatTextsFor`) are set from a v3 link and
      cleared when it has no `minStats`: a v3 link states the sender's
      minimums, so absent means none. A v2 link leaves them alone.
    - Save as reference keeps the settings in the stored payload.
- **Picked-file caps.** Read user-picked JSON only through
  `ui/readFile.ts` `readTextFile`, which checks the size before
  `file.text()`. Backups are capped at 16 MiB and Kamera imports at 8 MiB,
  at least 10x a real inventory (~400 B per Echo, measured).
- **Downloads and errors.** File downloads go through `src/ui/download.ts`
  (`downloadBlob`, `downloadBackup`): object URLs are revoked after a delay,
  never right after `click()`. `src/ui/components/ErrorBoundary.tsx` wraps
  the app in `main.tsx` and each section in `App.tsx`. Its fallback offers
  Export backup, Try again and Reload, and a failed lazy page chunk is
  retried.

## Conventions

- Use ESM `import`/`export` with explicit `.ts`/`.tsx` extensions in relative paths.

## Subagent delegation

Default to working inline — a lookup one `search`/`read` answers stays
inline. Spawn child agents when the work splits into genuinely independent
units:

- **Fan-out transcription/audit**: N same-shaped units (per-Sonata-set
  values, per-character/per-weapon checks, provider-vs-snapshot diffs).
  One child per batch, not per keyword; cap width to the units at hand.
- **Bounded read-only research**: snapshot/API/live-source lookups with a
  crisp question that needs no session context.

Never delegate cross-cutting design, final integration, or verification.
Children are read-only researchers: they return evidence (file:line,
values, exact URLs inspected), and the parent does all edits, runs the
gates, and owns correctness. A child result you haven't verified is a
lead, not a fact — especially numbers, which re-enter the
no-fabrication guardrail at integration time.

Reusable child briefs (paste into the spawn prompt, scoped to the task):

- **data-transcriber**: "Transcribe these snapshot records into
  `BUFF_PRESETS`/`TEAM_BUFFS` entry text: <ids>. Rules: values only from
  the quoted source strings; flag ambiguities instead of guessing; return
  entries + one-line provenance each. Do not edit files."
- **source-scout**: "Find current numeric values for <items> from live
  sources. Inspect underlying page content (search snippets don't count);
  return value + exact URL per item, or 'unresolved' with what you tried.
  Do not edit files."
- **mechanics-checker**: "Review <diff/plan> against
  `docs/WUWA_GAME_REFERENCE.md` (it wins over background knowledge).
  Return each contradiction with doc section + file:line, or 'no
  contradictions found'. Do not edit files."
