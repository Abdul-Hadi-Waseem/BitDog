import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ServerTable } from '../src/server/packets.ts';

/** tshark's fields, tab-separated: addresses, ports, then ack RTT, initial RTT, retransmission, fast retransmission, lost segment. */
const line = (src: string, dst: string, sport: string, dport: string, rest: string[] = [], quic = false) =>
  [src, '', dst, '', quic ? '' : sport, quic ? '' : dport, quic ? sport : '', quic ? dport : '', ...rest].join('\t');

test('sums round trips, retransmits and losses per server, from the server side', () => {
  const table = new ServerTable();
  table.add(line('203.0.113.5', '192.168.1.2', '443', '51000', ['0.020', '0.031']));
  table.add(line('203.0.113.5', '192.168.1.2', '443', '51000', ['0.040']));
  table.add(line('203.0.113.5', '192.168.1.2', '443', '51001', ['', '', '1']));
  table.add(line('203.0.113.5', '192.168.1.2', '443', '51001', ['', '', '', '', '1']));
  // This Mac acknowledging the server's data measures this Mac, not the path: it is left out.
  table.add(line('192.168.1.2', '203.0.113.5', '51000', '443', ['0.0001']));
  table.add(line('2001:db8::1', '2001:db8::2', '443', '52000', [], true));
  assert.deepEqual(table.take(), [
    { server: '203.0.113.5:443', quic: false, rttMin: 20, rttMedian: 40, rttMax: 40, rttSamples: 2, handshakeRtt: 31, retransmits: 1, lost: 1 },
    { server: '[2001:db8::1]:443', quic: true, rttMin: undefined, rttMedian: undefined, rttMax: undefined, rttSamples: 0, handshakeRtt: undefined, retransmits: 0, lost: 0 },
  ]);
});
