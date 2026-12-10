import type { SegmentTrack, StreamRequest } from './capture.ts';
import { RequestRole, type ThrottleChange } from './constants.ts';
import { parseMedia, type MediaPlaylist } from './hls.ts';
import { limitAt, Severity, underLimit } from './issues.ts';
import { PlayerEventKind } from './playback.ts';
import type { Session } from './session.ts';
import { TrackKind } from './tracks.ts';

/** Chromium treats an audio jump longer than this many times the last frame's own length as a break. */
const CHROMIUM_GAP_FACTOR = 2;
const DRIFT_LIMIT_S = 0.1;
const STALL_TARGETS = 2;
const FAR_BEHIND_TARGETS = 4;

export const TimingCheck = {
  CutAudioFrame: 'Cut last audio frame', Drift: 'Program date time drifts', TimestampGap: 'Gap in the media timestamps', Overlap: 'Media timestamps overlap',
  SequenceGap: 'Segments skipped between reloads', Stalled: 'Playlist stopped advancing', BehindLive: 'Far behind live', Misaligned: 'Keyframes not aligned across rungs',
} as const;
export type TimingCheck = (typeof TimingCheck)[keyof typeof TimingCheck];

export type Finding = { check: TimingCheck; severity: Severity; rung: string; measured: string; expected: string; meaning: string; at: number; requestNo?: number };
/** One playlist load: how far the newest segment was behind the clock. */
export type LivePoint = { at: number; rung: string; seconds: number };

/**
 * `rungOf` names a playlist by its document id. `startedAt` turns request times into clock times. `throttle` is the
 * session's network limits. `seeks`: when the viewer seeked, jumps to live included, in ms since the session started.
 */
export type TimingInput = { requests: StreamRequest[]; rungOf: (documentId: string | undefined) => string; startedAt: number; throttle?: ThrottleChange[]; seeks?: number[] };
/** Checks a slow network alone can trip. */
const NETWORK_BOUND: ReadonlySet<TimingCheck> = new Set([TimingCheck.SequenceGap, TimingCheck.Stalled, TimingCheck.BehindLive]);

const s = (value: number, digits = 3) => `${Number(value.toFixed(digits))} s`;

/** When the viewer seeked, a jump to live included: the input's `seeks`. */
export function seeksOf(session: Pick<Session, 'playback'>): number[] {
  return (session.playback ?? []).filter((e) => e.kind === PlayerEventKind.Seeking).map((e) => e.at);
}

/** Each request's playlist text is parsed once, however often the checks run. */
const parsed = new WeakMap<StreamRequest, MediaPlaylist>();
function playlistOf(request: StreamRequest): MediaPlaylist {
  let media = parsed.get(request);
  if (!media) parsed.set(request, (media = parseMedia(request.text!, request.url)));
  return media;
}
/** Texts kept per playlist after their request leaves the window, by the list they came from: a recorder's list lives as long as it does, so the texts do too. */
const TEXTS_KEPT = 4;
const olderTexts = new WeakMap<readonly StreamRequest[], Map<string, StreamRequest[]>>();

/**
 * Requests whose text was the same as an earlier one's carry no text of their own; the earlier one stands in, also when
 * it has left the window. One whose text is gone is left out rather than kept without a role or text.
 */
function withTexts(all: StreamRequest[]): StreamRequest[] {
  const requests = all.filter((r) => r.role === RequestRole.Playlist && r.status === 200);
  const byNo = new Map(requests.map((r) => [r.no, r]));
  const kept = olderTexts.get(all) ?? new Map<string, StreamRequest[]>();
  olderTexts.set(all, kept);
  const out = requests.flatMap((r) => {
    if (r.text !== undefined) return [r];
    const source = r.sameTextAs ? byNo.get(r.sameTextAs) ?? kept.get(r.documentId ?? '')?.find((k) => k.no === r.sameTextAs) : undefined;
    return source ? [{ ...source, at: r.at, no: r.no, injected: r.injected }] : [];
  });
  for (const r of requests) {
    if (r.text === undefined || !r.documentId) continue;
    const own = kept.get(r.documentId) ?? [];
    if (!own.includes(r)) kept.set(r.documentId, [...own, r].slice(-TEXTS_KEPT));
  }
  return out;
}

