import { useLayoutEffect, useRef } from 'react';
import { nextSample, projectedPercent } from '../shared/generation-progress.js';

export function SamplingBar({ percent }: { percent: number }) {
  const bar = useRef<HTMLSpanElement>(null);
  const sample = useRef<ReturnType<typeof nextSample> | undefined>(undefined);
  useLayoutEffect(() => {
    const element = bar.current;
    if (!element) return undefined;
    sample.current = nextSample(sample.current, percent, performance.now());
    const { pace, floor } = sample.current;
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
