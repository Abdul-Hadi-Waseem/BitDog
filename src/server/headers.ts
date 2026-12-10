/**
 * Headers worth keeping to diagnose a stream. Every other value is hidden: sites and DRM vendors put logins in headers
 * of any name, and a saved session is meant to be passed around. Only the four CTA-5004 CMCD headers are kept.
 */
export const KEPT_HEADER =/^(accept.*|range|content-(type|length|range|encoding)|user-agent|referer|origin|host|age|date|etag|last-modified|expires|vary|via|server|server-timing|cache-control|pragma|location|connection|keep-alive|alt-svc|timing-allow-origin|access-control-.*|cf-ray|cf-cache-status|x-cache.*|x-served-by|x-timer|x-amz-cf-(pop|id)|cdn-.*|.*-cache-status|x-edge-.*|x-cdn.*|strict-transport-security|transfer-encoding|sec-fetch-.*|sec-ch-.*|cmcd-(request|object|status|session))$/i;
const HIDDEN = '(hidden by BitDog)';

/** Hides every header value BitDog does not need to diagnose the stream. */
export function hideSecrets(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, KEPT_HEADER.test(name) ? value : HIDDEN]));
}
