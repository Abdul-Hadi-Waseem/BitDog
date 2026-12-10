import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Recorder } from '../src/server/recorder.ts';
import { byNo } from '../src/shared/capture.ts';
import { CacheResult, InputKind, REQUEST_WINDOW, RequestRole } from '../src/shared/constants.ts';

test('a long run keeps the newest requests in memory and reads older ones back from disk, numbers unchanged', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bitdog-window-'));
  try {
    const recorder = new Recorder(dataDir, 'https://example.test/live.m3u8', InputKind.Manifest, [], { onChange: () => {}, onCapture: () => {} });
    const extra = 5;
    for (let n = 1; n <= REQUEST_WINDOW + extra; n++) {
      recorder.addRequest({ at: n, role: RequestRole.Segment, method: 'GET', url: `https://example.test/seg_${n}.m4s`, timing: {}, cdn: { cache: CacheResult.Unknown }, requestHeaders: {}, responseHeaders: {} });
    }
    recorder.end();
    const { requests } = recorder.capture;
    assert.equal(requests.length, REQUEST_WINDOW);
    assert.equal(requests[0]!.no, extra + 1);
    assert.equal(byNo(requests, REQUEST_WINDOW + extra)!.url, `https://example.test/seg_${REQUEST_WINDOW + extra}.m4s`);
    assert.equal(byNo(requests, 1), undefined, 'older than the window kept in memory');
    assert.equal(recorder.request(1)!.url, 'https://example.test/seg_1.m4s', 'read back from the capture file');
    assert.equal(recorder.request(REQUEST_WINDOW + extra + 1), undefined);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
