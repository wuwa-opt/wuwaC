import { expect, it } from 'vitest';
import { matchesOcrAsset } from './ocrRoute.ts';

it('matches only local OCR assets when serialized without the Vite closure', () => {
  const scope = 'https://example.org/custom/';
  const match = new Function('globalThis', `return (${matchesOcrAsset.toString()})`)({ registration: { scope } }) as typeof matchesOcrAsset;
  for (const path of ['ocr/6/worker.min.js', 'ocr/6/eng.traineddata.gz']) {
    expect(match({ url: new URL(path, scope) })).toBe(true);
  }
  for (const path of ['gamedata/manifest.json', '/ocr/worker.js', 'https://api.encore.moe/custom/ocr/art.png']) {
    expect(match({ url: new URL(path, scope) })).toBe(false);
  }
});
