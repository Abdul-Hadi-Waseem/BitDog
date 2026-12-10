import { IncidentSource, RequestRole } from './constants.ts';
import type { Incident } from './session.ts';

/** What happened, what the viewer notices, and where to look first. */
export type Explanation = { title: string; impact: string; causes: string };

const SUBJECT: Readonly<Record<RequestRole, string>> = {
  [RequestRole.Manifest]: 'The manifest', [RequestRole.Playlist]: 'A playlist', [RequestRole.Init]: 'An init segment', [RequestRole.Segment]: 'A segment', [RequestRole.Part]: 'A low-latency part', [RequestRole.Key]: 'A decryption key', [RequestRole.Licence]: 'A DRM licence',
};
const IMPACT: Readonly<Record<RequestRole, string>> = {
  [RequestRole.Manifest]: 'Playback cannot start.',
  [RequestRole.Playlist]: 'The player loses this rung or track. A live stream stops when its buffer runs out.',
  [RequestRole.Init]: 'No segment of this rung or track can be decoded.',
  [RequestRole.Part]: 'Low-latency playback falls back further behind live, or stalls.',
  [RequestRole.Segment]: 'The player retries, changes rung or skips. Viewers see a stall or a jump if it keeps happening.',
  [RequestRole.Key]: 'Encrypted segments cannot be played.',
  [RequestRole.Licence]: 'Protected video stays black or shows an error.',
};

export function explain(incident: Incident): Explanation {
  const { source, role, status, message } = incident;
  if (source === IncidentSource.Network && role) return { title: `${SUBJECT[role]} ${outcome(status)}`, impact: IMPACT[role], causes: requestCauses(role, status, message) };
  switch (source) {
    case IncidentSource.Drm:
      return message.includes('output-restricted')
        ? { title: 'DRM blocked the screen output', impact: 'Video is black or drops to a lower quality.', causes: 'The licence needs a protected display connection (HDCP), and this screen or capture tool does not have it.' }
        : { title: 'The DRM module refused a licence or key', impact: 'Protected video does not play, or stops.', causes: 'A licence for another key, an expired licence, or a licence server answering with an error page.' };
    case IncidentSource.Video:
      return message.startsWith('MEDIA_ERR_DECODE')
        ? { title: 'The video element could not decode the media', impact: 'Playback stops until the player recovers.', causes: 'Damaged segments, a change of codec settings without a new init segment, or a codec this machine cannot decode.' }
        : { title: 'The video element reported an error', impact: 'Playback stops until the player recovers.', causes: 'A format or address Chrome cannot play, or a connection lost while loading.' };
    case IncidentSource.Chrome:
      return { title: 'Chrome’s media engine reported an error', impact: 'Often a freeze, a gap or a full stop.', causes: 'Damaged or misordered media data, or a decoder problem. The message names the part that failed.' };
    default:
      return { title: 'The page logged a player error', impact: 'Depends on the player. Compare the time with the other failures.', causes: 'The message comes from the page’s own code.' };
  }
}

function outcome(status: number | undefined): string {
  if (status === undefined) return 'got no answer';
  if (status === 401 || status === 403) return 'was refused';
  if (status === 404 || status === 410) return 'was not found';
  return status >= 500 ? 'failed on the server' : 'was rejected';
}

function requestCauses(role: RequestRole, status: number | undefined, message: string): string {
  if (status === undefined) return /ERR_FAILED/.test(message) ? 'Often a missing CORS header, or a blocker in the browser.' : 'DNS, a connection reset or a timeout between this machine and the server.';
  if (status === 401 || status === 403) return 'An expired or wrong token, a block by country, or a server that checks which site the request comes from.';
  if (status === 404 || status === 410) return role === RequestRole.Segment ? 'The segment left the live window before it was asked for, or the packager listed it before uploading it.' : 'The stream stopped, or the address changed.';
  if (status >= 500) return 'The origin or packager is failing, or the CDN cannot reach it.';
  return 'The server did not accept the request as it was sent.';
}
