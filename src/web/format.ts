import prettyBytes from 'pretty-bytes';

export const bytes = (value: number | undefined) => (value === undefined ? '' : prettyBytes(value));
export const ms = (value: number | undefined) => (value === undefined ? '' : `${value < 10 ? value.toFixed(1) : Math.round(value)} ms`);
export const bitrate = (bitsPerSecond: number | undefined) => (bitsPerSecond === undefined ? '' : prettyBytes(bitsPerSecond, { bits: true }).replace(/b(its?)?$/, 'bps'));

export function seconds(value: number): string {
  const whole = Math.round(value);
  if (whole < 60) return `${Number(value.toFixed(2))} s`;
  const [hours, minutes] = [Math.floor(whole / 3600), Math.floor((whole % 3600) / 60)];
  return hours ? `${hours} h ${minutes} min` : `${minutes} min ${whole % 60} s`;
}
