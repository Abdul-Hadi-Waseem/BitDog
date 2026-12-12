import type { StreamRequest } from './capture.ts';
import { DocumentKind, RequestRole } from './constants.ts';
import { Severity } from './issues.ts';
import { rungName, type Stream, type StreamPlaylist } from './streams.ts';
import type { Finding } from './timing.ts';
import { TrackKind } from './tracks.ts';

/**
 * A rung whose bits per pixel per frame are more than this many times the ladder's median, or less than its inverse,
 * is out of line. Rule of thumb: Apple's example H.264 ladder (HLS Authoring Specification 1.25, at 30 fps) runs from
 * 0.46× to 1.5× its median bpp (0.050 at 234p to 0.163 at 720p), so a factor of 2 either way is beyond what a
 * deliberate ladder does.
 */
const BPP_FACTOR = 2;
/** The median says little with fewer rungs than this: with two, either can be the odd one. */
const MIN_RUNGS = 3;
/**
 * Bitrate ratio between neighbouring rungs. The current Apple HLS Authoring Specification states no rule for it; its
 * example ladders (1.25, H.264 and HEVC) step by 1.29× to 2.52×. Rule of thumb: a step outside every one of those is flagged.
 */
const STEP = { min: 1.25, max: 2.6 } as const;
/**
 * A segment over this many times its rung's median bitrate is a spike. Apple HLS Authoring 1.30: "For VOD content, the
 * peak bit rate SHOULD be no more than 200% of the average bit rate" (live has no such rule; the median stands in for
 * the average so the spike itself does not raise it). ABR players also keep only 5% to 30% headroom (hls.js defaults
 * abrBandWidthFactor 0.95, abrBandWidthUpFactor 0.7), so a segment twice the usual size is paid for out of the buffer.
 */
const SPIKE_FACTOR = 2;
/** A median needs a few segments before a spike against it means anything. */
const MIN_SEGMENTS = 5;
/**
 * Keyframes taking more than this share of a rung's video bytes leave few bits for the frames between them. Rule of
 * thumb from common x264/x265 behaviour on moving pictures with GOPs of 1 to 2 s, where the IDR is typically 10% to 30%;
 * a still picture can legitimately go higher, so it is only a note.
 */
const KEYFRAME_SHARE = 0.4;

export const BitrateCheck = {
  BppHigh: 'Bits per pixel far above the ladder', BppLow: 'Bits per pixel far below the ladder', CloseStep: 'Rungs too close in bitrate',
  BigJump: 'Big jump between rungs', Spike: 'Bitrate spike', KeyframeCost: 'Keyframes take much of the bitrate',
} as const;
export type BitrateCheck = (typeof BitrateCheck)[keyof typeof BitrateCheck];
/** The timing findings' shape, so diagnosis and the views treat both alike. */
export type BitrateFinding = Omit<Finding, 'check'> & { check: BitrateCheck };

/** What one rung's decoded segments weigh. `bpp`: video bits per pixel per frame. `sample`: the segment nearest the median. */
export type RungBits = {
  id: string; name: string; codec: string; kbps: number; width: number; height: number; fps: number; bpp: number;
  keyframeShare?: number; segments: StreamRequest[]; sample: StreamRequest;
};

const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length ? (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2 : 0;
};
const kbpsText = (kbps: number) => `${Math.round(kbps).toLocaleString()} kbps`;
const times = (x: number) => `${Number(x.toFixed(2))}×`;
/** avc1.64001f → avc1: rungs of different codecs need different bits for the same picture. */
const family = (codec: string) => codec.split('.')[0]!.toLowerCase();
const videoOf = (r: StreamRequest) => r.tracks?.find((t) => t.kind === TrackKind.Video);
const totalKbps = (r: StreamRequest) => r.tracks!.reduce((sum, t) => sum + t.kbps, 0);

