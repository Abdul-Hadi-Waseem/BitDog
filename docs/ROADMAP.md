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
