import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

// Roughly 10–15% headroom over the initial 146 KiB shell and 409 KiB total.
// The reviewed game data grows independently. Track it separately.
export const limits = { shell: 165 * 1024, code: 455 * 1024 };

export function bundleMetrics(html: string, assets: Map<string, number>) {
  const entry = new Set([...html.matchAll(/(?:src|href)=["'](?:[^"']*\/)?assets\/([^"']+\.(?:js|css))["']/g)]
    .map((match) => match[1]));
  if (![...entry].some((file) => file.endsWith('.js'))) throw new Error('Missing JavaScript entry in dist/index.html');
  let shell = 0;
  for (const file of entry) {
    const bytes = assets.get(file);
    if (bytes === undefined) throw new Error('Missing entry asset ' + file);
    if (/^snapshot-.*\.js$/.test(file)) throw new Error('The game snapshot must load separately from the shell');
    shell += bytes;
  }
  let snapshot = 0;
  let code = 0;
  for (const [file, bytes] of assets) {
    if (/^snapshot-.*\.js$/.test(file)) snapshot += bytes;
    else if (/\.(js|css)$/.test(file)) code += bytes;
  }
  if (!snapshot) throw new Error('Missing game snapshot chunk');
  const exceeded = (['shell', 'code'] as const).filter((key) => ({ shell, code })[key] > limits[key]);
  return { shell, code, snapshot, exceeded };
}

export function measureBuild() {
  const html = readFileSync('dist/index.html', 'utf8');
  const files = readdirSync('dist/assets').filter((file) => /\.(js|css)$/.test(file));
  return bundleMetrics(html, new Map(files.map((file) =>
    [file, gzipSync(readFileSync(join('dist/assets', file))).byteLength])));
}