export function timingFindings(input: TimingInput): { findings: Finding[]; behindLive: LivePoint[] } {
  // Requests BitDog's own fault injection changed say nothing about the stream; playlistChecks restarts its comparison at them.
  const clean = { ...input, requests: input.requests.filter((r) => !r.injected) };
  const loads = withTexts(input.requests);
  const behindLive = liveDistance(clean, loads.filter((r) => !r.injected));
  const findings = [...segmentChecks(clean), ...playlistChecks(input, loads), ...alignment(clean), ...farBehind(behindLive, clean)];
  return { findings: findings.map((f) => (NETWORK_BOUND.has(f.check) && f.severity !== Severity.Info ? underLimit(f, limitAt(input.throttle, f.at)) : f)), behindLive };
}

/** Consecutive segments of each rung, compared with each other. */
function segmentChecks({ requests, rungOf }: TimingInput): Finding[] {
  const findings: Finding[] = [];
  const byRung = Map.groupBy(requests.filter((r) => r.role === RequestRole.Segment && r.tracks?.length && r.sequence !== undefined), (r) => r.documentId);
  for (const [documentId, list] of byRung) {
    const rung = rungOf(documentId);
    const ordered = [...new Map(list.map((r) => [r.sequence!, r])).values()].toSorted((a, b) => a.sequence! - b.sequence!);
    let base: { pdt: number; media: number } | undefined;
    for (const [i, now] of ordered.entries()) {
      const track = main(now.tracks!);
      if (now.discontinuity) base = undefined;
      // Drift: the stream's clock and the media's own clock should advance by the same amount.
      if (now.pdt !== undefined && track) {
        base ??= { pdt: now.pdt, media: track.first };
        const drift = (now.pdt - base.pdt) / 1000 - (track.first - base.media);
        if (Math.abs(drift) > DRIFT_LIMIT_S && !findings.some((f) => f.check === TimingCheck.Drift && f.rung === rung)) {
          findings.push({ check: TimingCheck.Drift, severity: Severity.Warning, rung, at: now.at, requestNo: now.no, measured: `${drift > 0 ? '+' : ''}${s(drift)} at sequence ${now.sequence}`, expected: `within ${DRIFT_LIMIT_S} s`, meaning: 'Players and ad systems that place things by PROGRAM-DATE-TIME land them at the wrong moment, and the distance behind live is misreported.' });
        }
      }
      const before = ordered[i - 1];
      if (!before || before.sequence !== now.sequence! - 1 || now.discontinuity) continue;
      for (const kind of [TrackKind.Video, TrackKind.Audio]) checkJoin(findings, rung, before, now, kind);
    }
  }
  return findings;
}

