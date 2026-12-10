# BitDog specification: first release ("expert core")

## Goal
A desktop app that runs on the user's own machine. The user pastes the URL of a page with a video
player (or a manifest URL). The analyzer opens the page in its own visible Chrome window, detects
the manifest and playlists, records the session, and presents four tabs of analysis with findings
explained in plain language. First users are stream engineers; others may use it too.

## Constraints
- Open source. A macOS desktop app: the URL is pasted into its dashboard, and using it never
  requires a terminal.
- Everything runs locally: no hosted server, no accounts, no data sent to third parties.
- Page access: a real, visible Chrome window controlled through Playwright, with its own kept
  profile, so the user can log in or press play.
- CDN and location are detected from response headers, server addresses and DNS names only,
  offline. Show "unknown" when nothing recognisable is present.
- Packet capture (tshark) is part of this release. When tshark or capture permission is missing,
  or delivery is HTTP/3, the dashboard works on browser timing and shows a banner saying what is
  missing and why. HTTP/3 is never disabled to force capture.
- Every number is labelled with how it was measured.
- Not a downloader: segment media stays inside the session folder, is capped (default about one
  minute per rung), and is never reassembled into a playable file.
- No site-specific hosts, channel names or header defaults anywhere in the code or docs.
- Tests use local fixtures only; none touches a real site.

## Architecture
```
capture engine  ->  session (saved locally)  ->  rule engine  ->  dashboard
  browser session                                  findings        one tab per area
  segment fetch + ffprobe
  packet capture (optional)
```
One capture engine, one session format, one rule engine. New areas add checks and tabs, not new
plumbing.

Stack: one npm package. `src/server` (Node + TypeScript: localhost server, capture, sessions),
`src/web` (React + Vite + Tailwind dashboard), `src/shared` (session types and constants),
`src/desktop` (a thin Electron shell that starts the server and opens the dashboard; no features
live there, so the dashboard also runs in a normal browser for development and tests). The page
being analysed always opens in the user's installed Chrome, never in the Electron window.

## Layout (inspired by Wireshark)
- A live list of what was captured, the decoded fields of the selected item, and its raw source.
- Selecting a decoded field highlights the raw line it came from.
- A saved session works like a capture file: open it later and everything is there.

## Tabs
1. **Overview**: player library, DRM in use or not, protocol; the ladder as a table (resolution,
   frame rate, declared bitrate, codecs); audio groups; per playlist: segment format, target
   duration, segment count, live window, live or on-demand, PROGRAM-DATE-TIME present or not;
   raw text of the manifest and playlists.
2. **Segments and timing**: GOP length and frame types; keyframe at segment start; keyframes
   aligned across rungs; real peak and average bitrate against declared; real resolution and frame
   rate against the manifest; EXTINF against real duration; PROGRAM-DATE-TIME against media
   timestamps (drift) and against the wall clock (distance behind live); sequence and timestamp
   gaps; discontinuities; stalled playlist; the cut-last-audio-frame check (fMP4 audio whose last
   frame duration is shortened, which makes Chromium treat the next segment as a break).
3. **Network**: one row per segment: name, rung, size, time to first byte, download time, speed
   against real time, server address, HTTP status, CDN and location with the header it came from,
   cache hit / miss / unknown; per server, packet-level round-trip time and retransmits when
   capture is available; a chart of timing and rung over time.
4. **Player**: rung playing, every quality switch, buffer ahead, stalls and their length, dropped
   and total frames, startup time.

Across all tabs:
- **Rule engine**: every check has a name, threshold, severity and a plain-language explanation
  of the viewer impact and usual causes. Findings show on their tab and in one combined list.
- **Saved sessions**: a run is stored locally and reopens later, offline.

## Acceptance criteria
- [ ] 1. Starting the app opens the dashboard in its own window with a field to paste a URL.
- [ ] 2. Given a page playing an HLS stream, the analyzer's Chrome window opens it and the
      dashboard shows the master manifest URL within 30 s of playback starting.
