# BitDog — Product & Design Guide

**Positioning:** A local-first stream engineering workstation for capturing, inspecting, diagnosing and documenting real playback behavior.

**Product promise:** Paste a webpage URL, open it in an isolated browser, play the stream, and get an evidence-backed explanation of what happened across the source, CDN, client network, browser, player and DRM pipeline.

> BitDog should feel like Wireshark designed for modern streaming engineers: forensic depth, fast navigation, clear evidence and polished macOS ergonomics.

---

## 0. Positioning, and what Chrome already does (decided 10 Dec 2026)

BitDog does not replace Chrome DevTools; it uses Chrome's own network and media data and adds what a browser cannot
know: that these requests are a stream. It reads the playlists, decodes every segment on every rung including the
ones the player skipped, lines up network, media timestamps and player events on one clock, and says which layer
most likely failed on this route, with the evidence one click away. It keeps metadata, not video, and never claims a
global fault from one Mac. If you only need a waterfall, use DevTools.

So the request table, timing breakdown, raw view, filter, column chooser and throttling are plumbing, not the
headline; the Chrome media log feeds the diagnosis rather than competing with DevTools' Media panel. Not built:
request replay and a response-body viewer (generic HTTP tooling that drifts towards a downloader), replaying a
captured session (it would need the video itself), and a packet list inside BitDog (Wireshark does it: BitDog
exports a headers-only capture instead). Packet data stays evidence for the diagnosis and the Connections view.

## 1. Product principles

1. **Evidence before conclusions.** Every alert and diagnosis links to the exact request, playlist entry, segment, browser event or media sample that supports it.
2. **Correlate everything.** Network requests, media timestamps, player events, buffer changes and errors share one session clock and can be inspected together.
3. **Explain impact.** Translate technical faults into viewer symptoms: buffering, black screen, audio-only playback, quality drops, delayed live playback or playback failure.
4. **Show uncertainty honestly.** Distinguish observed facts from inferred causes. Use confidence labels only when backed by explainable evidence; do not present heuristic scores as calibrated probabilities.
5. **Local-first by default.** Captures, logs, manifests and reports stay on the Mac unless the user explicitly exports or shares them.
6. **Progressive depth.** The overview is readable at a glance; deeper screens expose raw headers, bytes, timestamps, codec data and browser internals.
7. **Player-agnostic foundation.** Browser-level capture is the baseline. Player-specific adapters enrich the experience but must not be required for core functionality.

## 2. Information architecture

### Capture
- **Overview** — session health, current playback state, key metrics, timeline and active diagnosis.
- **Browser** — controlled Chrome window, navigation, detected player and browser environment.
- **Requests** — searchable HTTP request table, waterfall and request/response inspector.
- **Playlists** — raw and parsed HLS/DASH manifests, refresh history and rendition relationships.
- **Segments** — media structure, codec, tracks, bitrate, timestamps, GOP and keyframe inspection.
- **Player** — video element state, player events, buffer, ABR decisions, MSE and decoder observations.

### Analyze
- **Diagnostics** — correlated fault isolation across source, CDN, network, player, decoder and DRM.
- **Ladder** — declared-versus-measured rendition comparison and cross-rendition alignment.
- **Timing & Sync** — segment continuity, PDT/media-clock drift, live edge, audio/video sync and window movement.
- **DRM Inspector** — EME lifecycle, key-system detection, license request/response metadata and key status.
- **Network** — DNS, connection, TLS, protocol, throughput, resets and route-related evidence where observable.

### Investigate
- **Failures** — incident list with severity, evidence, viewer impact and likely causes.
- **Sessions** — local capture library and offline reopening.
- **Compare Sessions** — compare networks, browsers, deployments, CDN behavior and encoding configurations.
- **Reports** — exportable technical and executive summaries.

### Configure
- **Settings** — appearance, browser, privacy, storage, export and capture defaults.
- Not now (trimmed 10 Dec 2026, see §0): Capture Profiles, Command Palette, Storage Explorer. Stream Diff is covered by
  session compare and the Changes view.

## 3. Screen-by-screen product requirements

### 3.1 Launch / New Capture
The first-run experience should be simple: a large webpage URL field and an **Open in BitDog** action. Detect HLS/DASH automatically after the page loads. Offer recent sessions and capture profiles without making advanced configuration mandatory.

Useful controls:
- Webpage URL and validation.
- Open, pause and stop capture.
- Auto-detect, HLS and DASH hints (not hard requirements).
- Optional capture duration and storage ceiling.
- Profile selection and advanced capture options.
- Clear indication that the browser is isolated and capture is local.