/** Each video rung with decoded segments, lowest bitrate first. Segments BitDog's fault injection changed are left out. */
export function rungBits(requests: StreamRequest[], stream: Stream): RungBits[] {
  // A segment fetched twice, by the player and by BitDog, counts once.
  const seen = new Set<string>();
  const once = (r: StreamRequest) => {
    const key = `${r.documentId}|${r.sequence ?? `#${r.no}`}`;
    return !seen.has(key) && Boolean(seen.add(key));
  };
  const byDocument = Map.groupBy(requests.filter((r) => r.role === RequestRole.Segment && r.status === 200 && !r.injected && videoOf(r)?.width && videoOf(r)!.kbps > 0 && once(r)), (r) => r.documentId);
  const playlists: StreamPlaylist[] = stream.root.kind === DocumentKind.HlsMedia ? [{ url: stream.root.url, document: stream.root }] : stream.playlists;
  return playlists.flatMap((playlist) => {
    const segments = playlist.document && !playlist.rendition ? byDocument.get(playlist.document.id) : undefined;
    return segments ? [toRung(playlist, segments)] : [];
  }).toSorted((a, b) => a.kbps - b.kbps);
}

function toRung(playlist: StreamPlaylist, segments: StreamRequest[]): RungBits {
  const videos = segments.map((r) => videoOf(r)!);
  const latest = videos.at(-1)!;
  const kbps = median(videos.map((v) => v.kbps));
  const fps = median(videos.flatMap((v) => v.fps ?? [])) || playlist.variant?.fps || 0;
  const bpp = fps ? (kbps * 1000) / (latest.width! * latest.height! * fps) : 0;
  const shares = videos.flatMap((v) => v.keyframeShare ?? []);
  const sample = segments.reduce((a, b) => (Math.abs(videoOf(b)!.kbps - kbps) < Math.abs(videoOf(a)!.kbps - kbps) ? b : a));
  return {
    id: playlist.document!.id, name: rungName(playlist), codec: latest.codec, kbps, width: latest.width!, height: latest.height!, fps, bpp,
    keyframeShare: shares.length ? median(shares) : undefined, segments, sample,
  };
}

/**
 * Where bitrate is wasted or starved in one stream: bits per pixel out of line with the ladder, rungs too close or too
 * far apart, single segments far above their rung's usual size, and keyframes eating the bitrate. Pure.
 */
export function bitrateFindings(requests: StreamRequest[], stream: Stream): BitrateFinding[] {
  const rungs = rungBits(requests, stream);
  return [...bpp(rungs), ...spacing(requests, stream), ...rungs.flatMap(spikes), ...rungs.flatMap(keyframes)];
}

const onSample = (rung: RungBits) => ({ rung: rung.name, at: rung.sample.at, requestNo: rung.sample.no });

function bpp(rungs: RungBits[]): BitrateFinding[] {
  return [...Map.groupBy(rungs.filter((r) => r.bpp), (r) => family(r.codec)).values()].filter((ladder) => ladder.length >= MIN_RUNGS).flatMap((ladder) => {
    const middle = median(ladder.map((r) => r.bpp));
    return ladder.flatMap((r): BitrateFinding[] => {
      const ratio = r.bpp / middle;
      const measured = `${r.bpp.toFixed(3)} bits per pixel (${kbpsText(r.kbps)} video at ${r.width}×${r.height}, ${Number(r.fps.toFixed(2))} fps), ${times(ratio)} the ladder's median ${middle.toFixed(3)}`;
      const expected = `${(middle / BPP_FACTOR).toFixed(3)} to ${(middle * BPP_FACTOR).toFixed(3)}, half to twice this ladder's median (a rule of thumb)`;
      if (ratio > BPP_FACTOR) return [{ check: BitrateCheck.BppHigh, severity: Severity.Warning, measured, expected, meaning: 'This rung spends far more bits on each pixel than its neighbours: likely wasted bitrate that could go to a higher resolution or be saved.', ...onSample(r) }];
      if (ratio < 1 / BPP_FACTOR) return [{ check: BitrateCheck.BppLow, severity: Severity.Warning, measured, expected, meaning: 'This rung has far fewer bits per pixel than its neighbours: likely soft or blocky; a lower resolution at this bitrate may look better.', ...onSample(r) }];
      return [];
    });
  });
}

