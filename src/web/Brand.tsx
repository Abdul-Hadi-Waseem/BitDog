/** BitDog's mark: a ladder of rungs, the shape every stream it reads has. */
export function Mark({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" aria-hidden className="shrink-0">
      <rect width="20" height="20" rx="5" className="fill-accent" />
      {[[4, 13, 3], [8.5, 9, 7], [13, 5, 11]].map(([x, y, h]) => <rect key={x} x={x} y={y} width="3" height={h} rx="1" fill="white" />)}
    </svg>
  );
}
