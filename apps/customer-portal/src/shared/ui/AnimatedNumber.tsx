import React, { useEffect, useRef, useState } from 'react';
import { formatINR } from './format';

interface AnimatedNumberProps {
  value: number;
  format?: 'inr' | 'integer' | 'percent';
  prefix?: string;
  suffix?: string;
  durationMs?: number;
  className?: string;
}

function easeOutCubic(t: number): number {
  return 1 - Math.pow(1 - t, 3);
}

export const AnimatedNumber: React.FC<AnimatedNumberProps> = ({
  value,
  format = 'inr',
  prefix = '',
  suffix = '',
  durationMs = 550,
  className = '',
}) => {
  const target = Number.isFinite(value) ? value : 0;
  const [display, setDisplay] = useState<number>(0);
  const currentRef = useRef<number>(0);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    const startVal = currentRef.current;
    const delta = target - startVal;
    if (Math.abs(delta) < 0.01) {
      currentRef.current = target;
      setDisplay(target);
      return;
    }

    const startTime = performance.now();
    const tick = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(1, elapsed / durationMs);
      const eased = easeOutCubic(progress);
      const next = startVal + delta * eased;
      currentRef.current = next;
      setDisplay(next);

      if (progress < 1) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        currentRef.current = target;
        setDisplay(target);
      }
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [target, durationMs]);

  let formatted: string;
  if (format === 'inr') {
    formatted = formatINR(display);
  } else if (format === 'percent') {
    formatted = `${Math.round(display)}%`;
  } else {
    formatted = Math.round(display).toLocaleString('en-IN');
  }

  return (
    <span className={`tabular-nums ${className}`}>
      {prefix}
      {formatted}
      {suffix}
    </span>
  );
};
