# BitDog design (agreed with the owner, 10 Dec 2026)

**Evidence-first, not chart-first** (owner, 10 Dec 2026). Engineers arrive with questions: why did this
segment take 2 s, why is the player stuck at 720p, why does the manifest say 1080p but the segment differs,
why is the stream 20 s behind live, why did Chromium freeze although packets arrived. Every screen leads
with the answer in plain words and the evidence behind it (requests, findings, decoded fields, each one
click away); charts support, they never headline.

Dense and neutral like Wireshark, with its own identity: app name and mark, one accent colour, light or
dark following macOS. Information first: rows, numbers and charts, never decoration.

## Home (what opens first, and what "Home" returns to)
- BitDog name and mark.
- Analyze a stream: address field, header editor, Open stream.
- Recent sessions: when, address, length, health dot with failure and flag counts; one click reopens.
- Keep me signed in (owner, 10 Dec 2026): off by default, so each page opens in a clean Chrome profile that is
  deleted afterwards; on, pages open in the saved BitDog profile with its logins. Remembered between launches.
- Setup checklist inline, with the install buttons, so a new user sees what is missing at once.
- While a capture runs, a card leads back to it.

## Session workspace
- Slim header: Home, address, live indicator with elapsed time, Stop.
- Left sidebar: Monitor (default), Requests, Segments, Playlists, Ladder, Spec checks, Timing, Servers,
  Player, Failures. Counts beside each where they matter.

## Segments: every segment of every rung on one grid
- A row per rung, a column per media sequence number, coloured by issues, download share, first byte,
  cache or keyframe. Columns flag misaligned keyframes and discontinuities. A cell opens the segment.

## Playlists: every reload
- Per load: sequence range, segments, window, time since the last load, how long unchanged, CDN TTL
  (http-cache-semantics). Live playlists are flagged when stale (over 1.5× target unchanged) or cached
  for over half a target.

## Spec checks: Apple's HLS authoring rules
- MUST and SHOULD rules a capture can check, with Apple's item number, pass, fail or not measured yet.

## Monitor (default section): "is it healthy, and since when not?"
- Health tiles: Delivery, Playback, Timing, Ladder, each green, amber or red with the count behind it;
  a tile leads to its section.
- Charts on one time axis, one line per rung where it applies:
  download time as a share of segment length (100% means slower than real time), time to first byte,
  measured bitrate against declared, distance behind live, buffer and stalls, problems per interval.
- Issue feed: newest flagged requests, timing findings and failures.

## Player: what the viewer went through
- Viewer experience as Mux Data defines it: startup, manifest to first frame, watch time, rebuffer count,
  time, percentage and per minute, quality up- and downshifts, seeks with latency. From the video element's
  own events, for the video watched longest (ads and previews are separate elements).
- Stalls, newest first, each with the player's requests that explain it: failed, given up, or still
  downloading when it began. A cause opens that request.

## Screen briefs (owner, 10 Dec 2026)
- Requests, the heart of BitDog: dense, sortable, colour-coded status, first byte, throughput, CDN and
  cache; a request expands into the inspector.
- Ladder: each rung as a visual comparison of declared against actual, discrepancies highlighted.
- Timing: one shared time axis for segments, playlist reloads, PDT drift, buffer and live latency, with
  markers for gaps and overlaps.
- Player: a still frame of the page's own video (captured from Chrome once a second; never the stream
  itself) beside buffer, resolution changes, download speed and dropped frames.
- Failures: alerts by severity, each with what happened, what viewers experience, likely causes and the
  evidence behind them.

## Identity (owner, 10 Dec 2026)
- Logo: Option A, the husky in goggles with a green ECG line, wordmark "Bit" + green "Dog" (Manrope
  ExtraBold, SIL OFL 1.1, outlined). A purpose-built small husky mark for 16–32 px; the full head only
  from 64 px. Green #35E676 on dark (#0E9F4E for text on light).
- Green means brand, live, selected or focus only; healthy is shown with a ✓ and its own colour, so the
  two never read the same.
- Product reference: docs/PRODUCT.md (the owner's product and design guide).
