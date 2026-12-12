import { useLayoutEffect, useRef } from 'react';
import { projectedPercent } from '../shared/generation-progress.js';

export function SamplingBar({ percent, since }: { percent: number; since: string }) {
  const bar = useRef<HTMLSpanElement>(null);
  const sample = useRef({ percent: 0, time: Date.parse(since), pace: 0, floor: 0 });
  useLayoutEffect(() => {
    const element = bar.current;
    if (!element) return undefined;
    const now = Date.now();
    const previous = sample.current;
    const elapsed = Math.max(1, now - previous.time);
    const floor = projectedPercent(previous.percent, previous.pace, elapsed, previous.floor);
    const pace = Math.max(0, percent - previous.percent) / elapsed;
    sample.current = { percent, time: now, pace, floor };
    const start = Math.max(percent, floor);
    const end = projectedPercent(percent, pace, 500, floor);
    const animation = element.animate(
      [{ transform: `scaleX(${start / 100})` }, { transform: `scaleX(${end / 100})` }],
      { duration: 500, fill: 'forwards' },
    );
    return () => animation.cancel();
  }, [percent]);
  return (
    <span
      aria-hidden="true"
      ref={bar}
      className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 origin-left bg-accent"
    />
  );
}
