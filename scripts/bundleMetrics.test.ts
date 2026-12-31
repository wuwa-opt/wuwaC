import { expect, it } from 'vitest';
import { bundleMetrics, limits } from './bundleMetrics.ts';

const html = `<script type="module" src="/wuwaC/assets/index-foo.js"></script>
<link rel="modulepreload" href="/wuwaC/assets/vendor-hash.js">
<link rel="stylesheet" href="/wuwaC/assets/index-foo.css">
<link rel="modulepreload" href="/wuwaC/assets/vendor-hash.js">`;
const sizes = new Map([
  ['index-foo.js', 6], ['index-foo.css', 4], ['vendor-hash.js', 100],
  ['snapshot-hash.js', 1000000], ['worker-hash.js', 70], ['icon.svg', 10],
]);

it('counts static assets once and separates lazy chunks and game data', () => {
  expect(bundleMetrics(html, sizes)).toEqual({ shell: 110, code: 180, snapshot: 1000000, exceeded: [] });
});

it('reports shell and total code growth independently', () => {
  const larger = new Map(sizes).set('index-foo.js', limits.shell);
  expect(bundleMetrics(html, larger).exceeded).toEqual(['shell']);
  expect(bundleMetrics(html, new Map(sizes).set('worker-hash.js', limits.code)).exceeded).toEqual(['code']);
});

it('fails visibly if the shell or split snapshot can no longer be measured', () => {
  expect(() => bundleMetrics('', sizes)).toThrow(/entry/);
  expect(() => bundleMetrics(html, new Map())).toThrow(/Missing entry asset/);
  expect(() => bundleMetrics(html.replace('vendor-hash', 'snapshot-hash'), sizes)).toThrow(/separately/);
  const removed = new Map(sizes);
  removed.delete('snapshot-hash.js');
  expect(() => bundleMetrics(html, removed)).toThrow(/Missing game snapshot/);
});
