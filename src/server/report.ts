import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { audioLayout } from '../shared/audio.ts';
import type { CaptureBatch } from '../shared/capture.ts';
import { DocumentKind } from '../shared/constants.ts';
import { drmAnswer } from '../shared/drm.ts';
import { findIssues, INJECTED_NOTE, limitAt, limitNote, type Severity } from '../shared/issues.ts';
import { sessionQoe, stallCauses } from '../shared/playback.ts';
import type { Session } from '../shared/session.ts';
import { SpecStatus, specChecks } from '../shared/spec.ts';
import { specInputs } from '../shared/specRungs.ts';
import { groupStreams } from '../shared/streams.ts';

/** Issues listed, most frequent first. */
const TOP_ISSUES = 20;
/** Plain selectors only: React escapes quotes and angle brackets inside the style element. */
const CSS = `
body { font: 13px/1.4 -apple-system, system-ui, sans-serif; margin: 24px; color: #1f2937; }
h1 { font-size: 18px; margin: 0 0 8px; }
h2 { font-size: 14px; margin: 24px 0 6px; border-bottom: 1px solid #d1d5db; padding-bottom: 2px; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; vertical-align: top; padding: 2px 8px 2px 0; border-bottom: 1px solid #f3f4f6; }
th { color: #6b7280; font-weight: 500; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 16px; margin: 0; }
dt { color: #6b7280; }
dd { margin: 0; word-break: break-all; }
.fail { color: #dc2626; }
.muted { color: #6b7280; }
`;

type Cell = ReactNode;

const kbps = (bps: number | undefined) => (bps === undefined ? '' : `${Math.round(bps / 1000).toLocaleString('en')} kbps`);
const s = (ms: number | undefined) => (ms === undefined ? '' : `${(ms / 1000).toFixed(1)} s`);

function section(title: string, ...children: ReactNode[]) {
  return h('section', null, h('h2', null, title), ...children);
}

function facts(pairs: [string, Cell][]) {
  return h('dl', null, ...pairs.flatMap(([name, value]) => [h('dt', { key: `${name}-t` }, name), h('dd', { key: `${name}-d` }, value)]));
}

function table(head: string[], rows: Cell[][], empty = 'None.') {
  if (!rows.length) return h('p', { className: 'muted' }, empty);
  return h('table', null,
    h('thead', null, h('tr', null, ...head.map((name) => h('th', { key: name }, name)))),
    h('tbody', null, ...rows.map((row, i) => h('tr', { key: i }, ...row.map((cell, j) => h('td', { key: j }, cell))))));
}

