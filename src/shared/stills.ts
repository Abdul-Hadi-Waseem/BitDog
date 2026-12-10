export const STILLS_PATH = '/api/stills';
export const LATEST_STILL = 'latest';
/** The header that says when the latest still was taken, in ms since the session started. */
export const STILL_AT_HEADER = 'x-bitdog-still-at';
export const PROTECTED_STILL = 'protected video shows black in captures';

/** Why a still was kept beside the session: a wait for data started, or the picture height changed. */
export const StillReason = { Waiting: 'waiting', Switch: 'switch' } as const;
export type StillReason = (typeof StillReason)[keyof typeof StillReason];
/** A kept still, saved in the session folder. `at`: ms since the session started. `height`: the picture height then. */
export type StillFrame = { at: number; reason: StillReason; file: string; height: number };
/** Saved still names: digits and a reason only, so a name can never reach outside the stills folder. */
export const STILL_FILE = /^\d+-(waiting|switch)\.jpg$/;