- [ ] 3. Overview shows the ladder table, audio groups and the per-playlist facts listed above.
- [ ] 4. The raw text of the manifest and of any playlist can be viewed.
- [ ] 5. Network gains one row per segment as it is fetched, with the columns listed above.
- [ ] 6. Each row names the CDN and location when a recognised header or server name carries it,
      shows which header, and shows "unknown" otherwise.
- [ ] 7. Each row shows cache hit, miss or unknown.
- [ ] 8. With tshark and permission present and delivery over TCP, each server shows packet-level
      round-trip time and retransmits.
- [ ] 9. Without capture, or on HTTP/3, criteria 1-7 still pass and a banner says what is missing
      and why.
- [ ] 10. A chart shows per-segment timing and rung over time.
- [ ] 11. A page needing a login works after the user logs in once in the analyzer's Chrome
      window; the login survives a restart.
- [ ] 12. For a fixture with a known GOP, Segments reports that GOP length and flags a variant
      whose segment does not start on a keyframe.
- [ ] 13. For a fixture whose rungs have misaligned keyframes, a finding names the rungs.
- [ ] 14. For a fixture with a shifted PROGRAM-DATE-TIME, the drift is reported within 100 ms.
- [ ] 15. For a fixture with a cut last audio frame, the audio-gap finding fires.
- [ ] 16. Player shows the current rung, logs a forced quality switch, and records a forced stall
      with its length.
- [ ] 17. Every finding shows its check name, measured value, threshold and explanation.
- [ ] 18. A saved session reopens with all four tabs populated while offline.
- [ ] 19. Segment media is capped, kept only in the session folder, and never reassembled.

## Build order
Reordered on 8 Dec 2026: the owner wants a capture tool as informative as Wireshark, so recorded data
comes before presentation.

Built, on local fixtures, waiting for the owner's checkpoint:
- Capture engine, session format, Electron window.
- Requests: one row per stream request with timing, server, CDN, cache, what each segment really
  holds, a display filter, decoded details and raw text or first bytes. First checks.
- Ladder: declared against measured values per rung, joint or separate audio.
- Player: buffer, picture height, download speed, first byte, dropped frames, stalls.
- Failures and DRM: failed requests, video element, Chrome's media log, refused licences.

Also built since: timing checks (program date time drift and distance behind live, gaps and overlaps,
segments skipped between reloads, stalled playlists, keyframes across rungs, the cut last audio frame)
and reopening saved sessions.

Also built since: manifest addresses are followed like a player (every playlist load and every new
segment of every rung is recorded), extra request headers such as a Referer, a Servers tab, paging, and
long sessions that keep playlist texts in the engine and send summaries.

Still to build:
1. Packet capture: written and unit-tested, not yet run live. The Mac needs Wireshark's ChmodBPF
   permission first.
2. Installer, signing and a new-version notice (last, on the owner's word). An unsigned build works.

Known limits: DASH manifests are not decoded; HTTP/3 traffic cannot be measured from packets.

## Not yet decided
- Whether ffprobe is bundled or downloaded on first use (step 2).

## Checked on 8 Dec 2026
- HTTP/3 round-trip time: RFC 9312 section 3.8 says an observer can estimate it once per
  connection from the handshake; ongoing values need the optional spin bit at both ends.
- CDN location: Cloudflare documents `Cf-Ray` (data centre code), Fastly `X-Served-By` (cache
  server identity), CloudFront a `cdn-pop` server timing metric. Others are not confirmed yet.
- CDN name (10 Dec 2026): the server's ASN comes from an offline iptoasn database; the network's own PeeringDB
  entry (only the ASN is sent, answers cached a month) names it when its type is Content. Content also covers big
  streaming and cloud companies, so the ASN stays the evidence; headers are the fallback when neither names it.
- Matching a captured connection to a request: in a localhost HTTP/1.1 test, the DevTools
  `connectionId` equalled the socket id in Chrome's net log, which gives the local port. HTTP/2
  is untested; it shares one connection between requests, so its numbers are per connection.
