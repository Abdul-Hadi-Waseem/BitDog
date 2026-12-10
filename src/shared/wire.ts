import type { StreamRequest } from './capture.ts';
import { DocumentKind } from './constants.ts';
import type { Session } from './session.ts';

/**
 * The session as the dashboard and the session file get it: media playlists without their text. Those can be
 * megabytes and change every few seconds; the dashboard asks for one when it is opened.
 */
export function lightSession(session: Session): Session {
  return { ...session, documents: session.documents.map((d) => (d.kind === DocumentKind.HlsMedia ? { ...d, text: '' } : d)) };
}

/** A request as a list row: without the body text and bytes, which the dashboard asks for when the row is opened. */
export function lightRequest({ text: _text, head: _head, ...request }: StreamRequest): StreamRequest {
  return request;
}
