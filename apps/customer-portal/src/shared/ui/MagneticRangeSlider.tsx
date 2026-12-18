import React, { useCallback, useRef, useState } from 'react';
import { formatINR } from './format';

interface MagneticRangeSliderProps {
  min: number;
  max: number;
  value: number;
  onChange: (next: number) => void;
  snapPercents?: number[];
  snapThresholdPercent?: number;
}

/**
 * Custom animated drag slider with threshold-based magnetic snapping
 * to milestone percentages (e.g. 25%, 50%, 75%, 100%).
 */
export const MagneticRangeSlider: React.FC<MagneticRangeSliderProps> = ({
  min,
  max,
  value,
  onChange,
  snapPercents = [25, 50, 75, 100],
  snapThresholdPercent = 4,
}) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const safeMax = Math.max(min + 1, max);
  const pct = Math.max(0, Math.min(100, ((value - min) / (safeMax - min)) * 100));

  const applyFromClientX = useCallback(
    (clientX: number, snapNearest: boolean) => {
      const track = trackRef.current;
      if (!track) return;
      const rect = track.getBoundingClientRect();
      let rawPct = ((clientX - rect.left) / Math.max(1, rect.width)) * 100;
      rawPct = Math.max(0, Math.min(100, rawPct));

      // Threshold-based magnetic auto-stick to nearest milestone
      for (const targetPct of snapPercents) {
        if (Math.abs(rawPct - targetPct) <= snapThresholdPercent) {
          rawPct = targetPct;
          break;
        }
      }

      if (snapNearest && rawPct < 2) rawPct = 0;
      const nextVal = Math.round(min + (rawPct / 100) * (safeMax - min));
      onChange(Math.max(min, Math.min(safeMax, nextVal)));
    },
    [min, safeMax, onChange, snapPercents, snapThresholdPercent]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const track = trackRef.current;
    if (!track) return;
    setDragging(true);
    track.setPointerCapture(e.pointerId);
    applyFromClientX(e.clientX, false);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    applyFromClientX(e.clientX, false);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const track = trackRef.current;
    if (track && track.hasPointerCapture(e.pointerId)) {
      track.releasePointerCapture(e.pointerId);
    }
    if (dragging) {
      applyFromClientX(e.clientX, true);
    }
    setDragging(false);
  };

  return (
    <div className="select-none">
      <div
        ref={trackRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className="relative flex h-8 cursor-pointer touch-none items-center"
      >
        {/* Background Rail */}
        <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200/80 dark:bg-white/10">
          <div
            style={{
              width: `${pct}%`,
              transition: dragging ? 'none' : 'width 260ms cubic-bezier(0.22, 1, 0.36, 1)',
            }}
            className="h-full rounded-full bg-slate-900 dark:bg-white"
          />
        </div>

        {/* Threshold Milestone Dots */}
        {snapPercents.map((m) => (
          <div
            key={m}
            style={{ left: `${m}%` }}
            className={`pointer-events-none absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors ${
              pct >= m ? 'bg-white/60 dark:bg-slate-900/50' : 'bg-slate-400/50 dark:bg-white/30'
            }`}
          />
        ))}

        {/* Draggable Thumb */}
        <div
          style={{
            left: `${pct}%`,
            transition: dragging
              ? 'transform 120ms ease'
              : 'left 260ms cubic-bezier(0.22, 1, 0.36, 1), transform 180ms ease',
          }}
          className={`pointer-events-none absolute top-1/2 h-5 w-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-slate-900 bg-white shadow-md dark:border-white dark:bg-slate-950 ${
            dragging ? 'scale-115' : 'scale-100'
          }`}
        />
      </div>

      <div className="mt-1 flex items-center justify-between text-[11px] text-slate-400">
        {snapPercents.map((m) => {
          const val = Math.round(min + (m / 100) * (safeMax - min));
          const isNear = Math.abs(pct - m) < 1.5;
          return (
            <button
              key={m}
              type="button"
              onClick={() => onChange(val)}
              className={`rounded-full px-2 py-0.5 transition ${
                isNear
                  ? 'bg-slate-900/10 font-semibold text-slate-900 dark:bg-white/15 dark:text-white'
                  : 'hover:text-slate-700 dark:hover:text-slate-200'
              }`}
            >
              {m === 100 ? 'Full' : `${m}%`}
            </button>
          );
        })}
        <span className="tabular-nums font-medium text-slate-600 dark:text-slate-300">
          {formatINR(value)}
        </span>
      </div>
    </div>
  );
};