function checkJoin(findings: Finding[], rung: string, before: StreamRequest, now: StreamRequest, kind: TrackKind): void {
  const a = before.tracks!.find((t) => t.kind === kind);
  const b = now.tracks!.find((t) => t.kind === kind);
  if (!a || !b) return;
  const frame = kind === TrackKind.Video ? 1 / (a.fps || 25) : (a.lastFrameDuration ?? 0.02);
  const step = a.packets > 1 ? (a.duration / a.packets) : frame;
  const gap = b.first - (a.last + step);
  const where = { rung, at: now.at, requestNo: now.no };
  const label = kind === TrackKind.Video ? 'video' : 'audio';
  if (kind === TrackKind.Audio && a.lastFrameDuration !== undefined && b.first - a.last > CHROMIUM_GAP_FACTOR * a.lastFrameDuration) {
    findings.push({ check: TimingCheck.CutAudioFrame, severity: Severity.Error, ...where, measured: `last frame of sequence ${before.sequence} written as ${s(a.lastFrameDuration, 4)}, next audio ${s(b.first - a.last, 4)} later`, expected: `a jump of at most ${CHROMIUM_GAP_FACTOR}× the last frame`, meaning: 'Chromium sees a gap in the audio and may freeze the video, while other browsers play on. The packager or transcoder shortens the last audio frame of each segment.' });
  } else if (gap > step / 2) {
    findings.push({ check: TimingCheck.TimestampGap, severity: Severity.Warning, ...where, measured: `${s(gap)} of ${label} missing before sequence ${now.sequence}`, expected: 'no gap', meaning: 'Players stall, skip or play silence at this point.' });
  } else if (gap < -step / 2) {
    findings.push({ check: TimingCheck.Overlap, severity: Severity.Warning, ...where, measured: `${s(-gap)} of ${label} repeated at sequence ${now.sequence}`, expected: 'no overlap', meaning: 'Players drop or repeat frames here, and audio can click.' });
  }
}

/** Why segments that left the window between two reloads are no fault of the stream, if they are not. */
function gapReason(input: TimingInput, before: { at: number }, load: StreamRequest, target: number): string | undefined {
  if (load.fetchedBy) return 'BitDog\'s own view of this rung has a gap; not a stream fault';
  const seek = input.seeks?.find((at) => at >= before.at - target * 1000 && at <= load.at);
  if (seek !== undefined) return `the viewer seeked or jumped to live at ${s(seek / 1000, 1)}`;
  // A player on another rung stops reloading this one; coming back later is a rung switch, not a late reload.
  const between = input.requests.filter((r) => !r.fetchedBy && r.role === RequestRole.Segment && r.at > before.at && r.at < load.at);
  return between.length && !between.some((r) => r.documentId === load.documentId) ? 'the player was on another rung in between' : undefined;
}

/** Successive loads of the same live playlist, the player's and BitDog's apart: each reloads on its own schedule. */
function playlistChecks(input: TimingInput, playlistLoads: StreamRequest[]): Finding[] {
  const { rungOf } = input;
  const findings: Finding[] = [];
  const loads = Map.groupBy(playlistLoads, (r) => `${r.documentId} ${r.fetchedBy ?? ''}`);
  for (const list of loads.values()) {
    const rung = rungOf(list[0]!.documentId);
    let last: { seq: number; at: number; reported: boolean } | undefined;
    for (const load of list) {
      // A stalled or failed playlist BitDog injected: no gap or stall across it is the stream's.
      if (load.injected) {
        last = undefined;
        continue;
      }
      const media = playlistOf(load);
      const first = media.segments[0]?.sequence;
      const newest = media.segments.at(-1)?.sequence;
      if (media.endList || first === undefined || newest === undefined) continue;
      const target = media.targetDuration?.value ?? 0;
      if (last && first > last.seq + 1) {
        const reason = gapReason(input, last, load, target);
        const measured = `${first - last.seq - 1} segments left the window between two ${load.fetchedBy ? 'of BitDog\'s own reloads' : 'reloads'}`;
        findings.push({
          check: TimingCheck.SequenceGap, severity: reason ? Severity.Info : Severity.Error, rung, at: load.at, requestNo: load.no, measured: reason ? `${measured}: ${reason}` : measured, expected: 'none',
          meaning: reason ? 'Not counted against the stream, the player or the network.' : 'The player reloaded too late and never saw these segments, so it has to jump.',
        });
      }
      if (!last || newest > last.seq) last = { seq: newest, at: load.at, reported: false };
      else if (!last.reported && target && load.at - last.at > STALL_TARGETS * target * 1000) {
        last.reported = true;
        findings.push({ check: TimingCheck.Stalled, severity: Severity.Error, rung, at: load.at, requestNo: load.no, measured: `no new segment for ${s((load.at - last.at) / 1000, 1)}`, expected: `a new one within ${STALL_TARGETS}× the ${target} s target`, meaning: 'Live viewers run out of buffer and stall. The encoder, packager or the CDN cache is stuck.' });
      }
    }
  }
  return findings;
}

