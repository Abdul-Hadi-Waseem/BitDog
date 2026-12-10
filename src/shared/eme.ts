import type { StreamRequest } from './capture.ts';
import { RequestRole } from './constants.ts';

/** Encrypted Media Extensions calls and events, as the page made and saw them. Prefixed so they never pass for MSE events. */
export const EmeEventKind = {
  Access: 'eme-access', AccessDenied: 'eme-access-denied', CreateKeys: 'eme-create-keys', SetKeys: 'eme-set-keys', SetKeysFailed: 'eme-set-keys-failed',
  Encrypted: 'eme-encrypted', CreateSession: 'eme-create-session', GenerateRequest: 'eme-generate-request', GenerateFailed: 'eme-generate-failed',
  Message: 'eme-message', Update: 'eme-update', UpdateFailed: 'eme-update-failed', KeyStatuses: 'eme-key-statuses', Expiration: 'eme-expiration', Close: 'eme-close',
} as const;
export type EmeEventKind = (typeof EmeEventKind)[keyof typeof EmeEventKind];

/**
 * One EME step. Never a payload: init data is reduced to the PSSH system IDs in it, a message or a licence to its size.
 * `at`: ms since the session started. `session`: numbers the MediaKeySession in its frame. `keys`: key ID in hex, not a secret.
 * `expiration`: ms since 1970, as the CDM states it.
 */
export type EmeEvent = {
  at: number; kind: EmeEventKind; session?: number; keySystem?: string; robustness?: string[]; sessionType?: string; initDataType?: string;
  systemIds?: string[]; messageType?: string; bytes?: number; error?: string; keys?: { id: string; status: string }[]; expiration?: number;
};

/** A licence exchange: the CDM's message, the page's update, and the licence request sent between them. */
export type LicenceRound = { session?: number; messageType?: string; requestedAt: number; answeredAt?: number; ok?: boolean; error?: string; request?: StreamRequest };
export type EmeSummary = {
  headline: string; keySystem?: string; robustness: string[]; sessionTypes: string[]; rounds: LicenceRound[];
  keys: { id: string; status: string }[]; expiration?: number;
};

const BAD_KEY = new Set(['expired', 'output-restricted', 'output-downscaled', 'internal-error', 'released']);
/** A licence request is sent after the message and answered before the update; a little slack for timer rounding. */
const SLACK_MS = 50;

/** Widevine robustness names map onto its security levels. */
function widevineLevel(robustness: string[]): string | undefined {
  if (robustness.some((r) => r.startsWith('HW_SECURE'))) return 'L1';
  return robustness.some((r) => r.startsWith('SW_SECURE')) ? 'L3' : undefined;
}

const failed = (r: StreamRequest) => r.error ?? ((r.status ?? 0) >= 400 ? `HTTP ${r.status}` : undefined);

/** What the EME timeline says, answer first. `requests` in the order BitDog lists them. */
export function emeSummary(events: EmeEvent[], requests: StreamRequest[]): EmeSummary {
  const licences = requests.filter((r) => r.role === RequestRole.Licence && !r.fetchedBy);
  const granted = events.find((e) => e.kind === EmeEventKind.Access);
  const keySystem = granted?.keySystem ?? events.find((e) => e.keySystem)?.keySystem;
  const robustness = [...new Set(granted?.robustness ?? [])];
  const sessionTypes = [...new Set(events.flatMap((e) => (e.kind === EmeEventKind.CreateSession ? (e.sessionType ?? 'temporary') : [])))];
  const rounds: LicenceRound[] = events.filter((e) => e.kind === EmeEventKind.Message).map((message) => {
    const answer = events.find((e) => e.at >= message.at && e.session === message.session && (e.kind === EmeEventKind.Update || e.kind === EmeEventKind.UpdateFailed));
    const end = answer?.at ?? Infinity;
    const request = licences.find((r) => r.at >= message.at - SLACK_MS && r.at <= end + SLACK_MS);
    return { session: message.session, messageType: message.messageType, requestedAt: message.at, answeredAt: answer?.at, ok: answer && answer.kind === EmeEventKind.Update, error: answer?.error, request };
  });
  const statuses = events.filter((e) => e.kind === EmeEventKind.KeyStatuses).at(-1)?.keys ?? [];
  const expiration = events.filter((e) => e.kind === EmeEventKind.Expiration).at(-1)?.expiration;
  return { headline: headline(events, rounds, statuses, keySystem, robustness), keySystem, robustness, sessionTypes, rounds, keys: statuses, expiration };
}

function headline(events: EmeEvent[], rounds: LicenceRound[], keys: EmeSummary['keys'], keySystem: string | undefined, robustness: string[]): string {
  const ms = (n: number) => `${Math.round(n)} ms`;
  if (!events.length) return 'No Encrypted Media Extensions activity was seen.';
  if (!events.some((e) => e.kind === EmeEventKind.Access)) {
    const denied = events.find((e) => e.kind === EmeEventKind.AccessDenied);
    return `Key system not available: ${denied?.keySystem ?? 'unknown'}${denied?.error ? `: ${denied.error}` : ''}`;
  }
  const refused = rounds.find((r) => r.request && failed(r.request));
  if (refused) return `Licence refused after ${ms((refused.request!.timing.total ?? (refused.answeredAt ?? refused.requestedAt) - refused.requestedAt))}: ${failed(refused.request!)}`;
  const rejected = rounds.find((r) => r.ok === false);
  if (rejected) return `The CDM rejected the licence after ${ms(rejected.answeredAt! - rejected.requestedAt)}: ${rejected.error ?? 'no reason given'}`;
  const bad = keys.find((k) => BAD_KEY.has(k.status));
  if (bad) return `Key ${bad.id} is ${bad.status}`;
  const level = keySystem?.includes('widevine') ? widevineLevel(robustness) : undefined;
  const system = `${keySystem ?? 'an unknown key system'}${level ? ` (Widevine ${level})` : robustness.length ? ` (${robustness.join(', ')})` : ''}`;
  if (keys.length && keys.every((k) => k.status === 'usable')) return `Keys usable, playback protected by ${system}`;
  const waiting = rounds.find((r) => r.answeredAt === undefined);
  if (waiting) return `Licence requested at ${(waiting.requestedAt / 1000).toFixed(1)} s, no answer yet`;
  return `Key system ${system} granted${rounds.length ? '' : ', no licence requested yet'}`;
}
