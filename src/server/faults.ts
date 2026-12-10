import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { BrowserContext, Request, Route } from 'playwright-core';
import { ANY_RUNG, describeFault, FaultAction, isActive, matches, type ActiveFault, type FaultRule } from '../shared/faults.ts';
import type { Recorder } from './recorder.ts';

export type FaultInjector = { add: (rule: FaultRule) => Promise<ActiveFault>; remove: (id: string) => Promise<boolean> };
const ALL = '**/*';
const PLAYLIST_TYPE = 'application/vnd.apple.mpegurl';

/**
 * Changes the page's own requests as the rules say, through Playwright's request interception: no proxy. Interception is
 * on only while a rule is active, since it turns Chrome's cache off. Bodies are held only in memory, for the one answer.
 */
export function faultInjector(context: BrowserContext, recorder: Recorder): FaultInjector {
  const rules: ActiveFault[] = [];
  /** Per rule and stalled playlist address: the text it keeps serving. */
  const frozen = new Map<string, string>();
  let routed = false;
  const now = () => Date.now() - Date.parse(recorder.session.startedAt);

  const sync = async () => {
    // Rules that ran out of time say so, for the dashboard.
    const expired = rules.filter((r) => r.endedAt === undefined && !isActive(r, now()));
    expired.forEach((r) => (r.endedAt = r.until ?? now()));
    if (expired.length) recorder.faultsChanged();
    const wanted = !recorder.ended && rules.some((r) => isActive(r, now()));
    if (wanted === routed) return;
    routed = wanted;
    await (wanted ? context.route(ALL, handle) : context.unroute(ALL, handle)).catch(() => {});
  };

  async function handle(route: Route, request: Request): Promise<void> {
    // A playlist still being read says what this request is: an init segment looks like any other file before.
    await recorder.settled();
    const url = request.url();
    const range = request.headers().range;
    const role = recorder.roleOf(url, request.method(), range);
    const at = now();
    const rule = role ? rules.find((r) => r.role === role && matches(r, { role, rung: r.target === ANY_RUNG ? '' : recorder.rungOf(url, range), sequence: recorder.listed(url, range)?.sequence, url }, at)) : undefined;
    if (!rule || !role) {
      await route.fallback();
      return void sync();
    }
    const key = `${rule.id} ${url}`;
    const stale = rule.action === FaultAction.StallPlaylist ? (frozen.get(key) ?? recorder.playlistText(url)) : undefined;
    if (rule.action === FaultAction.StallPlaylist) {
      // Without a text to keep serving there is nothing to stall; the playlist passes untouched.
      if (stale === undefined) return route.fallback();
      frozen.set(key, stale);
      rule.until ??= at + (rule.stallS ?? 0) * 1000;
    }
    rule.used++;
    recorder.addInjectedFault({ at, ruleId: rule.id, what: describeFault(rule), url, range, role: rule.role, rung: recorder.rungOf(url, range), sequence: recorder.listed(url, range)?.sequence });
    if (!isActive(rule, at)) rule.endedAt = at;
    recorder.faultsChanged();
    try {
      await act(route, rule, stale);
    } catch {
      // The page closed, or the rule was removed mid-delay and Chrome already let the request through.
    }
    // Only once answered: taking the route away first would let this very request through.
    void sync();
  }

  return {
    add: async (fields) => {
      const at = now();
      const rule: ActiveFault = { ...fields, id: randomUUID(), addedAt: at, used: 0, until: fields.durationS ? at + fields.durationS * 1000 : undefined };
      rules.push(rule);
      recorder.addFaultRule(rule);
      await sync();
      return rule;
    },
    remove: async (id) => {
      const rule = rules.find((r) => r.id === id);
      if (!rule) return false;
      rule.endedAt ??= now();
      recorder.faultsChanged();
      await sync();
      return true;
    },
  };
}

async function act(route: Route, rule: ActiveFault, stale: string | undefined): Promise<void> {
  switch (rule.action) {
    case FaultAction.Status:
      return route.fulfill({ status: rule.status, contentType: 'text/plain', body: '' });
    case FaultAction.Delay:
      await setTimeout(rule.delayMs ?? 0);
      return route.fallback();
    case FaultAction.Abort:
      return route.abort(rule.abort);
    case FaultAction.StallPlaylist:
      return route.fulfill({ status: 200, contentType: PLAYLIST_TYPE, body: stale });
    case FaultAction.Truncate: {
      const response = await route.fetch();
      const body = (await response.body()).subarray(0, rule.bytes ?? 0);
      // The body is already decoded, so its encoding no longer applies.
      const headers = Object.fromEntries(Object.entries(response.headers()).filter(([name]) => name !== 'content-encoding'));
      return route.fulfill({ response, body, headers: { ...headers, 'content-length': String(body.length) } });
    }
    default: {
      const unexpected: never = rule.action;
      void unexpected;
    }
  }
}