### 3.2 Overview / Command Center
Answer **“Is this stream healthy, and what should I inspect?”** at a glance.

Show:
- Live/VOD, protocol, player/library when identified, current rendition and DRM system.
- Buffer ahead, live latency, dropped frames and current playback state.
- Synchronized buffer/download/player timeline.
- Recent requests and recent incidents.
- Persistent diagnosis panel with evidence links.
- A compact session health summary, never a mystery score without explanation.

### 3.3 Browser / Player Environment
Provide the controlled browser experience and expose relevant environment details:
- Browser version, OS, viewport and relevant media capabilities.
- Detected video elements and player libraries.
- Media source discovery and navigation state.
- Console and browser event access.
- Network capture state and request-header inspection.
- Cookies and authorization values masked by default.

### 3.4 Requests Explorer
This is one of the four signature workspaces. Use a dense, customizable table with a resizable details pane.

Suggested columns: time, resource type, status, URL/host, transferred size, TTFB, total duration, throughput, cache result, CDN/edge and initiator. Add a waterfall and filters such as:

```text
type:segment status:>=400
ttfb:>500
cache:miss
cdn:akamai
size:>2mb
```

Features: saved filters, URL search, grouping, failed-only view, HAR export, raw headers, timing breakdown and links to related playlist/segment/player events.

### 3.5 Media Inspector
Split into **Playlist** and **Segment** views.

Playlist inspection:
- Raw M3U8/MPD and parsed representation side by side.
- Master-to-media playlist relationships.
- Media sequence, target duration, EXTINF, PDT, discontinuities and refresh history.
- Missing or skipped sequence detection and playlist advancement.

Segment inspection:
- Container and codec, tracks, dimensions, frame rate and measured bitrate.
- PTS/DTS, duration, keyframes and GOP.
- Audio sample/frame metadata where supported.
- Raw bytes/hex preview and parser warnings.
- Links back to the playlist entry and HTTP request.

### 3.6 Bitrate Ladder Analyzer
For every rendition, compare manifest-declared values with measurements from actual media. Show resolution, average/peak bitrate, frame rate, codec, audio association, GOP and keyframe alignment. Highlight missing, malformed or anomalous rungs. Decode representative segments from rungs the player did not select, while clearly labeling sample coverage.

### 3.7 Timing & Synchronization
Use a synchronized, zoomable timeline with tracks for video segments, audio segments, playlist reloads, buffer, playback position, PDT and detected anomalies. Detect gaps, overlaps, drift, discontinuities, stale playlists, segments leaving the live window and cross-rendition keyframe misalignment. Every marker should open the relevant evidence.

### 3.8 Player Diagnostics
Show player/library identification when possible, video element state, current time, readyState, networkState, buffered/seekable ranges, playback rate, resolution, dropped frames and event history. Add optional adapters for hls.js, Shaka Player and other libraries. Capture MSE SourceBuffer operations, append failures, buffer eviction, ABR decisions and recovery attempts where observable.

### 3.9 Network Diagnostics
Keep this distinct from the Requests table. Requests explain individual HTTP transactions; Network explains the conditions affecting delivery. Show DNS lookup, connection establishment, TLS, protocol, connection reuse, throughput, timeouts, resets, network changes and edge IP/location when available. Label measurements that browser APIs cannot reliably expose. Avoid claiming that a single client capture proves a global CDN or ISP outage.

### 3.10 DRM Inspector
Show detected key system, encrypted-media events, initialization data/PSSH metadata where accessible, license request timeline, response status, EME lifecycle, key status and expiration. Distinguish endpoint errors, authentication/entitlement failures, unsupported key systems, CDM/browser failures and configuration issues. Never expose or persist content keys or license secrets. Redact authorization headers and tokens by default.

### 3.11 Failures & Root Cause Diagnostics
Treat each issue as an incident, not just a log line. Every incident should include:
- Severity and affected time range.
- Observed facts versus inferred cause.
- Viewer-visible symptom.
- Suspected layer and alternative hypotheses.
- Supporting and contradicting evidence.
- Related requests, segments, playlists and player events.
- Recommended next investigation.

Fault domains: source/encoder/packager, CDN/origin, client network, browser/player, decoder/rendering and DRM/authentication.

**Explain (opt-in assistant).** The header's Explain button sends BitDog's own findings on the open session to an
OpenAI-compatible chat model, which words them plainly; it never adds a verdict. Defaults: MiniMax,
`https://api.minimax.io/v1` (mainland China `https://api.minimax.cn/v1`), model `MiniMax-M4`; any OpenAI-compatible
endpoint works.
- Off until a key is set. In the app the key is encrypted with Electron `safeStorage` (macOS Keychain) and only the
  ciphertext is written to the data folder (`explain-key.bin`); the dashboard only sees "key set". `npm run dev:server`
  has no keychain and reads `BITDOG_EXPLAIN_KEY` instead. The key goes only over https (plain http only to this Mac),
  and changing the provider's host without a new key clears it, so a key never reaches another host.
