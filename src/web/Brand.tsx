import logoDark from './brand/logo-dark.svg';
import logoLight from './brand/logo-light.svg';
import mark from './brand/mark-small-tile.svg';

/** The small husky, on its dark tile so it reads on light and dark surfaces alike. */
export function Mark({ size = 20 }: { size?: number }) {
  return <img src={mark} width={size} height={size} alt="" className="shrink-0 rounded-[22%]" />;
}

/** The husky and wordmark, drawn for the surface it sits on. */
export function Logo({ dark, height = 40 }: { dark: boolean; height?: number }) {
  return <img src={dark ? logoDark : logoLight} height={height} alt="BitDog" style={{ height }} className="w-auto shrink-0" />;
}
