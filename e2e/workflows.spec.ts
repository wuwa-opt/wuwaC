import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

// Exercise the public restore flow instead of writing to the database directly.
function legacyBackup() {
  const defs = ['hooscamp', 'chirpuff', 'traffic-illuminator', 'dwarf-cassowary', 'fusion-warrior',
    'whiff-whaff', 'aero-predator', 'sabyr-boar', 'baby-roseshroom'];
  const ownedEchoes = Array.from({ length: 18 }, (_, i) => ({
    id: 'echo' + i, label: 'Echo ' + i, echoDefId: defs[i % defs.length], sonataId: 'sierra-gale',
    level: 25, rarity: 5, cost: 1, mainStat: { stat: 'atkPct', value: 0.18 },
    secondMainStat: { stat: 'hp', value: 2280 }, substats: [{ stat: 'atk', value: [30, 40, 50, 60][i % 4] }],
    origin: 'manual', equippedTo: i < 5 ? 'jiyan' : null,
  }));
  const weapons = { jiyan: 'verdant-summit', verina: 'augment', yangyang: 'lumingloss' };
  const exportedAt = '2026-10-01T00:00:00.000Z';
  const builds = Object.entries(weapons).map(([characterId, weaponId], i) => ({
    id: 'b-' + characterId, name: characterId + ' ATK', characterId, weaponId,
    echoIds: ownedEchoes.slice(i * 5, i * 5 + 5).map((e) => e.id),
    objectiveId: 'Max ATK', objective: { kind: 'max-stat', stat: 'atk' }, updatedAt: exportedAt,
    context: { characterId, weaponId, level: 90, ascension: 6, resonanceChain: 0,
      forteLevels: {}, weaponLevel: 90, weaponRank: 1 },
  }));
  const teams = [{ id: 'demo', name: 'Training', characterIds: Object.keys(weapons) }];
  return { format: 'wuwa-optimizer-backup', version: 1, exportedAt, tables: { ownedEchoes, builds, teams, roster: [] } };
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function upload(page: Page, data: unknown) {
  await page.getByLabel('Backup file to restore').setInputFiles({
    name: 'test.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data)),
  });
}

async function restore(page: Page) {
  await page.goto('#database');
  await upload(page, legacyBackup());
  await button(page, 'Merge and use backup').click();
  await expect(page.getByText(/Restored 18 echoes/)).toBeVisible();
}

async function download(page: Page) {
  await page.goto('#database');
  const file = page.waitForEvent('download');
  await button(page, 'Export everything').click();
  return JSON.parse(await readFile(await (await file).path(), 'utf8')) as {
    version: number;
    tables: {
      ownedEchoes: { id: string; equippedTo: string | null }[];
      builds: { name: string; characterId: string; echoIds: string[]; notes?: string }[];
      rotations: { name: string }[];
      teams: { priority?: string[] }[];
    };
  };
}

async function rotation(page: Page) {
  await page.goto('#calculator');
  await page.selectOption('#calc-character', 'jiyan');
  await page.selectOption('#calc-weapon', 'verdant-summit');
  for (let i = 0; i < 5; i++) await page.selectOption('#calc-echo-' + (i + 1), 'echo' + i);
  await page.getByRole('button', { name: /^Stage 1 DMG/ }).first().click();
}

test.afterEach(async ({ page }) => {
  expect((await page.pageErrors()).map((err) => err.message)).toEqual([]);
});

test('legacy restore, rejected duplicate, saved rotation and offline backup round trip', async ({ page, context }) => {
  await restore(page);
  const invalid = legacyBackup();
  invalid.tables.ownedEchoes.push(invalid.tables.ownedEchoes[0]);
  await upload(page, invalid);
  await expect(page.getByText(/Duplicate primary key/)).toBeVisible();
  await expect(button(page, 'Merge and use backup')).toHaveCount(0);
  await rotation(page);
  await page.getByText(/My rotations/).click();
  await page.getByLabel('Rotation name').fill('Test rotation');
  await button(page, 'Save rotation').click();
  await expect(page.getByText('Saved Test rotation.')).toBeVisible();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await page.reload();
  await page.selectOption('#calc-character', 'jiyan');
  await page.getByText(/My rotations/).click();
  await page.getByLabel('Saved rotation').selectOption({ index: 1 });
  await button(page, 'Load rotation').click();
  await expect(page.getByText('Loaded Test rotation.')).toBeVisible();
  const backup = await download(page);
  expect(backup.version).toBe(2);
  expect(backup.tables.ownedEchoes).toHaveLength(18);
  expect(backup.tables.rotations).toMatchObject([{ name: 'Test rotation' }]);
  await upload(page, backup);
  await button(page, 'Merge and keep current').click();
  await expect(page.getByText(/Restored 0 echoes/)).toBeVisible();
  expect((await download(page)).tables).toEqual(backup.tables);
});

test('phone planner and optimizer use production workers, honor a pin and save the result', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await restore(page);
  await rotation(page);
  await button(page, 'Echo upgrades and farming').click();
  const planner = page.waitForEvent('worker', (w) => w.url().includes('upgrade.worker'));
  await button(page, 'Analyze upgrades').click();
  await planner;
  await expect(page.getByText('Upgrade potential', { exact: true })).toBeVisible();
  await expect(page.getByText('Farming targets', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.getByLabel(/Unfinished 5/).selectOption('echo6');
  await expect(page.getByText('Upgrade potential')).toHaveCount(0);
  await button(page, 'Echo pins and exclusions').click();
  await page.getByLabel('Keep current main Echo').check();
  const search = page.waitForEvent('worker', (w) => w.url().includes('optimizer.worker'));
  await button(page, 'Find best builds').click();
  await search;
  await page.getByText('Compare this result').first().click();
  await expect(page.getByRole('table', { name: 'Build comparison' })).toBeVisible();
  await button(page, 'Save').first().click();
  await page.getByLabel('Build name').fill('Pinned build');
  await button(page, 'Confirm save').click();
  await expect(page.getByLabel('Build name')).toHaveCount(0);
  const saved = (await download(page)).tables.builds.find((b) => b.name === 'Pinned build');
  expect(saved?.echoIds[0]).toBe('echo0');
  expect(new Set(saved?.echoIds).size).toBe(5);
});

test('saving a different team order leaves priority and equipment untouched', async ({ page }) => {
  await restore(page);
  await page.goto('#teams');
  await button(page, 'Allocate Echoes across this team').click();
  await button(page, 'Compare all 6 orders').click();
  await expect(page.getByRole('radio')).toHaveCount(6);
  await page.getByRole('radio', { name: 'Yangyang → Verina → Jiyan' }).check();
  await button(page, 'Save as 3 builds').click();
  await expect(button(page, 'Saved')).toBeVisible();
  const { tables } = await download(page);
  const saved = tables.builds.filter((b) => b.notes);
  expect(saved).toHaveLength(3);
  expect(saved.find((b) => b.characterId === 'yangyang')?.notes).toContain('priority 1');
  expect(new Set(saved.flatMap((b) => b.echoIds)).size).toBe(15);
  expect(tables.teams[0].priority).toBeUndefined();
  expect(tables.ownedEchoes.filter((e) => e.equippedTo).map((e) => e.id)).toEqual(['echo0', 'echo1', 'echo2', 'echo3', 'echo4']);
});

test('OCR handles a blank screenshot and reopens with cached assets offline', async ({ page, context }) => {
  await page.goto('#inventory');
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const blank = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    return canvas.toDataURL().split(',')[1];
  });
  const scan = async () => {
    await button(page, 'Scan from game').click();
    await page.getByLabel('Echo screenshots or recording').setInputFiles({
      name: 'blank.png', mimeType: 'image/png', buffer: Buffer.from(blank, 'base64'),
    });
    await expect(page.getByText('Needs a fix', { exact: true })).toBeVisible();
    await expect(page.getByText(/1 scanned · 0 ready/)).toBeVisible();
  };
  await scan();
  await context.setOffline(true);
  await page.reload();
  await scan();
});

