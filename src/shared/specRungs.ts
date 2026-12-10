import type { StreamRequest } from './capture.ts';
import { DocumentKind, RequestRole } from './constants.ts';
import { parseMaster, type MasterPlaylist } from './hls.ts';
import type { SpecRung } from './spec.ts';
import { rungName, type Stream } from './streams.ts';
import { TrackKind } from './tracks.ts';

/** What `specChecks` needs for one stream: its master and each rung with the bitrates of its captured segments. */
export function specInputs(stream: Stream, requests: StreamRequest[]): { master: MasterPlaylist | undefined; rungs: SpecRung[] } {
  const master = stream.root.kind === DocumentKind.HlsMaster ? parseMaster(stream.root.text, stream.root.url) : undefined;
  const segments = Map.groupBy(requests.filter((r) => r.role === RequestRole.Segment && r.status !== undefined && r.status < 400 && r.bytes && r.duration), (r) => r.documentId);
  const playlists = stream.root.kind === DocumentKind.HlsMedia ? [{ url: stream.root.url, document: stream.root }] : stream.playlists;
  const bitrates = (documentId: string | undefined) => (documentId ? (segments.get(documentId) ?? []) : []).map((r) => (r.bytes! * 8) / r.duration!);
  const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
  const rungs = playlists.map((playlist): SpecRung => {
    const own = (playlist.document && segments.get(playlist.document.id)) ?? [];
    const videos = own.flatMap((r) => r.tracks?.filter((t) => t.kind === TrackKind.Video) ?? []);
    // BANDWIDTH counts the variant's separate audio too, so its average is added to each video segment.
    const audio = playlist.variant?.audioGroup ? playlists.find((p) => p.rendition?.type === 'AUDIO' && p.rendition.groupId === playlist.variant!.audioGroup && bitrates(p.document?.id).length) : undefined;
    const audioRate = mean(bitrates(audio?.document?.id));
    return {
      name: rungName(playlist), variant: playlist.variant, facts: playlist.document?.facts, video: Boolean(playlist.document?.tracks?.includes(TrackKind.Video)),
      segmentBitrates: bitrates(playlist.document?.id).map((rate) => rate + audioRate),
      segmentsStartWithKeyframe: videos.length ? videos.every((t) => t.startsWithKeyframe) : undefined,
    };
  });
  return { master, rungs };
}
