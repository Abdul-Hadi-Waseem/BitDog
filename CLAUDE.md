# BitDog: working rules

Read `docs/SPEC.md` (what to build) and `docs/ROADMAP.md` (what comes later) before any work.
If `docs/private/HANDOFF.md` exists, read it too: it holds local-only context and is not committed.

- Build one step of the SPEC build order, then stop for a checkpoint with the owner.
- Ask the owner before deciding anything under "Not yet decided" in the SPEC.
- No `git add`, commit or push unless the owner asks. Never add a Co-Authored-By trailer.
- Quality gates before calling a step done: type check, lint, tests, build. Say what was run.
- Generic only: no site-specific hosts, channel names, header defaults or ticket ids in code,
  tests, docs or fixtures.
- Browser automation uses local Playwright with the installed Chrome. No other browser tooling.
- It is a diagnosis tool, not a downloader: never write a playable copy of a stream.
- Tests use local fixtures only; none touches a real site.
- Hard rule: use established, maintained libraries instead of handwritten code. Hand-write only
  BitDog's own logic, or where no suitable library exists, and say what was checked.
- Least code that does the job. Named exports, no default exports. Constants in their own files.
- Detect the package manager from the lockfile once one exists; ask before choosing one.