test('a share link opens in a clean browser and saves only a reference', async ({ page, browser, baseURL }) => {
  await restore(page);
  await page.goto('#builds');
  // Capture just the app's write without touching the workstation clipboard.
  await page.evaluate(() => {
    navigator.clipboard.writeText = async (url) => { document.body.dataset.copied = url; };
  });
  const row = page.getByRole('listitem').filter({ hasText: 'jiyan ATK' });
  await row.getByRole('checkbox', { name: /Include rotation/ }).check();
  await row.getByRole('button', { name: 'Copy link' }).click();
  await expect(page.getByText(/Copied share link for/)).toBeVisible();
  const link = await page.locator('body').getAttribute('data-copied');
  expect(link?.startsWith(baseURL + '#b=')).toBe(true);

  const recipient = await browser.newPage({ baseURL });
  try {
    await recipient.goto(link!);
    await expect(recipient.getByRole('list', { name: 'Shared Echoes' }).getByRole('listitem')).toHaveCount(5);
    await expect(recipient.getByText(/rotation included/)).toBeVisible();
    await expect(recipient.getByText(/No saved builds yet/)).toBeVisible();
    await button(recipient, 'Save as reference').click();
    await expect(recipient.getByText(/as a reference build/)).toBeVisible();
    const { tables } = await download(recipient);
    expect(tables.ownedEchoes).toHaveLength(0);
    expect(tables.builds).toHaveLength(1);
    expect(tables.builds[0].echoIds).toEqual(['ref:0', 'ref:1', 'ref:2', 'ref:3', 'ref:4']);
    expect(await recipient.pageErrors()).toEqual([]);
  } finally {
    await recipient.close();
  }
});
