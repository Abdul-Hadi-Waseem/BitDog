import type { StreamRequest } from './capture.ts';
import { RequestRole } from './constants.ts';
import { Severity } from './issues.ts';
import type { Finding } from './timing.ts';
import { TrackKind } from './tracks.ts';

/** Seconds from the start of the segment. */
export type Span = [start: number, end: number];

/** What FFmpeg saw in one segment, from frames decoded in memory. Only these numbers are kept, never a frame or a sample. */
export type PictureScores = {
  /** Frames looked at: a sample, not every frame. */
  frames: number;
  /** FFmpeg blurdetect, mean over the frames that had any detail: higher is blurrier. Missing when every frame was flat, such as black. */
  blur?: number;
  /** FFmpeg blockdetect, mean over the same frames: higher is more blocking. */
  block?: number;
  black: Span[];
  frozen: Span[];
  /** Sound below FFmpeg silencedetect's -60 dB. Empty when there is no audio. */
  silent: Span[];
  /**
   * Google UVQ 1.5, mean over one frame a second: higher is better, roughly 1 to 5. Uncalibrated for this version, so
   * only a trend against the same rung or other rungs. Missing with no video, or with `qualitySkipped` saying why.
   */
  quality?: number;
  qualitySkipped?: string;
  /** How long FFmpeg and the model took, wall time. */
  ms: number;
};
/** Scores, or why the segment was not checked. */
export type Picture = PictureScores | { skipped: string };

export const PictureSkip = {
  NoFfmpeg: 'Not checked: FFmpeg is not installed',
  Busy: 'Not checked: BitDog was still checking earlier segments',
  Budget: 'Not checked: this session used up its picture-check budget',
  Ended: 'Not checked: the capture ended first',
  NoModel: 'Not scored: the quality model is not downloaded (Setup)',
  TooLong: 'Not scored: longer than a segment, so the quality model was not run',
  Late: 'Not checked in time: other segments came first, and this one ran past its time limit',
} as const;

export const PictureCheck = {
  Black: 'Black picture', Frozen: 'Frozen picture', Silent: 'Silence', NotSharper: 'Higher rung no sharper than the one below',
  Blockier: 'Higher rung more blocky than the one below', BlurRise: 'Blur above the rung’s own usual', BlockRise: 'Blocking above the rung’s own usual',
  QualityDrop: 'Quality score below the rung’s own usual', QualityNotBetter: 'Higher rung’s quality score no better than the one below',
} as const;
export type PictureCheck = (typeof PictureCheck)[keyof typeof PictureCheck];
export type PictureFinding = Omit<Finding, 'check'> & { check: PictureCheck };

/** Black, frozen or silent for this long across consecutive segments of one rung is a warning; this long, an error. */
const SPAN_WARN_S = 2;
const SPAN_ERROR_S = 10;
/**
 * A higher rung whose blur is at least this share of the lower rung's, at the same sequences, shows no extra detail.
 * Measured on a 1080p test pattern: native 1080p 4.67, 1080p upscaled from 720p 5.27, native 720p 5.34.
 */
const NOT_SHARPER_RATIO = 0.95;
/** A higher rung this many times blockier than the one below, at the same sequences. */
const BLOCKIER_RATIO = 1.5;
/** A segment this many times its rung's median blur or blocking stands out. */
const BASELINE_RATIO = 2;
/** A rung's median needs at least this many segments. Rungs compare from one shared sequence, since with a player BitDog samples the others once; the count is stated. */
const MIN_SEGMENTS = 5;
const MIN_SHARED = 1;
/** Rung comparisons from fewer shared sequences than this are information only: one segment can differ by content alone. */
const MIN_SHARED_WARNING = 3;
/** Spans in consecutive segments join when one reaches within this of its segment's end and the next starts within this of 0. */
const TOUCH_S = 0.5;

/**
 * A segment this many UVQ points under its rung's median, or a higher rung no better than the one below. Measured on
 * synthetic clips: clean 3.26, the same at 150 kbps 2.48, so 0.3 is well past noise and well short of a broken encode.
 */
const QUALITY_DROP = 0.3;
/**
 * A higher rung should lead the one below by at least this. Measured on a 1080p test pattern: native 1080p led native
 * 720p by 0.165, while 1080p upscaled from 720p led it by only 0.07.
 */
const QUALITY_LEAD = 0.1;

const RELATIVE = 'Blur and blocking numbers depend on what is in the picture, so BitDog only compares them with the same rung or with other rungs at the same sequences, never with a fixed limit.';
const RELATIVE_QUALITY = 'The quality score comes from Google’s UVQ 1.5 model, which has no published calibration for this version: BitDog only compares it with the same rung or with other rungs at the same sequences, never as an absolute rating.';

