# BitDog CLI

Headless BitDog for scripts and CI: no Electron, no browser. It reads a manifest address the way the app's
manifest mode does, then prints what it found. It is a diagnosis tool, not a downloader: segments are read for
their facts and first bytes only, as in the app.

```
bitdog check <manifest-url> [--duration 60] [--header 'Name: value']... [--json] [--fail-on error|warning] [--save] [--packets]
bitdog diff <saved-id-a> <saved-id-b> [--json]
bitdog report <saved-id> > report.html
```

- `check` follows the manifest for `--duration` seconds (default 60), or until an on-demand stream has been read.
  Pages are not accepted: they need Chrome and the app. `--header` may be repeated. `--save` keeps the session
  with the app's saved sessions (so `diff` and `report` can use it); without it, nothing is left on disk.
  Packet capture is off unless `--packets` is given.
- `diff` compares two saved sessions (see "Session diff" below).
- `report` writes the same self-contained HTML page as the app's report.

Sessions are read from and saved to the app's data folder, or `BITDOG_DATA_DIR` when set.

## Exit codes

| Code | `check` | `diff` | `report` |
|---|---|---|---|
| 0 | nothing at or above `--fail-on` | no difference | written |
| 1 | findings at or above `--fail-on` (default `error`) | differences found | — |
| 2 | could not run: bad arguments, not a manifest address, manifest unreadable | a session is missing | session missing |

## `--json` (schema 1)

Every JSON answer has `schema` (bumped on breaking change) and `exitCode`. When the command cannot run:
`{ "schema": 1, "error": "<message>", "exitCode": 2 }`.

### check

```jsonc
{
  "schema": 1, "command": "check", "url": "…", "sessionId": "…", "saved": false, "status": "ended",
  "durationS": 60.1, "requests": 120, "failOn": "error",
  // Apple HLS authoring checks. severity: "error" for a failed MUST, "warning" for a failed SHOULD, null otherwise.
  "spec": [{ "level": "MUST", "source": "6.1", "rule": "…", "status": "pass|fail|not measured yet", "detail": "…", "severity": "error" }],
  // Checks across requests: cut audio frames, PDT drift, timestamp gaps, playlists that stop advancing, keyframe alignment.
  "timing": [{ "check": "…", "severity": "error|warning", "rung": "360p", "measured": "…", "expected": "…", "meaning": "…", "at": 4000, "requestNo": 12 }],
  // Per-request issues, counted by name, most frequent first; up to 20 request numbers each.
  "issues": [{ "name": "…", "severity": "error|warning", "count": 3, "example": "…", "expected": "…", "meaning": "…", "requests": [4, 9, 15] }],
  // Diagnosis hypotheses on this route: strength is evidence strength, never a probability.
  "incidents": [{ "id": "…", "rule": "…", "severity": "error|warning", "strength": "strong|moderate|weak", "layer": "origin|cdn|network|player|drm", "headline": "…", "symptom": "…", "next": "…", "requests": [10, 11] }],
  "counts": { "error": 7, "warning": 2 },
  "exitCode": 1
}
```

### diff

```jsonc
{
  "schema": 1, "command": "diff",
  "a": { "id": "…", "startedAt": "…", "url": "…" }, "b": { "id": "…", "startedAt": "…", "url": "…" },
  "alignedBy": "sequence|program date time|none", "alignedSegments": 40,
  // The earliest segment both captures fetched where status, edge, cache, size, resolution, frame rate or keyframes differ.
  "first": { "rung": "360p", "sequenceA": 12, "sequenceB": 12, "pdt": 1767225624000, "differences": [ /* Difference */ ] },
  // Most important first: delivery, diagnosis, viewer experience, ladder, media, edge and cache, playlist, timing, environment.
  "differences": [{ "area": "delivery", "what": "…", "a": "HTTP 200", "b": "HTTP 503", "why": "…", "evidence": { "a": [12], "b": [14] } }],
  "note": "Differences between these two captures …",
  "exitCode": 1
}
```

`evidence.a` and `evidence.b` are request numbers in each session. A difference says the two captures differ; it
never claims one caused another, and each capture is one machine's view of one route.

## Session diff

Segments are matched by rung name and media sequence. When the sequences do not line up (another packager, a
restart), they are matched by PROGRAM-DATE-TIME instead. Compared: the ladder (rungs, CODECS, BANDWIDTH) and each
rung's playlist (type, target duration, format, window); per aligned segment the response, edge server, CDN cache
result, size, resolution, frame rate and keyframes; median time to first byte and download time per rung; playlist
reload interval and timing checks present in one capture only; viewer experience (startup, rebuffering, quality
drops); diagnosis incidents raised in one capture only; and the environment (page or manifest, network limit,
extra headers, packet capture, player, session format). Whether the Chrome profile was kept signed in, and the
BitDog app version, are not recorded in sessions yet, so they are not compared.
