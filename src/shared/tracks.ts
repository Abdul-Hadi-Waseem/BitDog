export const TrackKind = { Video: 'video', Audio: 'audio' } as const;
export type TrackKind = (typeof TrackKind)[keyof typeof TrackKind];
