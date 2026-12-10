import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ExitCode } from '../src/cli/constants.ts';
import { startSite, type Site } from './fixtures.ts';

const CLI = fileURLToPath(new URL('../src/cli/bitdog.ts', import.meta.url));
/** The fixture's /hls/ playlists answer only with a Referer; the live one keeps BitDog following it. */
const REFERER = 'Referer: http://fixture.test/';
let site: Site;
let dataDir: string;

before(async () => {
  site = await startSite();
  dataDir = mkdtempSync(join(tmpdir(), 'bitdog-cli-test-'));
});
after(() => {
  site?.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/** Runs the CLI with node, sessions kept in the test's own folder. */
const run = (...args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
  execFile(process.execPath, [CLI, ...args], { env: { ...process.env, BITDOG_DATA_DIR: dataDir } }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, stdout, stderr }));
});

test('check follows a live manifest without a browser, sends --header, and reports in a stable JSON shape', async () => {
  const { code, stdout } = await run('check', `${site.origin}/hls/live/master.m3u8`, '--header', REFERER, '--duration', '5', '--json');
  const result = JSON.parse(stdout) as Record<string, unknown> & { spec: { severity: string | null }[]; counts: { error: number; warning: number }; incidents: unknown[] };
  assert.equal(result.schema, 1);
  assert.equal(result.command, 'check');
  assert.equal(result.status, 'ended');
  assert.ok((result.requests as number) > 4);
  for (const key of ['sessionId', 'spec', 'timing', 'issues', 'incidents', 'counts', 'exitCode']) assert.ok(key in result, key);
  // The fixture has no I-frame playlists, a MUST of Apple's spec.
  assert.ok(result.spec.some((c) => c.severity === 'error'));
  assert.equal(code, ExitCode.Findings);
  assert.equal(result.exitCode, code);
});

test('diff and report read saved sessions; human output is plain text', async () => {
  const first = JSON.parse((await run('check', `${site.origin}/hls/live/master.m3u8`, '--header', REFERER, '--json', '--save', '--duration', '5')).stdout) as { sessionId: string };
  const second = JSON.parse((await run('check', `${site.origin}/hls/live/master.m3u8`, '--header', REFERER, '--json', '--save', '--duration', '5')).stdout) as { sessionId: string };
  const diff = await run('diff', first.sessionId, second.sessionId, '--json');
  const parsed = JSON.parse(diff.stdout) as { command: string; alignedBy: string; alignedSegments: number; differences: unknown[]; exitCode: number };
  assert.equal(parsed.command, 'diff');
  assert.equal(parsed.alignedBy, 'sequence');
  assert.ok(parsed.alignedSegments > 0);
  assert.equal(diff.code, parsed.exitCode);
  assert.match((await run('diff', first.sessionId, second.sessionId)).stdout, /segments aligned by sequence/);
  const report = await run('report', first.sessionId);
  assert.equal(report.code, ExitCode.Clean);
  assert.ok(report.stdout.startsWith('<!doctype html>'));
});

test('exit code 2 when it cannot run', async () => {
  const missing = await run('check', `${site.origin}/open/missing.m3u8`, '--duration', '5', '--json');
  assert.equal(missing.code, ExitCode.CouldNotRun);
  assert.match((JSON.parse(missing.stdout) as { error: string }).error, /HTTP 404/);
  assert.equal((await run('check', `${site.origin}/watch`)).code, ExitCode.CouldNotRun, 'a page needs the app');
  assert.equal((await run('check', 'x', '--header', 'no colon')).code, ExitCode.CouldNotRun);
  assert.equal((await run('diff', 'nope', '../..')).code, ExitCode.CouldNotRun);
  assert.equal((await run('bogus')).code, ExitCode.CouldNotRun);
  assert.equal((await run('check', 'x', '--fail-on', 'never')).code, ExitCode.CouldNotRun);
  const info = await run('check', `${site.origin}/open/missing.m3u8`, '--fail-on', 'info', '--json');
  assert.equal(info.code, ExitCode.CouldNotRun);
  assert.match((JSON.parse(info.stdout) as { error: string }).error, /--fail-on takes error or warning, not info/);
});