- Sent: a fixed system prompt (explain only from the evidence, cite request numbers, say "not enough evidence") and
  one JSON message: diagnosis incidents, answers, what was checked, QoE and the ladder, passed through the evidence
  bundle redaction (query and path tokens hashed, IPs hidden, `data:` keys stripped), at most 40,000 characters,
  trimmed by whole items so it stays valid JSON. No frames, bodies, headers or page address. The panel shows both
  messages, open before the first send to a provider; a send names that payload and gets exactly it (a live capture's
  newer evidence needs Refresh evidence first).

### 3.12 Sessions, Comparison & Reports
Save captures locally with metadata and searchable tags. Reopen sessions offline without implying that offline replay recreates original network conditions. Compare sessions across ISPs, browsers, devices, CDN configurations and deployments. Generate reports containing an executive summary, environment, timeline, request evidence, segment findings, player logs, diagnosis and recommended actions.

## 4. Additional high-value workspaces

- **Incident Bookmarks:** pin important moments and add engineer annotations.
- **Evidence Bundle:** export a self-contained, redacted session package for another engineer to inspect.

## 5. Visual design system

### Direction
Premium macOS developer-tool aesthetic: the information density of Wireshark, restraint of Linear, keyboard-first speed of Raycast and native-feeling macOS window behavior.

### Suggested palette

| Token | Value | Use |
|---|---|---|
| App background | `#0B0D10` | Main canvas |
| Sidebar | `#11151A` | Navigation |
| Panel | `#151A20` | Cards and inspectors |
| Border | `#252C34` | Dividers and outlines |
| Primary accent | `#20E879` | Active capture, healthy state, focus |
| Secondary accent | `#55A9FF` | Network and informational data |
| Text | `#E8EDF2` | Primary text |
| Muted text | `#89939F` | Secondary metadata |
| Error | `#F05B63` | Failures |
| Warning | `#F2B84B` | Warnings |

Use green sparingly. It should indicate a meaningful active or healthy state, not decorate every surface. Pair colors with labels/icons so status is never conveyed by color alone. Provide a deliberate light theme as well as dark graphite.

### Typography and density
- UI: SF Pro or Inter.
- Technical values: SF Mono or JetBrains Mono.
- Tabular numerals for bitrate, timing and size.
- Compact tables with adjustable row density and column visibility.
- Resizable split panes and a persistent contextual inspector.
- Keyboard shortcuts and a global command palette.
- Subtle live-state animation; avoid distracting pulsing dashboards.

## 6. Root-cause engine: how to make diagnoses trustworthy

Use a deterministic evidence pipeline first; optionally use AI to explain findings in plain language after the evidence graph has been built.

### Observation layers
1. **Source / packaging:** playlist progression, segment presence, media timestamps, codec, GOP and track structure.
2. **CDN / origin delivery:** HTTP status, TTFB, transfer duration, cache headers, edge identifiers, response body and request IDs.
3. **Client network:** DNS, connection/TLS timing, throughput, resets, timeouts and network changes.
4. **Player / browser:** video element events, buffer ranges, MSE append operations, player errors, decoder and rendering signals.
5. **DRM / entitlement:** EME lifecycle, license request outcomes, key status and authorization failures.

### Example reasoning patterns
- **Likely source/packager:** requests succeed, but media samples contain malformed timestamps, missing tracks or discontinuities.
- **Likely CDN/origin path:** repeated segment failures or delivery anomalies correlate with stalls; inspect edge response and origin-fetch evidence before blaming the CDN itself.
- **Likely client network:** delivery degrades across multiple hosts or requests and connection timing/throughput supports a local route problem.
- **Likely player/MSE:** valid media arrives in time, but append operations fail or player state does not advance.
- **Likely decoder/rendering:** data is appended but decode/render metrics fail or frames stop advancing.
- **Likely DRM:** license exchange or key-status events fail before protected playback can proceed.

### Confidence model
Keep a traceable evidence graph. Explain why evidence increases or decreases suspicion for each layer. Separate **observed**, **inferred** and **unknown**. A single HTTP 500 does not prove the CDN is at fault; it may be an origin response forwarded by the edge. A single Mac capture cannot prove a global outage. Cross-session comparison provides stronger corroboration.

## 7. Technical architecture recommendations