/** Each live playlist load: the clock time at the end of its newest segment, against the clock when it was asked for. */
function liveDistance({ rungOf, startedAt }: TimingInput, loads: StreamRequest[]): LivePoint[] {
  return loads.flatMap((load) => {
    const media = playlistOf(load);
    const pdt = media.segments.findLast((x) => x.programDateTime)?.programDateTime;
    if (media.endList || !pdt) return [];
    const from = media.segments.findIndex((x) => x.programDateTime === pdt);
    const end = pdt.getTime() + media.segments.slice(from).reduce((sum, x) => sum + x.duration, 0) * 1000;
    return [{ at: load.at, rung: rungOf(load.documentId), seconds: Number(((startedAt + load.at - end) / 1000).toFixed(2)) }];
  });
}

function farBehind(points: LivePoint[], { requests }: TimingInput): Finding[] {
  const target = requests.flatMap((r) => (r.role === RequestRole.Playlist && r.text ? (playlistOf(r).targetDuration?.value ?? []) : []))[0];
  const worst = points.toSorted((a, b) => b.seconds - a.seconds)[0];
  if (!target || !worst || worst.seconds <= FAR_BEHIND_TARGETS * target) return [];
  return [{ check: TimingCheck.BehindLive, severity: Severity.Warning, rung: worst.rung, at: worst.at, measured: `newest segment ended ${s(worst.seconds, 1)} before it was listed`, expected: `under ${FAR_BEHIND_TARGETS}× the ${target} s target`, meaning: 'Viewers are further behind live than the segment length explains. Either the clocks differ or the packager is slow to publish.' }];
}

/** The same sequence in every video rung should cut at the same moments, or switching rungs jumps. */
function alignment({ requests, rungOf }: TimingInput): Finding[] {
  const video = requests.filter((r) => r.role === RequestRole.Segment && r.sequence !== undefined && r.tracks?.some((t) => t.kind === TrackKind.Video));
  const findings: Finding[] = [];
  for (const [sequence, list] of Map.groupBy(video, (r) => r.sequence!)) {
    const rungs = [...new Map(list.map((r) => [r.documentId, r])).values()];
    if (rungs.length < 2) continue;
    const keys = rungs.map((r) => {
      const track = r.tracks!.find((t) => t.kind === TrackKind.Video)!;
      return { rung: rungOf(r.documentId), times: (track.keyframes ?? []).map((k) => k + track.first), frame: 1 / (track.fps || 25), request: r };
    });
    const [reference, ...others] = keys;
    const off = others.filter((k) => k.times.length !== reference!.times.length || k.times.some((t, i) => Math.abs(t - reference!.times[i]!) > Math.max(k.frame, reference!.frame) / 2));
    if (!off.length) continue;
    findings.push({
      check: TimingCheck.Misaligned, severity: Severity.Warning, rung: [reference!, ...off].map((k) => k.rung).join(', '), at: off[0]!.request.at, requestNo: off[0]!.request.no,
      measured: [reference!, ...off].map((k) => `${k.rung}: keyframes at ${k.times.map((t) => s(t)).join(', ') || 'none'}`).join('; '), expected: 'the same keyframe times in every rung',
      meaning: `Switching rung at sequence ${sequence} cannot happen cleanly: the player waits for a keyframe or shows a glitch. The rungs were encoded separately without a shared keyframe schedule.`,
    });
  }
  return findings;
}

function main(tracks: SegmentTrack[]): SegmentTrack | undefined {
  return tracks.find((t) => t.kind === TrackKind.Video) ?? tracks[0];
}