type Metric = 'blur' | 'block' | 'quality';
const METRIC_KEYS: readonly Metric[] = ['blur', 'block', 'quality'];
const times = (value: number) => `${fixed(value)}×`;
/**
 * `gap`: how much worse a value is than a reference, as a ratio for FFmpeg's scores (higher is worse) and as points
 * for the quality score (higher is better). A finding is due past `usual.limit` against the rung's median, or from
 * `across.limit` against the rung below.
 */
const METRICS: Record<Metric, {
  gap: (value: number, reference: number) => number; relative: string;
  usual: { check: PictureCheck; limit: number; phrase: string };
  across: { check: PictureCheck; limit: number; severity: Severity; why: string; measured: (gap: number, low: string) => string; expected: (low: string) => string };
}> = {
  blur: {
    gap: (value, reference) => value / reference, relative: RELATIVE,
    usual: { check: PictureCheck.BlurRise, limit: BASELINE_RATIO, phrase: `${BASELINE_RATIO}× the rung’s median blur` },
    across: {
      check: PictureCheck.NotSharper, limit: NOT_SHARPER_RATIO, severity: Severity.Warning, measured: (gap, low) => `blur ${times(gap)} ${low}’s`, expected: (low) => `under ${NOT_SHARPER_RATIO}× ${low}’s`,
      why: 'A higher rung that is no sharper than the one below it costs more bits for no more detail: often an upscale of a smaller picture, or a rung starved of bitrate.',
    },
  },
  block: {
    gap: (value, reference) => value / reference, relative: RELATIVE,
    usual: { check: PictureCheck.BlockRise, limit: BASELINE_RATIO, phrase: `${BASELINE_RATIO}× the rung’s median blocking` },
    across: {
      check: PictureCheck.Blockier, limit: BLOCKIER_RATIO, severity: Severity.Info, measured: (gap, low) => `blocking ${times(gap)} ${low}’s`, expected: (low) => `under ${BLOCKIER_RATIO}× ${low}’s`,
      why: 'A higher rung with more blocking than the one below it is short of bitrate for its size. blockdetect also reacts to sharp edges that fall on its 8-pixel grid, so this is weak evidence alone.',
    },
  },
  quality: {
    gap: (value, reference) => reference - value, relative: RELATIVE_QUALITY,
    usual: { check: PictureCheck.QualityDrop, limit: QUALITY_DROP, phrase: `${QUALITY_DROP} under the rung’s median quality` },
    across: {
      check: PictureCheck.QualityNotBetter, limit: -QUALITY_LEAD, severity: Severity.Warning, measured: (gap, low) => `quality ${fixed(-gap)} points over ${low}’s`,
      expected: (low) => `at least ${QUALITY_LEAD} points over ${low}’s`,
      why: 'A higher rung the quality model scores no better than the one below it gives viewers nothing for its extra bits: often an upscale, or a rung starved of bitrate.',
    },
  },
};
const SPAN_MEANING: Record<'black' | 'frozen' | 'silent', [PictureCheck, string]> = {
  black: [PictureCheck.Black, 'FFmpeg blackdetect found the picture black. A slate or a fade can do this on purpose; an encoder that lost its input does it by accident. If every rung is black at the same sequences, it comes from the source.'],
  frozen: [PictureCheck.Frozen, 'FFmpeg freezedetect found the picture unchanged. A still slate looks the same; an encoder repeating its last frame is the usual fault. Frames are sampled twice a second, so very short freezes are not seen.'],
  silent: [PictureCheck.Silent, 'FFmpeg silencedetect found the sound below -60 dB. Quiet scenes rarely go that low; a lost audio input or a muted mix does.'],
};

/** The scores of a request, when it was checked. */
export function scoresOf(request: StreamRequest): PictureScores | undefined {
  return request.picture && 'frames' in request.picture ? request.picture : undefined;
}

type Scored = { request: StreamRequest; scores: PictureScores; rung: string; sequence: number; height?: number };

/** `rungOf` names a playlist by its document id, as for the timing checks. */
export function pictureFindings({ requests, rungOf }: { requests: readonly StreamRequest[]; rungOf: (documentId: string | undefined) => string }): PictureFinding[] {
  const seen = new Set<string>();
  const scored = requests.flatMap((request): Scored[] => {
    const scores = scoresOf(request);
    const rung = rungOf(request.documentId);
    const key = `${rung}|${request.sequence}`;
    // A segment fetched twice, by the player and by BitDog, counts once.
    if (request.role !== RequestRole.Segment || !scores || request.sequence === undefined || seen.has(key)) return [];
    seen.add(key);
    return [{ request, scores, rung, sequence: request.sequence, height: request.tracks?.find((t) => t.kind === TrackKind.Video)?.height }];
  });
  const byRung = Map.groupBy(scored.toSorted((a, b) => a.sequence - b.sequence), (s) => s.rung);
  return [
    ...[...byRung.values()].flatMap((segments) => (['black', 'frozen', 'silent'] as const).flatMap((kind) => spanRuns(segments, kind))),
    ...[...byRung.values()].flatMap((segments) => METRIC_KEYS.flatMap((metric) => baseline(segments, metric) ?? [])),
    ...METRIC_KEYS.flatMap((metric) => acrossRungs(scored, metric)),
  ];
}

