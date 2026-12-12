/** What BitDog needs from the Mac. */
export const SetupItem = { Browser: 'browser', Tshark: 'tshark', Permission: 'permission', Ffmpeg: 'ffmpeg', QualityModel: 'quality-model' } as const;
export type SetupItem = (typeof SetupItem)[keyof typeof SetupItem];

/** What the user can ask BitDog to do about one. Each runs only when the user presses its button. */
export const SetupAction = {
  OpenChromePage: 'open-chrome-page', DownloadTestBrowser: 'download-test-browser', InstallTshark: 'install-tshark', GrantPermission: 'grant-permission', OpenWiresharkPage: 'open-wireshark-page', InstallFfmpeg: 'install-ffmpeg', DownloadQualityModel: 'download-quality-model',
} as const;
export type SetupAction = (typeof SetupAction)[keyof typeof SetupAction];

export type SetupState = {
  items: { id: SetupItem; ready: boolean; detail: string; actions?: SetupAction[] }[];
  busy: { action: SetupAction; progress: string } | null;
  error: string | null;
};
