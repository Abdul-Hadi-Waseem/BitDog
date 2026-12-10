import { Severity } from '../shared/issues.ts';

/** Bumped when the --json output changes in a way that breaks a reader. Documented in docs/CLI.md. */
export const CLI_SCHEMA = 1;

export const Command = { Check: 'check', Diff: 'diff', Report: 'report', Bundle: 'bundle', Import: 'import' } as const;
export type Command = (typeof Command)[keyof typeof Command];

/** 0: nothing at or above --fail-on (check) or no difference (diff). 1: findings or differences. 2: could not run. */
export const ExitCode = { Clean: 0, Findings: 1, CouldNotRun: 2 } as const;
export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

export const DEFAULT_DURATION_S = 60;
/** The severities --fail-on takes: info findings never fail a check. */
export const FAIL_ON = [Severity.Error, Severity.Warning] as const;

export const USAGE = `Usage:
  bitdog check <manifest-url> [--duration 60] [--header 'Name: value']... [--json] [--fail-on error|warning] [--save] [--packets]
  bitdog diff <saved-id-a> <saved-id-b> [--json]
  bitdog report <saved-id> > report.html
  bitdog bundle <saved-id> [--include-packets] [--hide-ips] [-o file.bitdog]   (or > file.bitdog)
  bitdog import <file.bitdog> [--json]

Exit codes: 0 clean, 1 findings at or above --fail-on (check) or differences (diff), 2 could not run.`;
