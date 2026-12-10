# Roadmap: after the first release

The full product covers eight areas. The first release (see SPEC.md) covers the core of four.

| Area | Later work |
|---|---|
| Manifest and ladder | Spec-violation checks, low-latency HLS (parts, hints), DASH timelines, DRM systems and key IDs, ad markers (SCTE-35, date ranges), multi-CDN steering, ladder review (gaps, mixed frame rates) |
| Segment internals | Audio/video sync offset, captions, HDR and colour data, container-level inspection |
| Timing and latency | Playlist update rhythm and jitter, segment availability against listing, clock skew |
| Delivery and network | Cache age, CDN switches mid-stream, network throttling to test how the player adapts |
| Player behaviour | Player errors, player library settings |
| Picture and sound | Blur and blocking per rung, side-by-side frames across rungs, black or frozen frames, silence, scoring against a reference when one exists |
| Source forensics | Encoder fingerprint and settings, signs of a re-encode, real detail against stated resolution, filler-content detection |
| Workflow | Compare two sessions, long-run monitoring with alerts, a shareable report, headless mode for CI |

Ideas not yet placed: pushing a known test stream and scoring the output against it; an
assistant skill that drives the analyzer and explains a session.

## Phase 2 (owner, 10 Dec 2026)
- DASH: MPD parsing, SegmentTemplate/Timeline, period and representation views, DASH-IF conformance checks,
  and every HLS-only check given its DASH counterpart. HLS stays the only analysed format until then; DASH
  manifests are recognised and say so.
- Picture and sound checks: black screen, frozen picture, silence, and relative quality per rung (blockiness,
  blur, a score against the top rung), from frames decoded in memory with only the scores kept.
- The same segment from another edge or from the origin, compared by status, headers, timing and a hash.
- Encoder fingerprint: encoder settings written into the stream, profile and level, rungs encoded differently.
- An MCP / assistant integration that reads a session's evidence and explains it, never adding verdicts.
- Real packet loss: Chrome's network emulation cannot drop TCP packets (its packet-loss setting is WebRTC only),
  so the "Unstable mobile line" limit moves bandwidth and delay every second instead. True loss would need the
  macOS traffic shaper (dnctl/pfctl), with the Mac password each time; left out on purpose for now.
