import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hideSecrets } from '../src/server/headers.ts';
import { cmcdNote, readCmcd } from '../src/shared/cmcd.ts';

const QUERY = 'br%3D3200%2Cbl%3D21300%2Cd%3D4004%2Cmtp%3D25400%2Cot%3Dv%2Csf%3Dh%2Csid%3D%226e2fb550%22%2Ctb%3D6000%2Cbs%2Cpr%3D1.08%2Cst%3Dl%2Csu%2Cv%3D1';

test('decodes CMCD from the query with readable labels', () => {
  const { fields, unreadable } = readCmcd({ url: `https://cdn.example/s1.ts?token=x&CMCD=${QUERY}`, requestHeaders: {} });
  const value = (key: string) => fields.find((f) => f.key === key)?.value;
  assert.equal(unreadable.length, 0);
  assert.equal(value('br'), '3200');
  assert.equal(fields.find((f) => f.key === 'br')?.label, 'Encoded bitrate (kbps)');
  assert.equal(value('ot'), 'video (v)');
  assert.equal(value('sf'), 'hls (h)');
  assert.equal(value('st'), 'live (l)');
  assert.equal(value('sid'), '6e2fb550');
  assert.equal(value('bs'), 'yes');
});

test('decodes CMCD headers and reports ones that will not decode', () => {
  const { fields, unreadable } = readCmcd({
    url: 'https://cdn.example/s1.ts',
    requestHeaders: { 'cmcd-request': 'bl=21300,mtp=25400', 'cmcd-object': 'br=3200,d=4004,ot=a', 'cmcd-session': '(hidden by BitDog)', accept: '*/*' },
  });
  assert.deepEqual(fields.map((f) => f.key).sort(), ['bl', 'br', 'd', 'mtp', 'ot']);
  assert.deepEqual(unreadable, [['cmcd-session', '(hidden by BitDog)']]);
});

test('says when the player sends no CMCD', () => {
  const segment = (url: string, requestHeaders: Record<string, string> = {}) => ({ url, requestHeaders, role: 'segment' as const });
  assert.match(cmcdNote([segment('https://cdn.example/s1.ts')]) ?? '', /no CMCD/);
  assert.match(cmcdNote([segment('https://cdn.example/s1.ts', { 'cmcd-object': '(hidden by BitDog)' })]) ?? '', /hides/);
  assert.equal(cmcdNote([segment(`https://cdn.example/s1.ts?CMCD=${QUERY}`)]), null);
  assert.equal(cmcdNote([]), null);
});

test('keeps only the four CMCD headers and leaves custom keys out', () => {
  const kept = hideSecrets({ 'cmcd-session': 'sid="a"', 'cmcd-request': 'bl=100', 'cmcd-x-user': 'jane', 'CMCD-Object': 'br=1' });
  assert.deepEqual(kept, { 'cmcd-session': 'sid="a"', 'cmcd-request': 'bl=100', 'cmcd-x-user': '(hidden by BitDog)', 'CMCD-Object': 'br=1' });
  const { fields, custom } = readCmcd({ url: 'https://cdn.example/s1.ts', requestHeaders: { 'cmcd-session': 'sid="a",com.example-user="jane"' } });
  assert.deepEqual(fields.map((f) => f.key), ['sid']);
  assert.equal(custom, 1);
});
