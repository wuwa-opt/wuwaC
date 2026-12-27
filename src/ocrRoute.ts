// Workbox serializes this callback into sw.js. Only use worker globals here.
export function matchesOcrAsset({ url }: { url: URL }): boolean {
  const { registration } = globalThis as typeof globalThis & { registration: { scope: string } };
  return url.href.startsWith(new URL('ocr/', registration.scope).href);
}
