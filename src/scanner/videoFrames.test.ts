import { afterEach, expect, it, vi } from 'vitest';
import { scanVideo } from './videoFrames.ts';

vi.mock('./video.ts', async (original) => ({
  ...await original<typeof import('./video.ts')>(),
  createSegmenter: () => ({
    push: (t: number) => ({ closed: { pick: t }, capture: false }),
    finish: () => null,
  }),
}));

afterEach(() => vi.unstubAllGlobals());

it('pauses frame production at two outstanding encodes/reads and preserves order', async () => {
  class Video extends EventTarget {
    duration = 0.5;
    videoWidth = 1920;
    videoHeight = 1080;
    set src(_: string) { this.dispatchEvent(new Event('loadeddata')); }
    set currentTime(_: number) { this.dispatchEvent(new Event('seeked')); }
    pause = vi.fn();
    removeAttribute = vi.fn();
    load = vi.fn();
  }
  const video = new Video();
  const toBlob = vi.fn((done: (b: Blob) => void) => done(new Blob()));
  const canvas = { toBlob, getContext: () => ({ drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray() }) }) };
  vi.stubGlobal('document', { createElement: (tag: string) => tag === 'video' ? video : canvas });
  const times: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const running = scanVideo(new File([], 'clip.mp4'), {
    onFrame: (_, segment) => { times.push(segment.pick); return gate; },
  });
  await vi.waitFor(() => expect(times).toHaveLength(2));
  expect(toBlob).toHaveBeenCalledTimes(2);
  release();
  await running;
  expect(times).toEqual([0, 0.1, 0.2, 0.3, 0.4]);
  expect(video.pause).toHaveBeenCalledOnce();
});