/** Black, frozen or silent time joined across consecutive sequences of one rung. */
function spanRuns(segments: Scored[], kind: 'black' | 'frozen' | 'silent'): PictureFinding[] {
  const runs: { first: Scored; last: Scored; seconds: number; open: boolean }[] = [];
  for (const s of segments) {
    const length = lengthOf(s.request);
    for (const [start, end] of s.scores[kind]) {
      const run = runs.at(-1);
      // Only a span that runs off the end of one segment and on from the start of the next is one span.
      const touches = run?.open && run.last.sequence === s.sequence - 1 && start <= TOUCH_S;
      if (touches) Object.assign(run, { last: s, seconds: run.seconds + end - start });
      else runs.push({ first: s, last: s, seconds: end - start, open: false });
      runs.at(-1)!.open = length !== undefined && end >= length - TOUCH_S;
    }
  }
  const [check, meaning] = SPAN_MEANING[kind];
  return runs.filter((r) => r.seconds >= SPAN_WARN_S).map(({ first, last, seconds }) => ({
    check, severity: seconds >= SPAN_ERROR_S ? Severity.Error : Severity.Warning, rung: first.rung, meaning, at: first.request.at, requestNo: first.request.no,
    measured: `${Number(seconds.toFixed(1))} s in sequence ${first.sequence}${last === first ? '' : `–${last.sequence}`}`, expected: `under ${SPAN_WARN_S} s`,
  }));
}

/** A segment well past its own rung's median. */
function baseline(segments: Scored[], metric: Metric): PictureFinding | undefined {
  const rule = METRICS[metric];
  const valued = segments.filter((s) => s.scores[metric] !== undefined);
  if (valued.length < MIN_SEGMENTS) return undefined;
  const usual = median(valued.map((s) => s.scores[metric]!));
  const past = valued.filter((s) => rule.gap(s.scores[metric]!, usual) > rule.usual.limit);
  const worst = past.toSorted((a, b) => rule.gap(b.scores[metric]!, usual) - rule.gap(a.scores[metric]!, usual))[0];
  if (!worst) return undefined;
  return {
    check: rule.usual.check, severity: Severity.Info, rung: worst.rung, at: worst.request.at, requestNo: worst.request.no,
    measured: `${past.length} of ${valued.length} segments past ${rule.usual.phrase} (${fixed(usual)}); worst ${fixed(worst.scores[metric]!)} in sequence ${worst.sequence}`,
    expected: `none past ${rule.usual.phrase}`,
    meaning: `${rule.relative} A busy scene can do this without any fault; if other rungs did not move at the same sequences, the encoder starved this rung.`,
  };
}

/** Each video rung against the next lower one, at the sequences both were checked. */
function acrossRungs(scored: Scored[], metric: Metric): PictureFinding[] {
  const rule = METRICS[metric];
  const heights = new Map(scored.flatMap((s) => (s.height ? [[s.rung, s.height] as const] : [])));
  const value = new Map(scored.map((s) => [`${s.rung}|${s.sequence}`, s]));
  // Each rung against every rung at the nearest lower height: two rungs of one height are both compared with the next.
  return [...heights].flatMap(([high, height]) => {
    const below = Math.max(...[...heights.values()].filter((h) => h < height));
    return [...heights].filter(([, h]) => h === below).map(([low]) => [high, low] as const);
  }).flatMap(([high, low]): PictureFinding[] => {
    const pairs = scored.flatMap((s) => {
      const mine = s.rung === high ? s.scores[metric] : undefined;
      const theirs = value.get(`${low}|${s.sequence}`)?.scores[metric];
      return mine !== undefined && theirs !== undefined ? [{ s, gap: rule.gap(mine, theirs) }] : [];
    });
    if (pairs.length < MIN_SHARED) return [];
    const gap = median(pairs.map((p) => p.gap));
    if (gap < rule.across.limit) return [];
    const first = pairs[0]!.s;
    return [{
      check: rule.across.check, severity: pairs.length >= MIN_SHARED_WARNING ? rule.across.severity : Severity.Info, rung: high, at: first.request.at, requestNo: first.request.no, meaning: `${rule.across.why} ${rule.relative}`,
      measured: `${rule.across.measured(gap, low)}, median over ${pairs.length} shared sequence${pairs.length === 1 ? '' : 's'}${pairs.length < MIN_SHARED_WARNING ? ` (fewer than ${MIN_SHARED_WARNING}, so information only)` : ''}`,
      expected: rule.across.expected(low),
    }];
  });
}

/** Seconds of media in a segment, as decoded, or as the playlist states it. */
const lengthOf = (r: StreamRequest) => (r.tracks?.length ? Math.max(...r.tracks.map((t) => t.duration)) : r.duration);
const fixed = (value: number) => String(Number(value.toFixed(2)));
const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
