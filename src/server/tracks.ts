import { ADTS, BufferSource, EncodedPacketSink, Input, MP4, MPEG_TS, type InputTrack } from 'mediabunny';
import type { SegmentTrack } from '../shared/capture.ts';
import { TrackKind } from '../shared/tracks.ts';

const open = (bytes: Uint8Array) => new Input({ formats: [MP4, MPEG_TS, ADTS], source: new BufferSource(bytes) });
const round = (value: number, digits = 3) => Number(value.toFixed(digits));

/** The kinds of track in an init segment or the start of a segment. Null when the bytes can't be read, for example when encrypted. */
export async function readTracks(bytes: Uint8Array): Promise<TrackKind[] | null> {
  using input = open(bytes);
  try {
    const types = new Set((await input.getTracks()).map((track) => track.type));
    const kinds = Object.values(TrackKind).filter((kind) => types.has(kind));
    return kinds.length ? kinds : null;
  } catch {
    return null;
  }
}

/** Everything the packets of one whole segment say. For fMP4 the bytes start with the init segment. Throws when unreadable. */
export async function readSegment(bytes: Uint8Array): Promise<SegmentTrack[]> {
  using input = open(bytes);
  const tracks = await Promise.all((await input.getTracks()).map(readTrack));
  return tracks.filter((track) => track !== null);
}

async function readTrack(track: InputTrack): Promise<SegmentTrack | null> {
  const packets: { at: number; end: number; size: number; key: boolean }[] = [];
  for await (const p of new EncodedPacketSink(track).packets(undefined, undefined, { metadataOnly: true })) {
    packets.push({ at: p.timestamp, end: p.timestamp + p.duration, size: p.byteLength, key: p.type === 'key' });
  }
  if (!packets.length) return null;
  const first = Math.min(...packets.map((p) => p.at));
  const last = Math.max(...packets.map((p) => p.at));
  // The last packet's own length is often wrong in fMP4, so the average step stands in for it.
  const duration = packets.length > 1 ? ((last - first) * packets.length) / (packets.length - 1) : packets[0]!.end - first;
  const common = {
    codec: (await track.getCodecParameterString()) ?? (await track.getCodec()) ?? 'unknown', packets: packets.length, first: round(first), last: round(last),
    duration: round(duration), kbps: duration > 0 ? Math.round((packets.reduce((sum, p) => sum + p.size, 0) * 8) / duration / 1000) : 0,
  };
  if (track.isVideoTrack()) {
    const total = packets.reduce((sum, p) => sum + p.size, 0);
    return {
      ...common, kind: TrackKind.Video, width: await track.getDisplayWidth(), height: await track.getDisplayHeight(),
      fps: duration > 0 ? round(packets.length / duration, 2) : undefined, startsWithKeyframe: packets[0]!.key,
      keyframes: packets.filter((p) => p.key).map((p) => round(p.at - first)),
      keyframeShare: total > 0 ? round(packets.filter((p) => p.key).reduce((sum, p) => sum + p.size, 0) / total) : undefined,
    };
  }
  if (track.isAudioTrack()) {
    const lastFrame = packets.reduce((a, b) => (b.at > a.at ? b : a));
    return { ...common, kind: TrackKind.Audio, sampleRate: await track.getSampleRate(), channels: await track.getNumberOfChannels(), lastFrameDuration: round(lastFrame.end - lastFrame.at, 6) };
  }
  return null;
}
