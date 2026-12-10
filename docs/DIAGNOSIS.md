# Root-cause analysis: automatic fault isolation (owner, 10 Dec 2026)

BitDog's most valuable feature. Not "playback failed", but "the failure most likely comes from the CDN, not
the player; here is the evidence", or "the CDN delivered the segment, the player received it but could not
append it to the media buffer: a client-side playback issue".

A deterministic evidence engine, not a chatbot guessing from logs:
**detection → correlation → isolation → explanation → recommended action.** Plain-English wording can be
layered on top later; the verdicts come from rules over evidence.

## Rules for the engine
- Correlate layers; never classify from an HTTP status alone (a 403 can be an expired signed URL; a 500 at
  the edge can be an origin error passed through).
- Every verdict is a hypothesis with its evidence, each item one click from the request, segment, browser
  event or timeline marker behind it. Competing hypotheses are shown side by side.
- Confidence is the strength of the evidence (strong / moderate / weak), never a probability, until it is
  validated against labelled incidents.
- One Mac sees one route, one edge, one client. BitDog says "on this route" and never claims a global fault
  or that other viewers are affected. Wi-Fi congestion, ISP routing and CDN peering stay competing
  hypotheses unless packet evidence separates them.
- Independent of any player library. Browser-native observation (Chrome DevTools Protocol, the video
  element, Media Source Extensions) is the base; adapters for hls.js, Shaka and others are optional, and the
  UI marks which evidence came from an adapter.

## The five layers, and what BitDog observes in each
| Layer | Evidence | BitDog today | Gap |
|---|---|---|---|
| Stream origin: encoder, packager, origin playlists, segments | playlist contents, sequence progression, durations, PDT, discontinuities, timestamp gaps, declared vs actual codec/resolution/bitrate/fps, missing tracks, keyframe alignment | parsers, timing checks, spec checks, decoded segments, Ladder | wording as a layer verdict |
| CDN delivery: edge, cache, routing, HTTP | TTFB, download time, throughput, status, response headers, CDN and edge, server IP, cache HIT/MISS/BYPASS, HTTP version, connection reuse, ranges | all captured per request (Chrome timing, cdn.ts, packets) | baselines per rung (normal vs now), HIT vs MISS comparison, edge-vs-origin error hints from headers and error bodies |
| Client network: DNS, TCP, TLS, throughput, packets | DNS/connect/TLS times, timeouts, resets, speed swings, network changes | Chrome timing, tshark RTT/retransmits/loss per server | other requests struggling too; network change events |
| Player and browser: player, MSE, demuxer, decoder, rendering | video events, readyState/networkState, buffered/seekable/currentTime, waiting/stalled/error, MSE append failures, decoder errors, dropped frames, buffer starvation, DRM licence failures | video events, samples, Chrome media log, DRM key/licence failures, stalls with causes | MSE instrumentation (appendBuffer errors, QuotaExceeded, updateend), readyState/networkState/seekable in samples, optional hls.js adapter |
| Diagnosis engine | correlate, isolate, explain, recommend | issues, timing findings, spec checks, stall causes (separate) | one engine joining them into ranked hypotheses per layer |

## Decision matrix (hypotheses, not verdicts)
| Observation | Suspect |
|---|---|
| Manifest returns 403 | authentication, CDN policy or origin (or an expired signed URL) |
| Manifest stops advancing | origin, packager or live pipeline |
| Segments return 5xx | CDN or origin (headers decide which is likelier) |
| High TTFB across requests | CDN, origin or routing |
| Low throughput with normal TTFB | network or delivery |
| Cache MISS slow, HIT fast | origin fetch or cache behaviour |
| Segment has invalid timestamps | encoder / packager |
| Segments download fine but MSE append fails | player / browser |
| Append succeeds but the decoder fails | codec / media compatibility |
| Licence request fails | DRM / authentication |
| Buffer falls despite healthy downloads | player / buffering logic |
| Buffer healthy but frames stop rendering | decoder / GPU / rendering |
| Only one rendition malformed | encoding ladder / packager |

## Diagnosis panel
Continuously updated: the issue in one line; per layer a suspicion (high / low) with its evidence;
"not a player issue" / "not a client issue" with the evidence that clears each; a recommended
investigation (for example: inspect CDN edge logs and origin-fetch errors for these requests; compare
cache HIT and MISS). The session overview pairs it with one shared timeline whose markers (CDN errors,
rebuffering, decoder errors) jump to their evidence.

## Priorities
| | Capability |
|---|---|
| P0 | network request correlation and HTTP failures; HLS/DASH manifest and segment validation; video element and browser media errors |
| P1 | buffer starvation vs throughput; CDN response and cache diagnostics; segment timestamp / GOP analysis |
| P2 | cross-rendition and encoding diagnosis; DRM failure diagnosis |
| P3 | comparing sessions across ISPs, places and devices (the only way to argue a fault is wider than one route) |
