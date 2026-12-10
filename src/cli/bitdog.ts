#!/usr/bin/env node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { BundleError, exportBundle, importBundle } from '../server/bundle.ts';
import { CaptureEngine, normaliseUrl } from '../server/capture.ts';
import { DATA_DIR } from '../server/config.ts';
import { isManifestPath } from '../server/detect.ts';
import { renderReport } from '../server/report.ts';
import { loadSaved } from '../server/saved.ts';
import type { CaptureBatch } from '../shared/capture.ts';
import { SessionStatus } from '../shared/constants.ts';
import { diagnose } from '../shared/diagnosis.ts';
import { compareSessions } from '../shared/diff.ts';
import { HEADER_NAME } from '../shared/headers.ts';
import { findIssues, Severity } from '../shared/issues.ts';
import type { Session } from '../shared/session.ts';
import { SpecLevel, SpecStatus, specChecks } from '../shared/spec.ts';
import { specInputs } from '../shared/specRungs.ts';
import { groupStreams, rungName } from '../shared/streams.ts';
import { seeksOf, timingFindings } from '../shared/timing.ts';
import { CLI_SCHEMA, Command, DEFAULT_DURATION_S, ExitCode, FAIL_ON, USAGE } from './constants.ts';

class CannotRun extends Error {}

/** Lines of cells, each column padded to its widest cell. */
const aligned = (rows: string[][]) => {
  const widths = rows.reduce<number[]>((w, row) => row.map((cell, i) => Math.max(w[i] ?? 0, cell.length)), []);
  return rows.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join('  ').trimEnd()).join('\n');
};
const block = (title: string, rows: string[][], empty = 'none') => `\n${title}\n${rows.length ? aligned(rows) : `  ${empty}`}`;

function headersOf(lines: string[]): Record<string, string> {
  return Object.fromEntries(lines.map((line) => {
    const at = line.indexOf(':');
    const name = line.slice(0, at).trim();
    if (at < 1 || !HEADER_NAME.test(name)) throw new CannotRun(`Not a header: ${line}. Write it as 'Name: value'.`);
    return [name, line.slice(at + 1).trim()];
  }));
}

/** Follows a manifest without a browser for up to `durationS`, or until an on-demand stream has been read. */
async function capture(url: string, durationS: number, headers: Record<string, string>, save: boolean, packets: boolean) {
  const address = normaliseUrl(url);
  if (!address || !isManifestPath(address)) throw new CannotRun('bitdog check takes a manifest address (.m3u8 or .mpd). Pages need the desktop app.');
  const dataDir = save ? DATA_DIR : mkdtempSync(join(tmpdir(), 'bitdog-cli-'));
  const done = new AbortController();
  const engine = new CaptureEngine({ dataDir, headless: true, packets }, {
    onSession: (s) => { if (s.status === SessionStatus.Ended || s.status === SessionStatus.Failed) done.abort(); },
    onCapture: () => {},
  });
  try {
    await engine.start(address, headers);
    await sleep(durationS * 1000, undefined, { signal: done.signal }).catch(() => {});
    const id = engine.session?.id;
    await engine.stop();
    const saved = id ? loadSaved(dataDir, id) : null;
    if (!saved) throw new CannotRun('The capture was not saved.');
    return saved;
  } finally {
    if (!save) rmSync(dataDir, { recursive: true, force: true });
  }
}

