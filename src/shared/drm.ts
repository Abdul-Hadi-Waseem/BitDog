import { DocumentKind } from './constants.ts';
import { isDrmKey, parseMaster, type EncryptionKey } from './hls.ts';
import type { Session } from './session.ts';
import type { Stream } from './streams.ts';

export const Protection = { Drm: 'drm', Encrypted: 'encrypted', None: 'none', Unknown: 'unknown' } as const;
export type Protection = (typeof Protection)[keyof typeof Protection];

export type DrmAnswer = { protection: Protection; systems: string[]; evidence: string };

/** How each DRM system is written in playlists, DASH manifests and browser calls. */
const SYSTEMS: readonly [RegExp, string][] = [
  [/edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|com\.widevine/i, 'Widevine'],
  [/9a04f079-9840-4286-ab92-e65be0885f95|com\.(microsoft|youtube)\.playready/i, 'PlayReady'],
  [/94ce86fb-07ff-4f43-adb8-93d2fa968ca2|com\.apple\.(streamingkeydelivery|fps)/i, 'FairPlay'],
  [/org\.w3\.clearkey|e2719d58-a985-b3c9-781a-b030af78d30e/i, 'ClearKey'],
];

/** What the browser really uses comes first; what the manifest declares is second best. */
export function drmAnswer(session: Session, stream: Stream): DrmAnswer {
  const used = named(session.drmSystems);
  const keys = streamKeys(stream);
  const declared = stream.root.kind === DocumentKind.Dash ? SYSTEMS.filter(([id]) => id.test(stream.root.text)).map(([, name]) => name) : named(keys.filter(isDrmKey).map((k) => k.keyFormat));
  if (session.drmKeysAttached) {
    const offered = declared.length ? ` The manifest offers ${declared.join(', ')}.` : '';
    return { protection: Protection.Drm, systems: used.length ? used : declared, evidence: `The video on the page has DRM keys attached.${offered}` };
  }
  if (declared.length) return { protection: Protection.Drm, systems: declared, evidence: 'The manifest declares it. No video on the page has used the keys yet.' };
  if (stream.root.kind === DocumentKind.Dash) {
    const marked = stream.root.text.includes('<ContentProtection');
    return marked ? { protection: Protection.Drm, systems: [], evidence: 'The manifest marks the content as protected but names no system BitDog knows.' }
      : { protection: Protection.None, systems: [], evidence: 'The DASH manifest marks nothing as protected.' };
  }
  if (keys.length) return { protection: Protection.Encrypted, systems: [], evidence: `The segments are encrypted with ${[...new Set(keys.map((k) => k.method))].join(', ')} and an ordinary key file, which is not DRM.` };
  const read = stream.root.kind === DocumentKind.HlsMedia || stream.playlists.some((p) => p.document);
  return read ? { protection: Protection.None, systems: [], evidence: 'No playlist declares a key, and no video on the page uses DRM.' }
    : { protection: Protection.Unknown, systems: [], evidence: 'No playlist could be read.' };
}

function named(ids: string[]): string[] {
  return [...new Set(ids.map((id) => SYSTEMS.find(([pattern]) => pattern.test(id))?.[1] ?? id))];
}

function streamKeys(stream: Stream): Pick<EncryptionKey, 'method' | 'keyFormat'>[] {
  return [stream.root, ...stream.playlists.flatMap((p) => p.document ?? [])]
    .flatMap((d) => (d.kind === DocumentKind.HlsMaster ? parseMaster(d.text, d.url).keys : (d.facts?.keys ?? [])));
}
