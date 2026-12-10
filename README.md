# BitDog

A desktop app for live-stream engineers, in the spirit of Wireshark. Paste the address of a page with a
video player. BitDog opens it in its own Chrome window, where you can log in or press play, and
captures what the stream really does: every playlist and segment request, what each segment holds,
what the player is doing, and what goes wrong. Each problem is flagged and explained.

It runs on your own Mac. Nothing is sent anywhere.

**Status: in development, macOS only, not released.**

## What it shows

- **Summary line:** live or on-demand, the ladder, whether audio is joint with the video or
  separate, whether DRM is in use and which system, the player library, buffer and dropped frames.
- **Requests:** one row per manifest, playlist, init segment, segment, key or licence request, as it
  happens, with:
  - **request:** status, size, time to first byte, download time and speed against real time
  - **contents:** the bitrate, picture size, frame rate and GOP read from the segment itself
  - **delivery:** cache result, CDN and location, protocol and server
  - **filtering:** a display filter, such as `type:segment status:>=400`, `ttfb:>500` or `cache:miss`
  - **details:** select a row for decoded details beside the raw playlist text or the first bytes of
    the segment
- **Ladder:** what each rung declares in the manifest beside what its segments really contain.
  BitDog decodes one segment of every rung the player skips, so rungs can be compared.
- **Timing:**
  - program date time drifting from the media's own clock, and how far the stream runs behind live
  - gaps and overlaps between segments
  - segments that left the live window between reloads, and playlists that stopped advancing
  - keyframes not aligned across rungs
  - a cut last audio frame, which makes Chromium freeze the video
- **Player:** buffer ahead, the picture height playing, download speed and first byte per segment,
  and dropped frames, on one time axis.
- **Failures:** failed requests, video element errors, errors from Chrome's own media log and
  licences the DRM module refused, each with what the viewer notices and the usual causes.
- **Saved sessions:** every capture is saved on your Mac and can be reopened later, offline.

## Limits

- **DRM streams:** BitDog shows the playlists, timing, delivery and player numbers. It can't read
  what's inside encrypted segments.
- **Logins and bot checks:** pages behind a login work after you log in once in BitDog's Chrome
  window. Pages with bot checks may refuse automation.
- **Dropped frames:** Chrome counts them, so they depend on how busy your machine is.
- **Times:** every time comes from Chrome's network timing. Round-trip time and retransmits per
  server need a packet capture, which is not built yet. The Requests view says so.
- **Supported formats:** HLS is decoded in full. DASH is detected and its requests are listed, but
  its manifest is not decoded yet.
- **Not a downloader:** BitDog keeps the first bytes of each segment for inspection, never a
  playable copy.

## Run it from source

You need Node 24, Google Chrome, and ffmpeg for the tests.

```
npm install
npm start
```

Other commands:

| Command | What it does |
| --- | --- |
| `npm test` | Builds, then runs every test against local test streams. No test touches a real site. |
| `npm run typecheck` | Checks the types. |
| `npm run lint` | Checks the code style. |
| `npm run package` | Builds an unsigned app and disk image in `release/`. |

To open an unsigned build, right-click the app and choose Open. Signing needs an Apple Developer
account.

- What the first release contains: [docs/SPEC.md](docs/SPEC.md)
- What comes after: [docs/ROADMAP.md](docs/ROADMAP.md)