/** Every finding of one capture, each with a severity, in the --json shape of docs/CLI.md. */
function findings(saved: { session: Session; capture: CaptureBatch }) {
  const { requests, samples } = saved.capture;
  const streams = groupStreams(saved.session);
  const playlists = new Map(streams.flatMap((st) => st.playlists).flatMap((p) => (p.document ? [[p.document.id, p] as const] : [])));
  // Worked out again from every request: the engine's own figures can be a moment old when a capture ends.
  const timing = timingFindings({ requests, rungOf: (id) => { const p = id ? playlists.get(id) : undefined; return p ? rungName(p) : ''; }, startedAt: Date.parse(saved.session.startedAt), throttle: saved.session.throttle, seeks: seeksOf(saved.session) });
  const session = { ...saved.session, timing };
  const inputs = streams[0] && specInputs(streams[0], requests);
  const spec = (inputs ? specChecks(inputs.master, inputs.rungs) : []).map((c) => ({
    ...c, severity: c.status !== SpecStatus.Fail ? null : c.level === SpecLevel.Must ? Severity.Error : Severity.Warning,
  }));
  const counted = new Map<string, { name: string; severity: Severity; count: number; example: string; expected: string; meaning: string; requests: number[] }>();
  for (const r of requests) {
    for (const issue of findIssues(r, r.documentId ? playlists.get(r.documentId)?.variant : undefined, session.throttle)) {
      const seen = counted.get(issue.name) ?? counted.set(issue.name, { name: issue.name, severity: issue.severity, count: 0, example: issue.measured, expected: issue.expected, meaning: issue.meaning, requests: [] }).get(issue.name)!;
      seen.count++;
      seen.requests.push(r.no);
    }
  }
  const incidents = diagnose({ session, requests, samples }).incidents.map((i) => ({
    id: i.id, rule: i.rule, severity: i.severity, strength: i.strength, layer: i.layer, headline: i.headline, symptom: i.symptom, next: i.next,
    requests: i.supporting.flatMap((e) => e.requestNo ?? []),
  }));
  const issues = [...counted.values()].toSorted((a, b) => b.count - a.count).map((i) => ({ ...i, requests: i.requests.slice(0, 20) }));
  const all = [...spec.flatMap((c) => c.severity ?? []), ...timing.findings.map((f) => f.severity), ...issues.map((i) => i.severity), ...incidents.map((i) => i.severity)];
  return { spec, timing: timing.findings, issues, incidents, counts: { error: all.filter((s) => s === Severity.Error).length, warning: all.filter((s) => s === Severity.Warning).length } };
}