```text
BitDog Desktop
├── Browser Controller
│   └── Isolated Chrome + Chrome DevTools Protocol
├── Capture Engine
│   ├── Network request collector
│   ├── HLS/DASH playlist parsers
│   ├── Segment/media analyzer
│   ├── Player/browser event collector
│   └── EME/DRM event collector
├── Normalized Event Store
│   ├── Session clock and event correlation
│   ├── Request/segment/playlist relationships
│   └── Local session persistence
├── Analysis Engine
│   ├── Source/packaging rules
│   ├── CDN/network rules
│   ├── Player/decoder rules
│   └── DRM rules
├── Diagnostic Engine
│   ├── Evidence graph
│   ├── Competing hypotheses
│   ├── Confidence/explanation
│   └── Recommended investigation
└── UI
    ├── Overview and timelines
    ├── Requests and media inspectors
    ├── Diagnostics and reports
    └── Session library
```

Use CDP as the browser-level foundation. Player-specific adapters (hls.js, Shaka, etc.) should enrich observations but not be prerequisites. Treat Chrome's media internals as partially observable: expose what is available and clearly mark missing signals rather than inventing them.

## 8. Privacy and security requirements

The “Nothing is sent anywhere” promise must be technically true by default:
- No telemetry, crash uploads, analytics or remote AI calls by default (Explain sends only when the user sets a key and presses it; §3.11).
- Local-only capture and analysis.
- Explicit user action for exports and sharing.
- Redact cookies, bearer tokens, playback tickets, license payloads and personal identifiers.
- Do not store DRM content keys or secrets.
- Show exactly what an export contains before creating it.
- Provide retention controls and secure deletion guidance.
- Isolate browser profiles per session and make login persistence an explicit choice.
- Document any unavoidable network traffic generated by the visited webpage itself; BitDog's local-only promise concerns BitDog's own collection and processing, not the website's requests.

## 9. Development roadmap

### Phase 1 — Useful capture and inspection
- New Capture and isolated browser controller.
- Request collection and filtering.
- HLS/DASH playlist parsing.
- Segment metadata inspection.
- Player/video element events.
- Overview timeline.
- Local session persistence and offline reopening.

### Phase 2 — Streaming forensics
- Ladder declared-versus-actual analysis.
- Segment continuity and timing analysis.
- MSE and player adapters.
- DRM/EME diagnostics.
- Network timing and CDN response analysis.
- Incident list and evidence linking.

### Phase 3 — Differentiation
- Evidence-based root-cause analysis.
- Cross-session comparisons.
- Stream Diff.
- Reports and evidence bundles.
- Advanced capture profiles and command palette.
- More media formats and player adapters.

## 10. Product quality bar

Before calling BitDog outstanding, verify these workflows end to end:

1. Paste a webpage URL, log in, play a live stream and capture all relevant requests.
2. Select a segment and navigate to its playlist entry, raw response, media metadata and player timeline events.
3. Detect a stale playlist or missing segment and show the exact evidence.
4. Distinguish a failed delivery from a successful download followed by an MSE/player failure.
5. Compare declared and actual rendition metadata, including a rendition the player skipped.
6. Identify a DRM license failure without exposing secrets.
7. Save a session, quit the app, reopen it offline and inspect the evidence.
8. Compare healthy and failing sessions and generate a redacted report.
9. Verify that no BitDog telemetry or remote upload occurs without explicit consent.

## 11. What not to build

- Do not become a generic chart-heavy monitoring dashboard.
- Do not claim a CDN is globally broken from one client capture.
- Do not claim access to packet-level details that the browser does not expose.
- Do not make the product dependent on a specific player library.
- Do not hide raw evidence behind AI-generated summaries.
- Do not upload sessions to a cloud service by default.
- Do not make every advanced setting mandatory before capture can begin.

---

## Image reference gallery

The owner's design pack (kept outside the repo) contains the generated visual explorations. They are inspiration and layout direction, not production-ready specifications; text, metrics and some UI details in generated mockups may be illustrative.

1. `01-branding-primary-directions.png` — initial logo/brand direction.
2. `02-branding-alternative-directions.png` — alternate brand explorations.
3. `03-dashboard-and-branding-concept.png` — early dashboard and identity collage.
4. `04-diagnostic-dashboard-concept.png` — diagnosis and request-inspection direction.
5. `05-application-screens-overview.png` — broader application screen concepts.
6. `06-media-drm-network-comparison-concepts.png` — Media Inspector, DRM, Network and Session Comparison concepts.

**Recommended identity:** graphite dark UI, electric-green accent, geometric B/D mark for the app icon, and a dog mascot for marketing and documentation.