/** Declared bitrates of neighbouring video rungs of one codec, from the master playlist. */
function spacing(requests: StreamRequest[], stream: Stream): BitrateFinding[] {
  const master = requests.find((r) => r.documentId === stream.root.id && r.status === 200);
  const variants = stream.playlists.flatMap((p) => (p.variant && !p.rendition && (p.variant.averageBandwidth ?? p.variant.bandwidth) ? [{ name: rungName(p), bps: (p.variant.averageBandwidth ?? p.variant.bandwidth)!, codec: p.variant.codecs ?? '' }] : []));
  const ladders = Map.groupBy(variants, (v) => family(v.codec.split(',').find((c) => !/^mp4a|^ac-3|^ec-3|^opus|^flac/i.test(c.trim()))?.trim() ?? ''));
  return [...ladders.values()].flatMap((ladder) => {
    const steps = [...new Map(ladder.toSorted((a, b) => a.bps - b.bps).map((v) => [v.bps, v])).values()];
    return steps.slice(1).flatMap((upper, i): BitrateFinding[] => {
      const lower = steps[i]!;
      const ratio = upper.bps / lower.bps;
      const base = { rung: `${lower.name} → ${upper.name}`, measured: `${kbpsText(lower.bps / 1000)} → ${kbpsText(upper.bps / 1000)} declared, ${times(ratio)}`, expected: `${times(STEP.min)} to ${times(STEP.max)}, the steps in Apple's example ladders (a rule of thumb; Apple sets no spacing rule)`, at: master?.at ?? 0, requestNo: master?.no };
      if (ratio < STEP.min) return [{ ...base, check: BitrateCheck.CloseStep, severity: Severity.Info, meaning: 'The two rungs are so close that switching between them changes little: one of them costs encoding, storage and cache space for almost no gain.' }];
      if (ratio > STEP.max) return [{ ...base, check: BitrateCheck.BigJump, severity: Severity.Warning, meaning: 'Viewers whose line sits between the two rungs are held on the lower one, and each switch is a visible jump in quality.' }];
      return [];
    });
  });
}

/** Single segments far above their rung's median bitrate, each with its request. */
function spikes(rung: RungBits): BitrateFinding[] {
  if (rung.segments.length < MIN_SEGMENTS) return [];
  const usual = median(rung.segments.map(totalKbps));
  return rung.segments.filter((r) => totalKbps(r) > usual * SPIKE_FACTOR).map((r) => ({
    check: BitrateCheck.Spike, severity: Severity.Warning, rung: rung.name, at: r.at, requestNo: r.no,
    measured: `${kbpsText(totalKbps(r))}${r.sequence === undefined ? '' : ` in seq ${r.sequence}`}, ${times(totalKbps(r) / usual)} the rung's median ${kbpsText(usual)}`,
    expected: `under ${kbpsText(usual * SPIKE_FACTOR)}`, meaning: 'A segment this much larger than usual needs that much more throughput than the player planned for; on a weak line it stalls playback or forces a drop to a lower rung.',
  }));
}

function keyframes(rung: RungBits): BitrateFinding[] {
  if (rung.keyframeShare === undefined || rung.keyframeShare <= KEYFRAME_SHARE) return [];
  return [{
    check: BitrateCheck.KeyframeCost, severity: Severity.Info, ...onSample(rung),
    measured: `${Math.round(rung.keyframeShare * 100)}% of the video bytes are keyframes (median over ${rung.segments.length} segments)`, expected: `under ${KEYFRAME_SHARE * 100}%`,
    meaning: 'Keyframes eat most of the bitrate, leaving little for the frames between them: often a GOP shorter than needed, or a nearly still picture.',
  }];
}