async function check(args: string[], values: { duration?: string; header?: string[]; 'fail-on'?: string; save?: boolean; packets?: boolean }) {
  const [url] = args;
  const durationS = Number(values.duration ?? DEFAULT_DURATION_S);
  const failOn = FAIL_ON.find((s) => s === (values['fail-on'] ?? Severity.Error));
  if (!failOn) throw new CannotRun(`--fail-on takes ${FAIL_ON.join(' or ')}, not ${values['fail-on']}.`);
  if (!url || !(durationS > 0)) throw new CannotRun(USAGE);
  const saved = await capture(url, durationS, headersOf(values.header ?? []), Boolean(values.save), Boolean(values.packets));
  const { session, capture: { requests } } = saved;
  if (session.status === SessionStatus.Failed) throw new CannotRun(`Could not read the manifest: ${session.error ?? 'unknown error'}`);
  const found = findings(saved);
  const over = failOn === Severity.Error ? found.counts.error : found.counts.error + found.counts.warning;
  const exitCode = over ? ExitCode.Findings : ExitCode.Clean;
  const json = {
    schema: CLI_SCHEMA, command: Command.Check, url: session.input.url, sessionId: session.id, saved: Boolean(values.save), status: session.status,
    durationS: ((session.endedAt ? Date.parse(session.endedAt) : Date.now()) - Date.parse(session.startedAt)) / 1000, requests: requests.length, failOn, ...found, exitCode,
  };
  const text = [
    `BitDog check ${json.url}`,
    `${json.requests} requests in ${json.durationS.toFixed(1)} s, ${json.status}${json.saved ? `, saved as ${json.sessionId}` : ''}. ${found.counts.error} errors, ${found.counts.warning} warnings.`,
    block('Apple HLS authoring checks', found.spec.filter((c) => c.status !== SpecStatus.Pass).map((c) => [`  ${c.status}`, c.level, c.source, c.rule, c.detail])),
    block('Timing findings', found.timing.map((f) => [`  ${f.severity}`, f.check, f.rung, f.measured])),
    block('Request issues', found.issues.map((i) => [`  ${i.severity}`, `${i.count}×`, i.name, i.example])),
    block('Diagnosis (on this route)', found.incidents.map((i) => [`  ${i.severity}`, i.strength, i.layer, `${i.headline}${i.requests.length ? ` [#${i.requests.slice(0, 5).join(' #')}]` : ''}`]), 'no fault found on this route'),
  ].join('\n');
  return { json, text, exitCode };
}

function diff(args: string[]) {
  const [ida, idb] = args;
  if (!ida || !idb) throw new CannotRun(USAGE);
  const [a, b] = [loadSaved(DATA_DIR, ida), loadSaved(DATA_DIR, idb)];
  if (!a || !b) throw new CannotRun(`No saved session ${a ? idb : ida} in ${DATA_DIR}.`);
  const result = compareSessions({ session: a.session, ...a.capture }, { session: b.session, ...b.capture });
  const exitCode = result.differences.length ? ExitCode.Findings : ExitCode.Clean;
  const side = (s: Session) => ({ id: s.id, startedAt: s.startedAt, url: s.input.url });
  const { first } = result;
  const text = [
    `A ${ida}  ${a.session.input.url}`, `B ${idb}  ${b.session.input.url}`, result.note,
    `${result.alignedSegments} segments aligned by ${result.alignedBy}.`,
    first ? `\nFirst divergence: ${first.rung || 'stream'}, sequence ${first.sequenceA ?? '?'}${first.sequenceB !== first.sequenceA ? ` (B ${first.sequenceB ?? '?'})` : ''}\n${aligned(first.differences.map((d) => [`  ${d.what}`, `A ${d.a}`, `B ${d.b}`, `[A #${d.evidence.a.join(' #')}, B #${d.evidence.b.join(' #')}]`]))}`
      : '\nNo aligned segment differs.',
    block('Differences', result.differences.map((d) => [`  ${d.area}`, d.what, `A ${d.a}`, `B ${d.b}`, [...d.evidence.a.map((n) => `A#${n}`), ...d.evidence.b.map((n) => `B#${n}`)].join(' ')])),
  ].join('\n');
  return { json: { schema: CLI_SCHEMA, command: Command.Diff, a: side(a.session), b: side(b.session), ...result, exitCode }, text, exitCode };
}

function report(args: string[]) {
  const saved = args[0] ? loadSaved(DATA_DIR, args[0]) : null;
  if (!saved) throw new CannotRun(args[0] ? `No saved session ${args[0]} in ${DATA_DIR}.` : USAGE);
  return { text: renderReport(saved.session, saved.capture), exitCode: ExitCode.Clean };
}

/** Without -o the file goes to stdout, for `> file.bitdog`. */
function bundle(args: string[], values: { 'include-packets'?: boolean; 'hide-ips'?: boolean; output?: string }) {
  if (!args[0]) throw new CannotRun(USAGE);
  const { manifest, file } = exportBundle(DATA_DIR, args[0], { includePackets: Boolean(values['include-packets']), hideIps: Boolean(values['hide-ips']) });
  if (!values.output) return { bytes: file, exitCode: ExitCode.Clean };
  writeFileSync(values.output, file, { mode: 0o600 });
  const { requests, documents, packetFiles } = manifest.contents;
  const text = `Wrote ${values.output}: ${requests} requests, ${documents} playlists, ${packetFiles} packet files.\nRedacted: ${manifest.redactions.join('; ')}.`;
  return { json: { schema: CLI_SCHEMA, command: Command.Bundle, file: values.output, ...manifest, exitCode: ExitCode.Clean }, text, exitCode: ExitCode.Clean };
}

function importFile(args: string[]) {
  if (!args[0]) throw new CannotRun(USAGE);
  const id = importBundle(DATA_DIR, readFileSync(args[0]), args[0]);
  return { json: { schema: CLI_SCHEMA, command: Command.Import, id, exitCode: ExitCode.Clean }, text: id, exitCode: ExitCode.Clean };
}

/** Runs one command; returns the exit code. Output goes to stdout, problems to stderr. */
async function main(argv: string[]): Promise<ExitCode> {
  let json = false;
  try {
    const { values, positionals } = parseArgs({
      args: argv, allowPositionals: true,
      options: { duration: { type: 'string' }, header: { type: 'string', multiple: true }, json: { type: 'boolean' }, 'fail-on': { type: 'string' }, save: { type: 'boolean' }, packets: { type: 'boolean' },
        'include-packets': { type: 'boolean' }, 'hide-ips': { type: 'boolean' }, output: { type: 'string', short: 'o' } },
    });
    json = Boolean(values.json);
    const [command, ...args] = positionals;
    const result = command === Command.Check ? await check(args, values) : command === Command.Diff ? diff(args) : command === Command.Report ? report(args)
      : command === Command.Bundle ? bundle(args, values) : command === Command.Import ? importFile(args) : null;
    if (!result) throw new CannotRun(USAGE);
    if ('bytes' in result) {
      process.stdout.write(result.bytes);
      return result.exitCode;
    }
    process.stdout.write(`${json && 'json' in result ? JSON.stringify(result.json, null, 2) : result.text}\n`);
    return result.exitCode;
  } catch (err) {
    const message = err instanceof CannotRun || err instanceof BundleError || (err as { code?: string }).code?.startsWith('ERR_PARSE_ARGS') ? (err as Error).message : String((err as Error).stack ?? err);
    if (json) process.stdout.write(`${JSON.stringify({ schema: CLI_SCHEMA, error: message, exitCode: ExitCode.CouldNotRun }, null, 2)}\n`);
    process.stderr.write(`${message}\n`);
    return ExitCode.CouldNotRun;
  }
}

process.exitCode = await main(process.argv.slice(2));
