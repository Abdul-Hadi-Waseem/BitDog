import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentKind } from '../src/shared/hls.ts';
import type { CapturedDocument } from '../src/shared/session.ts';
import { groupStreams } from '../src/shared/streams.ts';
import { FetchedBy } from '../src/shared/constants.ts';

const document = (url: string, text: string, playerLoads: number): CapturedDocument => ({
  id: url, kind: documentKind(text)!, requestedUrl: url, url, text, fetchedBy: FetchedBy.Player, firstSeenAt: '', textAt: '', playerLoads,
});
const MEDIA = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n';

test('puts the stream the player keeps loading first, even when an ad came before it', () => {
  const streams = groupStreams({
    documents: [
      document('https://ads.example/ad.m3u8', MEDIA, 1),
      document('https://cdn.example/master.m3u8', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2\nhi.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlo.m3u8', 1),
      document('https://cdn.example/hi.m3u8?_HLS_msn=9', MEDIA, 5),
    ],
    failures: [{ url: 'https://cdn.example/lo.m3u8', reason: 'HTTP 403' }],
  });
  assert.deepEqual(streams.map((s) => [s.root.url, s.playerLoads]), [['https://cdn.example/master.m3u8', 6], ['https://ads.example/ad.m3u8', 1]]);
  assert.deepEqual(streams[0]?.playlists.map((p) => [Boolean(p.document), p.failure]), [[true, undefined], [false, 'HTTP 403']]);
});
