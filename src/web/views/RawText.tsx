import { useVirtualizer } from '@tanstack/react-virtual';
import { hexy } from 'hexy';
import { useEffect, useMemo, useRef } from 'react';

const LINE_HEIGHT = 17;

/** The text of a playlist, or the first bytes of a media file. `head` is base64. */
export function RawText({ text, head, line }: { text?: string; head?: string; line: number | null }) {
  const scroller = useRef<HTMLElement>(null);
  const lines = useMemo(() => (text === undefined ? hexy(Uint8Array.fromBase64(head ?? ''), { format: 'twos' }) : text).trimEnd().split(/\r\n|\n|\r/), [text, head]);
  const virtual = useVirtualizer({ count: lines.length, getScrollElement: () => scroller.current, estimateSize: () => LINE_HEIGHT, overscan: 20 });
  useEffect(() => {
    if (line !== null) virtual.scrollToIndex(line - 1, { align: 'center' });
  }, [virtual, line]);
  return (
    <section ref={scroller} aria-label="Raw" tabIndex={0} className="h-full overflow-auto font-mono text-[11px] leading-[17px] select-text">
      {text === undefined && <p className="border-b border-line px-3 py-1 font-sans text-muted">The first bytes. BitDog does not keep the whole segment.</p>}
      <div className="relative" style={{ height: virtual.getTotalSize() }}>
        {virtual.getVirtualItems().map(({ index, start }) => (
          <div key={index} data-index={index} ref={virtual.measureElement} style={{ transform: `translateY(${start}px)` }} className={`absolute inset-x-0 top-0 flex ${index + 1 === line ? 'bg-mark' : ''}`}>
            {text !== undefined && <span className="w-12 shrink-0 pr-2 text-right text-muted select-none">{index + 1}</span>}
            <span className={`px-2 whitespace-pre-wrap ${text === undefined ? '' : 'break-all'} ${text !== undefined && !lines[index]?.startsWith('#') ? 'text-accent' : ''}`}>{lines[index]}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
