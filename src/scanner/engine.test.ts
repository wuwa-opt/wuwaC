import { afterEach, expect, it, vi } from 'vitest';
import { createWorker } from 'tesseract.js';
import { createScanEngine } from './engine.ts';
import { readPanel } from './pipeline.ts';

vi.mock('tesseract.js', () => ({ createWorker: vi.fn() }));
vi.mock('./pipeline.ts', () => ({ readPanel: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function setup() {
  vi.stubGlobal('window', { location: { href: 'https://example.org/' } });
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
  const terminate = vi.fn(async () => undefined);
  vi.mocked(createWorker).mockResolvedValue({ terminate } as unknown as Awaited<ReturnType<typeof createWorker>>);
  return terminate;
}

it('acquires before decode and releases both slots and bitmaps after errors', async () => {
  setup();
  const close = vi.fn();
  const decode = vi.fn().mockRejectedValueOnce(new Error('bad bitmap')).mockResolvedValue({ width: 1, height: 1, close });
  vi.stubGlobal('createImageBitmap', decode);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(readPanel).mockImplementation(async () => { await gate; throw new Error('bad OCR'); });
  const engine = await createScanEngine(1);
  const jobs = Promise.allSettled(Array.from({ length: 5 }, () => engine.read(new Blob(), vi.fn())));
  await vi.waitFor(() => expect(readPanel).toHaveBeenCalledOnce());
  expect(decode).toHaveBeenCalledTimes(2);
  release();
  expect((await jobs).every((j) => j.status === 'rejected')).toBe(true);
  expect(close).toHaveBeenCalledTimes(4);
  await engine.terminate();
});

it('terminates workers left by a partial initialization failure', async () => {
  const terminate = setup();
  vi.mocked(createWorker).mockRejectedValueOnce(new Error('model unavailable'));
  await expect(createScanEngine(2)).rejects.toThrow('model unavailable');
  expect(terminate).toHaveBeenCalledOnce();
});
