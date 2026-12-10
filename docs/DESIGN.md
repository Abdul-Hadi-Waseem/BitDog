# BitDog design (agreed with the owner, 10 Dec 2026)

Dense and neutral like Wireshark, with its own identity: app name and mark, one accent colour, light or
dark following macOS. Information first: rows, numbers and charts, never decoration.

## Home (what opens first, and what "Home" returns to)
- BitDog name and mark.
- Analyze a stream: address field, header editor, Open stream.
- Recent sessions: when, address, length, health dot with failure and flag counts; one click reopens.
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
