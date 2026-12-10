import type { StreamRequest } from './capture.ts';
import { RequestRole } from './constants.ts';
import type { MediaFacts } from './hls.ts';
import { SpecLevel, SpecStatus, type SpecCheck } from './spec.ts';

/** Sections of RFC 8216bis (draft-pantos-hls-rfc8216bis-22) the rules come from. */
export const LL_SPEC_URL = 'https://datatracker.ietf.org/doc/draft-pantos-hls-rfc8216bis/';
const SERVER_CONTROL = '4.4.3.8';
const PART = '4.4.4.9';
const SKIP_TARGETS = 6;
const HOLD_BACK_TARGETS = 3;
const PART_HOLD_BACK_MUST = 2;
const PART_HOLD_BACK_SHOULD = 3;


/** One playlist load that asked the server to hold it (`_HLS_msn`, `_HLS_part`), or any load of a low-latency playlist. */
export type LowLatencyLoad = {
  request: StreamRequest;
  asked?: { msn: number; part?: number };
  /** Milliseconds the server held the answer: Chrome's time to first byte. */
  heldMs?: number;
  /** The answer lists the asked segment or part (RFC 8216bis 6.2.5.2); undefined when nothing was asked or the answer failed. */
  contained?: boolean;
};

/** A part request, beside the part target of its playlist. */
export type PartFetch = { request: StreamRequest; partTarget?: number };

/** An EXT-X-PRELOAD-HINT, the load that first announced it, and the request that fetched it. */
export type HintFetch = { url: string; announcedBy: StreamRequest; fetchedBy?: StreamRequest;
  /** Milliseconds from the announcing playlist arriving to the hinted part arriving. */
  arrivedAfterMs?: number };

export type LowLatencyReport = { loads: LowLatencyLoad[]; parts: PartFetch[]; hints: HintFetch[]; checks: SpecCheck[] };

const endOf = (r: StreamRequest) => r.at + (r.timing.total ?? 0);

/** Every load of a low-latency playlist, its parts and preload hints, and the playlist rules RFC 8216bis sets. */
export function lowLatencyReport(requests: StreamRequest[]): LowLatencyReport {
  const loads = requests.filter((r) => r.role === RequestRole.Playlist && r.facts?.lowLatency);
  const lowLatencyIds = new Set(loads.map((r) => r.documentId));
  const latest = new Map(loads.map((r) => [r.documentId, r.facts!] as const));
  const hints = new Map<string, HintFetch>();
  const byUrl = Map.groupBy(requests, (r) => r.url);
  for (const load of loads) {
    const url = load.facts!.lowLatency!.preloadHint;
    if (!url || hints.has(url)) continue;
    // The hinted part is not listed yet, so the engine may not know it as a part: it is matched by address.
    const fetched = byUrl.get(url)?.find((r) => r.at >= load.at);
    hints.set(url, { url, announcedBy: load, fetchedBy: fetched, arrivedAfterMs: fetched?.timing.total === undefined ? undefined : Math.round(endOf(fetched) - endOf(load)) });
  }
  return {
    loads: loads.map(toLoad),
    parts: requests.filter((r) => r.role === RequestRole.Part && lowLatencyIds.has(r.documentId)).map((request) => ({ request, partTarget: latest.get(request.documentId)?.lowLatency?.partTarget })),
    hints: [...hints.values()],
    checks: checks([...latest.values()]),
  };
}

function toLoad(request: StreamRequest): LowLatencyLoad {
  const params = new URL(request.url).searchParams;
  const msn = params.get('_HLS_msn');
  const part = params.get('_HLS_part');
  if (msn === null) return { request };
  const asked = { msn: Number(msn), part: part === null ? undefined : Number(part) };
  const facts = request.facts;
  const ok = typeof request.status === 'number' && request.status < 400 && facts;
  // A server ignores the directives on a playlist with EXT-X-ENDLIST.
  return { request, asked, heldMs: request.timing.firstByte, contained: ok && facts.playback !== 'On-demand' ? contains(facts, asked) : undefined };
}

/** RFC 8216bis 6.2.5.2: a part index past the last part of a segment means part 0 of the next one. */
function contains(facts: MediaFacts, asked: { msn: number; part?: number }): boolean {
  const lastSequence = facts.lastSequence ?? -1;
  if (asked.part === undefined) return lastSequence >= asked.msn;
  // Once the next segment is finished, part 0 of it is listed too, whatever part was asked.
  if (lastSequence > asked.msn) return true;
  const last = facts.lowLatency?.lastPart;
  if (!last) return false;
  return last.msn > asked.msn || (last.msn === asked.msn && last.part >= asked.part);
}

function checks(playlists: MediaFacts[]): SpecCheck[] {
  const list: SpecCheck[] = [];
  const add = (level: SpecLevel, source: string, rule: string, failing: string[] | null) =>
    list.push({ level, source, rule, status: failing === null ? SpecStatus.Unknown : failing.length ? SpecStatus.Fail : SpecStatus.Pass, detail: failing?.join('; ') ?? '' });
  const each = (test: (f: MediaFacts) => string | false | undefined) => (playlists.length ? playlists.flatMap((f) => test(f) || []) : null);
  const target = (f: MediaFacts) => f.targetDuration ?? 0;
  const ll = (f: MediaFacts) => f.lowLatency!;
  add(SpecLevel.Must, SERVER_CONTROL, `HOLD-BACK is at least ${HOLD_BACK_TARGETS}× the target duration`,
    each((f) => ll(f).holdBack !== undefined && ll(f).holdBack! < HOLD_BACK_TARGETS * target(f) && `${ll(f).holdBack} s against ${target(f)} s target`));
  add(SpecLevel.Must, SERVER_CONTROL, 'PART-HOLD-BACK is present when EXT-X-PART-INF is', each((f) => ll(f).partTarget !== undefined && ll(f).partHoldBack === undefined && 'missing'));
  add(SpecLevel.Must, SERVER_CONTROL, `PART-HOLD-BACK is at least ${PART_HOLD_BACK_MUST}× PART-TARGET`, each((f) => partHoldBackBelow(f, PART_HOLD_BACK_MUST)));
  add(SpecLevel.Should, SERVER_CONTROL, `PART-HOLD-BACK is at least ${PART_HOLD_BACK_SHOULD}× PART-TARGET`, each((f) => partHoldBackBelow(f, PART_HOLD_BACK_SHOULD)));
  add(SpecLevel.Must, SERVER_CONTROL, `CAN-SKIP-UNTIL is at least ${SKIP_TARGETS}× the target duration`,
    each((f) => ll(f).canSkipUntil !== undefined && ll(f).canSkipUntil! < SKIP_TARGETS * target(f) && `${ll(f).canSkipUntil} s against ${target(f)} s target`));
  add(SpecLevel.Must, PART, 'No part is longer than PART-TARGET',
    each((f) => ll(f).longestPart !== undefined && ll(f).partTarget !== undefined && ll(f).longestPart! > ll(f).partTarget! && `${ll(f).longestPart} s against ${ll(f).partTarget} s`));
  return list;
}

function partHoldBackBelow(f: MediaFacts, times: number): string | false {
  const { partHoldBack, partTarget } = f.lowLatency!;
  return partHoldBack !== undefined && partTarget !== undefined && partHoldBack < times * partTarget && `${partHoldBack} s against ${partTarget} s part target`;
}
