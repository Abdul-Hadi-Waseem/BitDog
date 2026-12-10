import { DocumentKind } from './constants.ts';
import { documentKey, parseMaster, type Rendition, type Variant } from './hls.ts';
import type { CapturedDocument, Session } from './session.ts';

/** One playlist a master lists. The document is missing until it is loaded, or when it could not be read. */
export type StreamPlaylist = { url: string; variant?: Variant; rendition?: Rendition; document?: CapturedDocument; failure?: string };

/** One thing the page can play: a master with its playlists, or a single playlist or DASH manifest by itself. */
export type Stream = { root: CapturedDocument; playlists: StreamPlaylist[]; playerLoads: number };

/**
 * The document already held for this URL. Many sites change a token in the query on every reload, so a media playlist
 * also matches on its path alone, unless a master uses the query to tell its own playlists apart.
 */
export function findDocument(documents: CapturedDocument[], url: string, kind: DocumentKind): CapturedDocument | undefined {
  const key = documentKey(url);
  const exact = documents.find((d) => documentKey(d.requestedUrl) === key);
  if (exact || kind !== DocumentKind.HlsMedia) return exact;
  const path = pathOf(key);
  const listed = documents.filter((d) => d.kind === DocumentKind.HlsMaster).map((d) => new Set(listedUrls(d).filter((u) => pathOf(u) === path).map(documentKey)));
  if (listed.some((keys) => keys.size > 1)) return undefined;
  const samePath = documents.filter((d) => d.kind === DocumentKind.HlsMedia && pathOf(d.requestedUrl) === path);
  // Without a master, two on-demand playlists on one path are two videos; a live one keeps reloading.
  return listed.some((keys) => keys.size) ? samePath.at(-1) : samePath.findLast((d) => d.facts?.playback !== 'On-demand');
}

/** Every stream seen, the likely main one first. */
export function groupStreams(session: Pick<Session, 'documents' | 'failures'>): Stream[] {
  const { documents } = session;
  const failures = new Map(session.failures.map((f) => [f.url, f.reason]));
  const listed = new Set<CapturedDocument>();
  const streams: Stream[] = documents.filter((d) => d.kind === DocumentKind.HlsMaster).map((root) => {
    const { variants, renditions } = parseMaster(root.text, root.url);
    const playlists = new Map<string, StreamPlaylist>();
    // Several variants can share one playlist (same video, different audio group); it is listed once.
    const add = (url: string, source: Pick<StreamPlaylist, 'variant' | 'rendition'>) => {
      if (!isHttpUrl(url) || playlists.has(url)) return;
      const document = findDocument(documents, url, DocumentKind.HlsMedia);
      if (document) listed.add(document);
      playlists.set(url, { url, ...source, document, failure: document ? undefined : failures.get(url) });
    };
    variants.forEach((variant) => add(variant.url, { variant }));
    renditions.forEach((rendition) => rendition.url && add(rendition.url, { rendition }));
    const all = [...playlists.values()];
    return { root, playlists: all, playerLoads: all.reduce((sum, p) => sum + (p.document?.playerLoads ?? 0), root.playerLoads) };
  });
  const alone = documents.filter((d) => d.kind !== DocumentKind.HlsMaster && !listed.has(d));
  streams.push(...alone.map((root) => ({ root, playlists: [], playerLoads: root.playerLoads })));
  return streams.map((stream) => ({ stream, ...extent(stream) }))
    .toSorted((a, b) => Number(b.live) - Number(a.live) || (a.live ? 0 : b.seconds - a.seconds) || b.stream.playerLoads - a.stream.playerLoads)
    .map(({ stream }) => stream);
}

/** A short name for a rung or track: `1080p50`, or the name the manifest gives. */
export function rungName({ variant, rendition }: StreamPlaylist): string {
  if (rendition) return rendition.name;
  if (variant?.height) return `${variant.height}p${variant.fps ? Math.round(variant.fps) : ''}`;
  return variant?.bandwidth ? `${Math.round(variant.bandwidth / 1000)} kbps` : 'single';
}

export function isHttpUrl(url: string): boolean {
  return URL.canParse(url) && /^https?:$/.test(new URL(url).protocol);
}

/** Ads and previews are short on-demand clips: live beats them, then length. Between live streams the player's reloads decide. */
function extent({ root, playlists }: Stream): { live: boolean; seconds: number } {
  const media = [root, ...playlists.flatMap((p) => p.document ?? [])].flatMap((d) => d.facts ?? []);
  return { live: media.some((m) => m.playback !== 'On-demand'), seconds: Math.max(0, ...media.map((m) => m.windowSeconds)) };
}

function listedUrls(master: CapturedDocument): string[] {
  const { variants, renditions } = parseMaster(master.text, master.url);
  return [...variants, ...renditions].flatMap(({ url }) => (url && isHttpUrl(url) ? [url] : []));
}

function pathOf(url: string): string {
  return url.split(/[?#]/)[0] ?? '';
}