/** One self-contained page about a session: no scripts and nothing fetched from anywhere. Header values never appear. */
export function renderReport(session: Session, { requests, samples }: CaptureBatch): string {
  const streams = groupStreams(session);
  const [stream] = streams;
  const ended = session.endedAt ? Date.parse(session.endedAt) : Date.now();
  const qoe = sessionQoe(session, samples.at(-1)?.at);
  const inputs = stream && specInputs(stream, requests);
  const playlists = new Map(streams.flatMap((st) => st.playlists).flatMap((p) => (p.document ? [[p.document.id, p] as const] : [])));
  const counted = new Map<string, { severity: Severity; count: number; measured: string; expected: string; meaning: string }>();
  for (const request of requests) {
    const limit = limitAt(session.throttle, request.at);
    for (const issue of findIssues(request, request.documentId ? playlists.get(request.documentId)?.variant : undefined, session.throttle)) {
      // Requests made under BitDog's own network limit or changed by its fault injection are counted apart, so the table says so.
      const key = request.injected ? `${issue.name}${INJECTED_NOTE}` : limit && issue.measured.endsWith(limitNote(limit)) ? `${issue.name},${limitNote(limit)}` : issue.name;
      const seen = counted.get(key);
      if (seen) seen.count++;
      else counted.set(key, { ...issue, count: 1 });
    }
  }
  const media = stream && [stream.root, ...stream.playlists.flatMap((p) => p.document ?? [])].find((d) => d.kind === DocumentKind.HlsMedia)?.facts;
  const audio = stream && audioLayout(stream);
  const drm = stream && drmAnswer(session, stream);

  const body = h('body', null,
    h('h1', null, 'BitDog session report'),
    facts([
      ['Address', session.input.url],
      ['Opened as', session.input.kind],
      ['Extra headers sent', session.input.headerNames?.join(', ') || 'none'],
      ['Started', session.startedAt],
      ['Ended', session.endedAt ?? 'still recording'],
      ['Duration', s(ended - Date.parse(session.startedAt))],
      ['Status', session.status],
      ...(session.error ? [['Error', h('span', { className: 'fail' }, session.error)] as [string, Cell]] : []),
      ...(session.problem ? [['Incomplete', session.problem] as [string, Cell]] : []),
      ['Requests', requests.length.toLocaleString('en')],
    ]),

    session.throttle?.length ? section('Network limits', table(['At', 'Limit'], session.throttle.map((t) => [s(t.at), t.name]))) : null,

    section('Stream', ...(stream ? [
      facts([
        ['Manifest', stream.root.url],
        ['Kind', stream.root.kind === DocumentKind.Dash ? 'DASH (requests listed only)' : `HLS${media ? `, ${media.playback.toLowerCase()}` : ''}`],
        ['Segments', media ? `${media.format ?? 'none yet'}, target ${media.targetDuration ?? '?'} s, ${media.playback === 'On-demand' ? 'length' : 'window'} ${media.windowSeconds} s` : 'not known'],
        ['Audio', `${audio!.layout}: ${audio!.evidence}`],
        ['DRM', `${drm!.systems.join(', ') || drm!.protection}: ${drm!.evidence}`],
        ['Player', session.players.map((p) => `${p.name} (${p.evidence})`).join('; ') || 'not identified'],
        ['Other streams', String(streams.length - 1)],
      ]),
      h('h2', null, 'Ladder: declared against measured'),
      table(['Rung', 'Resolution', 'Codecs', 'BANDWIDTH', 'AVERAGE-BANDWIDTH', 'Measured average', 'Measured peak', 'Segments measured'], inputs!.rungs.map((r) => {
        const rates = r.segmentBitrates;
        return [r.name, r.variant?.height ? `${r.variant.width}×${r.variant.height}${r.variant.fps ? ` @ ${r.variant.fps}` : ''}` : '', r.variant?.codecs ?? '', kbps(r.variant?.bandwidth), kbps(r.variant?.averageBandwidth),
          rates.length ? kbps(rates.reduce((a, b) => a + b, 0) / rates.length) : '', rates.length ? kbps(Math.max(...rates)) : '', rates.length];
      })),
    ] : [h('p', { className: 'muted' }, 'No manifest was read.')])),

    section('Viewer experience',
      facts([
        ['Startup', qoe.startupMs === undefined ? 'no first frame seen' : s(qoe.startupMs)],
        ['Watch time', `${qoe.watchS.toFixed(1)} s`],
        ['Rebuffering', `${qoe.rebufferCount}×, ${qoe.rebufferS.toFixed(1)} s, ${qoe.rebufferPercent.toFixed(1)}% of watch time, ${qoe.rebuffersPerMinute.toFixed(2)} per minute`],
        ['Seeks', `${qoe.seekCount}${qoe.seekLatencyMs === undefined ? '' : `, ${s(qoe.seekLatencyMs)} average wait`}`],
        ['Quality switches', `${qoe.upshifts} up, ${qoe.downshifts} down`],
      ]),
      h('h2', null, 'Stalls'),
      table(['Began', 'Lasted', 'Playhead', 'Requests behind it'], qoe.stalls.map((stall) => [
        s(stall.start), `${s(stall.end - stall.start)}${stall.ongoing ? ', still going' : ''}`, `${stall.position.toFixed(1)} s`,
        stallCauses(stall, requests).map((c) => `#${c.no} ${c.reason}`).join('; ') || 'none found',
      ]), 'No stalls.')),

    section('Apple HLS authoring checks', inputs ? table(['', 'Level', 'Item', 'Rule', 'Found'], specChecks(inputs.master, inputs.rungs).map((c) => [
      h('span', { className: c.status === SpecStatus.Fail ? 'fail' : 'muted' }, c.status), c.level, c.source, c.rule, c.status === SpecStatus.Unknown ? '' : c.detail || 'all rungs pass',
    ])) : h('p', { className: 'muted' }, 'No manifest was read.')),

    section('Timing findings', table(['At', 'Check', 'Severity', 'Rung', 'Measured', 'Expected', 'Meaning'], session.timing.findings.map((f) => [s(f.at), f.check, f.severity, f.rung, f.measured, f.expected, f.meaning]))),

    section('Most frequent request issues', table(['Issue', 'Severity', 'Requests', 'Example', 'Expected', 'Meaning'],
      [...counted].toSorted((a, b) => b[1].count - a[1].count).slice(0, TOP_ISSUES).map(([name, i]) => [name, i.severity, i.count, i.measured, i.expected, i.meaning]))),

    section('Failures',
      table(['Source', 'What happened', 'Times', 'First', 'Last', 'Request'], session.incidents.map((i) => [i.source, i.message, i.count, i.firstAt, i.lastAt, [i.role, i.status, i.url].filter(Boolean).join(' ')])),
      session.failures.length ? table(['Playlist BitDog could not read', 'Why'], session.failures.map((f) => [f.url, f.reason])) : null),

    section('Servers',
      session.packetCapture.available ? null : h('p', { className: 'muted' }, `No packet capture: ${session.packetCapture.reason ?? 'not available'}`),
      table(['Server', 'HTTP/3', 'RTT min', 'RTT median', 'RTT max', 'Samples', 'Handshake', 'Retransmits', 'Lost'], session.servers.map((v) => [
        v.server, v.quic ? 'yes' : 'no', v.rttMin ?? '', v.rttMedian ?? '', v.rttMax ?? '', v.rttSamples, v.handshakeRtt ?? '', v.retransmits, v.lost,
      ]))),
  );
  const page = h('html', { lang: 'en' }, h('head', null, h('meta', { charSet: 'utf-8' }), h('title', null, `BitDog report ${session.id}`), h('style', null, CSS)), body);
  return `<!doctype html>${renderToStaticMarkup(page)}`;
}
