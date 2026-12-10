import { Button, Tooltip, TooltipTrigger } from 'react-aria-components';
import { audioLayout, AudioLayout } from '../shared/audio.ts';
import type { PlayerSample } from '../shared/capture.ts';
import { DocumentKind, SessionStatus } from '../shared/constants.ts';
import { drmAnswer, Protection } from '../shared/drm.ts';
import { sessionQoe } from '../shared/playback.ts';
import type { Session } from '../shared/session.ts';
import type { Stream } from '../shared/streams.ts';
import { seconds } from './format.ts';

const AUDIO: Readonly<Record<AudioLayout, string>> = {
  [AudioLayout.Joint]: 'joint with video', [AudioLayout.Separate]: 'separate', [AudioLayout.Both]: 'joint and separate', [AudioLayout.None]: 'none', [AudioLayout.Unknown]: 'not known',
};
const PROTECTION: Readonly<Record<Protection, string>> = { [Protection.Drm]: 'yes, system not named', [Protection.Encrypted]: 'no, AES encrypted', [Protection.None]: 'no', [Protection.Unknown]: 'not known' };

type Fact = { name: string; value: string; why?: string; alarm?: boolean };

/** The answers an engineer asks for first, on one line. Each says what it rests on. */
export function Summary({ session, stream, samples }: { session: Session; stream?: Stream; samples: PlayerSample[] }) {
  const facts: Fact[] = [{ name: 'Capture', value: session.status === SessionStatus.Recording ? 'running' : session.status }, ...(stream ? streamFacts(session, stream) : []), ...playerFacts(session, samples)];
  return (
    <dl className="flex flex-wrap border-b border-line">
      {facts.map(({ name, value, why, alarm }) => (
        <div key={name} className="flex gap-1.5 border-r border-line px-2.5 py-1">
          <dt className="text-muted">{name}</dt>
          <dd className={alarm ? 'text-error' : ''}>
            {why ? <TooltipTrigger delay={250}><Button className="cursor-default underline decoration-line decoration-dotted underline-offset-3">{value}</Button><Tooltip offset={6} className="max-w-80 rounded border border-line bg-bar px-2 py-1 shadow-lg">{why}</Tooltip></TooltipTrigger> : value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function streamFacts(session: Session, stream: Stream): Fact[] {
  const audio = audioLayout(stream);
  const drm = drmAnswer(session, stream);
  const players = session.players.map((p) => p.name).join(', ');
  const common: Fact[] = [
    { name: 'Audio', value: AUDIO[audio.layout], why: audio.evidence },
    { name: 'DRM', value: drm.systems.join(', ') || PROTECTION[drm.protection], why: drm.evidence },
    ...(players ? [{ name: 'Player', value: players, why: session.players.map((p) => `${p.name}: ${p.evidence}`).join('. ') }] : []),
  ];
  if (stream.root.kind === DocumentKind.Dash) return [{ name: 'Stream', value: 'DASH', why: 'BitDog lists DASH requests but only decodes HLS playlists for now.' }, ...common];
  const document = [stream.root, ...stream.playlists.flatMap((p) => p.document ?? [])].find((d) => d.kind === DocumentKind.HlsMedia);
  const media = document?.facts;
  const variants = stream.playlists.flatMap((p) => p.variant ?? []);
  const tallest = variants.toSorted((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.fps ?? 0) - (a.fps ?? 0))[0];
  return [
    { name: 'Stream', value: `HLS${media ? `, ${media.playback.toLowerCase()}` : ''}` },
    { name: 'Ladder', value: variants.length ? `${variants.length} rungs${tallest?.height ? `, up to ${tallest.height}p${tallest.fps ? Math.round(tallest.fps) : ''}` : ''}` : 'single playlist' },
    ...common,
    ...(media ? [{ name: 'Segments', value: `${media.format ?? 'none yet'}, ${media.targetDuration ?? '?'} s` }, { name: media.playback === 'On-demand' ? 'Length' : 'Window', value: seconds(media.windowSeconds) }] : []),
  ];
}

function playerFacts(session: Session, samples: PlayerSample[]): Fact[] {
  const now = samples.at(-1);
  if (!now) return [];
  const { rebufferCount, rebufferS } = sessionQoe(session, now.at);
  return [
    { name: 'Playing', value: now.paused ? 'paused' : `${now.width}×${now.height}` },
    { name: 'Buffer', value: `${now.buffer.toFixed(1)} s`, alarm: !now.paused && now.buffer === 0, why: 'Seconds of media loaded beyond the playing position. Low-latency streams run with very little on purpose.' },
    { name: 'Dropped', value: `${now.dropped.toLocaleString()} of ${now.frames.toLocaleString()}`, why: 'Counted by Chrome on this machine, so it depends on how busy the machine is.' },
    ...(rebufferCount ? [{ name: 'Rebuffered', value: `${rebufferCount}×, ${rebufferS.toFixed(1)} s`, alarm: true, why: 'Waits after the first frame that no seek caused, from the video element’s own events. The Player section names the request behind each.' }] : []),
  ];
}
