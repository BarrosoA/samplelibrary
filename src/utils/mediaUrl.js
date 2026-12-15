// resolves cloudflare pages media origin and local dev cover previews
const CONFIGURED_BASE = (import.meta.env.VITE_MEDIA_BASE_URL || '').replace(/\/+$/, '');

export function getMediaBaseUrl(catalogue) {
  if (CONFIGURED_BASE) return CONFIGURED_BASE;
  for (const pack of catalogue?.packs || []) {
    for (const track of pack.tracks || []) {
      const url = track.previewUrl || track.master?.parts?.[0];
      if (typeof url === 'string' && /^https?:\/\//.test(url)) {
        try {
          return new URL(url).origin;
        } catch {
          // ignore malformed url
        }
      }
    }
  }
  return '';
}

// in local dev, serve unpublished cloudflare covers from the local media store
export function resolveCoverUrl(url) {
  if (!url) return url;
  if (import.meta.env.DEV && /^https?:\/\/[^/]+\/c\/[0-9a-f]{24}\.[a-z0-9]+$/i.test(url)) {
    return `/api/manage/cover-image?url=${encodeURIComponent(url)}`;
  }
  return url;
}
