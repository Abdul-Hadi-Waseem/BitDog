import type { MasterPlaylist, MediaFacts, Variant } from './hls.ts';

export const SpecLevel = { Must: 'MUST', Should: 'SHOULD' } as const;
export type SpecLevel = (typeof SpecLevel)[keyof typeof SpecLevel];
export const SpecStatus = { Pass: 'pass', Fail: 'fail', Unknown: 'not measured yet' } as const;
export type SpecStatus = (typeof SpecStatus)[keyof typeof SpecStatus];

/** `source` is the item number in Apple's HLS Authoring Specification for Apple Devices. */
export type SpecCheck = { level: SpecLevel; rule: string; source: string; status: SpecStatus; detail: string };

/** One rung or track: what its playlist lists, and what its captured segments weighed. */
export type SpecRung = { name: string; variant?: Variant; facts?: MediaFacts; video: boolean; segmentBitrates: number[]; segmentsStartWithKeyframe?: boolean };

/** Fewer segments than this say little about a rung's bitrate. */
const MIN_MEASURED = 3;
const TARGET_S = 6;
const OVER_TARGET_S = 0.5;
const LIVE_MIN_SEGMENTS = 6;
/** Apple 1.26 to 1.29: VOD within 10%; live peak under 125% and average under 110%. */
const LIMITS = { vod: { peak: 1.1, average: 1.1 }, live: { peak: 1.25, average: 1.1 } } as const;

/** Codecs that carry video, as CODECS names them. */
const VIDEO_CODEC = /\b(avc[13]|hvc1|hev1|dv[ah][1ve]|av01|vp0?9)\b/i;

const kbps = (bps: number) => `${Math.round(bps / 1000).toLocaleString()} kbps`;

/** Apple's authoring rules that a capture can check, each with the rungs that break it. */
export function specChecks(master: MasterPlaylist | undefined, rungs: SpecRung[]): SpecCheck[] {
  const checks: SpecCheck[] = [];
  const add = (level: SpecLevel, source: string, rule: string, failing: string[] | null, passDetail = '') =>
    checks.push({ level, source, rule, status: failing === null ? SpecStatus.Unknown : failing.length ? SpecStatus.Fail : SpecStatus.Pass, detail: failing?.length ? failing.join('; ') : passDetail });
  const variants = rungs.filter((r) => r.variant);
  const videoVariants = variants.filter((r) => r.video || r.variant?.height || VIDEO_CODEC.test(r.variant?.codecs ?? ''));
  const media = rungs.filter((r) => r.facts);
  const live = media.some((r) => r.facts!.playback === 'Live');
  const names = (list: SpecRung[]) => list.map((r) => r.name);
  const ifMaster = (failing: () => string[]) => (master && !master.error ? failing() : null);

  add(SpecLevel.Must, '9.1', 'Every EXT-X-STREAM-INF has CODECS', ifMaster(() => names(variants.filter((r) => !r.variant!.codecs))));
  add(SpecLevel.Must, '9.2', 'Video variants have RESOLUTION', ifMaster(() => names(videoVariants.filter((r) => !r.variant!.height))));
  add(SpecLevel.Must, '9.15', 'Video variants have FRAME-RATE', ifMaster(() => names(videoVariants.filter((r) => !r.variant!.fps))));
  add(SpecLevel.Must, '9.14', 'Every variant has AVERAGE-BANDWIDTH', ifMaster(() => names(variants.filter((r) => !r.variant!.averageBandwidth))));
  add(SpecLevel.Must, '6.1', 'I-frame playlists are provided for scrubbing', ifMaster(() => (master!.iFramePlaylists ? [] : ['no EXT-X-I-FRAME-STREAM-INF'])), `${master?.iFramePlaylists} listed`);
  const keyframesKnown = media.filter((r) => r.segmentsStartWithKeyframe !== undefined);
  add(SpecLevel.Should, '9.11', 'EXT-X-INDEPENDENT-SEGMENTS when segments start with an IDR',
    keyframesKnown.length ? ifMaster(() => (master!.independentSegments || media.every((r) => r.facts!.independentSegments) || !keyframesKnown.every((r) => r.segmentsStartWithKeyframe) ? [] : ['segments start with an IDR but the tag is missing'])) : null);
  add(SpecLevel.Must, '7.4', 'Video segments start with an IDR frame', keyframesKnown.length ? names(keyframesKnown.filter((r) => !r.segmentsStartWithKeyframe)) : null);
  add(SpecLevel.Should, '7.5', `Target duration is ${TARGET_S} s`, media.length ? media.filter((r) => r.facts!.targetDuration !== TARGET_S).map((r) => `${r.name}: ${r.facts!.targetDuration ?? 'none'} s`) : null);
  add(SpecLevel.Must, '7.7', `No segment exceeds the target duration by more than ${OVER_TARGET_S} s`,
    media.length ? media.filter((r) => (r.facts!.longestSegment ?? 0) > (r.facts!.targetDuration ?? Infinity) + OVER_TARGET_S).map((r) => `${r.name}: ${r.facts!.longestSegment} s against ${r.facts!.targetDuration} s`) : null);
  if (live) {
    const linear = media.filter((r) => r.facts!.playback === 'Live');
    add(SpecLevel.Must, '8.11', `A live playlist lists at least ${LIVE_MIN_SEGMENTS} segments`, linear.filter((r) => r.facts!.segments < LIVE_MIN_SEGMENTS).map((r) => `${r.name}: ${r.facts!.segments}`));
    add(SpecLevel.Must, '8.4', 'Every live playlist has EXT-X-PROGRAM-DATE-TIME', names(linear.filter((r) => !r.facts!.programDateTime)));
  }
  const limits = live ? LIMITS.live : LIMITS.vod;
  const measured = variants.filter((r) => r.segmentBitrates.length >= MIN_MEASURED);
  // Below the declared rate only counts once every segment was measured: the peak may lie in a part not yet played.
  const whole = (r: SpecRung) => r.segmentBitrates.length >= (r.facts?.segments ?? Infinity);
  const measuredOr = (failing: () => string[]) => (measured.length ? failing() : null);
  add(SpecLevel.Must, live ? '1.29' : '1.27', `Measured peak bitrate ${live ? 'under 125% of' : 'within 10% of'} BANDWIDTH`, measuredOr(() => measured.flatMap((r) => {
    const peak = Math.max(...r.segmentBitrates);
    const declared = r.variant!.bandwidth ?? 0;
    return peak > declared * limits.peak || (!live && whole(r) && peak < declared / limits.peak) ? [`${r.name}: ${kbps(peak)} against ${kbps(declared)}`] : [];
  })));
  add(SpecLevel.Must, live ? '1.28' : '1.26', `Measured average bitrate ${live ? 'under 110% of' : 'within 10% of'} AVERAGE-BANDWIDTH`, measuredOr(() => measured.filter((r) => r.variant!.averageBandwidth).flatMap((r) => {
    const average = r.segmentBitrates.reduce((a, b) => a + b, 0) / r.segmentBitrates.length;
    const declared = r.variant!.averageBandwidth!;
    return average > declared * limits.average || (!live && whole(r) && average < declared / limits.average) ? [`${r.name}: ${kbps(average)} against ${kbps(declared)}`] : [];
  })));
  return checks;
}
