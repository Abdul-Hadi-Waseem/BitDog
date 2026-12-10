import { DocumentKind } from './constants.ts';
import { parseMaster } from './hls.ts';
import type { CapturedDocument } from './session.ts';
import type { Stream } from './streams.ts';
import { TrackKind } from './tracks.ts';

/** Joint: audio travels inside the video segments. Separate: it has its own playlist and segments. */
export const AudioLayout = { Joint: 'joint', Separate: 'separate', Both: 'both', None: 'none', Unknown: 'unknown' } as const;
export type AudioLayout = (typeof AudioLayout)[keyof typeof AudioLayout];

export type AudioAnswer = { layout: AudioLayout; evidence: string };

const AUDIO_CODEC = /\b(mp4a|ac-3|ec-3|ac-4|opus|flac|fLaC|Opus|alac|dts)/;

export function hasTrack(document: CapturedDocument | undefined, kind: TrackKind): boolean {
  return document?.tracks?.includes(kind) ?? false;
}

/** What the segments really contain decides; the manifest only answers when no segment could be read. */
export function audioLayout(stream: Stream): AudioAnswer {
  const { root, playlists } = stream;
  if (root.kind === DocumentKind.Dash) return { layout: AudioLayout.Unknown, evidence: 'BitDog does not decode DASH yet.' };
  const separate = playlists.some((p) => p.rendition?.type === 'AUDIO');
  const video = (playlists.length ? playlists.filter((p) => p.variant).map((p) => p.document) : [root]).filter((d) => hasTrack(d, TrackKind.Video));
  const joint = video.filter((d) => hasTrack(d, TrackKind.Audio)).length;
  if (video.length) {
    const read = `BitDog read the tracks of ${video.length} video ${video.length === 1 ? 'playlist' : 'playlists'}`;
    if (joint && separate) return { layout: AudioLayout.Both, evidence: `${read}: ${joint} also carry audio, and the manifest lists separate audio playlists.` };
    if (joint === video.length) return { layout: AudioLayout.Joint, evidence: `${read}: the same segments hold video and audio.` };
    if (joint) return { layout: AudioLayout.Joint, evidence: `${read}: only ${joint} hold audio, so the others play silent.` };
    if (separate) return { layout: AudioLayout.Separate, evidence: `${read}: video only. Audio has its own playlist and segments.` };
    return { layout: AudioLayout.None, evidence: `${read}: video only, and no audio playlist is listed.` };
  }
  if (separate) return { layout: AudioLayout.Separate, evidence: 'The manifest lists a separate audio playlist. No video segment could be read to check.' };
  const codecs = root.kind === DocumentKind.HlsMaster ? parseMaster(root.text, root.url).variants.map((v) => v.codecs ?? '') : [];
  if (codecs.some((c) => AUDIO_CODEC.test(c))) return { layout: AudioLayout.Joint, evidence: 'The manifest declares an audio codec and no separate audio playlist. No segment could be read to check.' };
  return { layout: AudioLayout.Unknown, evidence: 'The manifest does not say, and no segment could be read.' };
}
