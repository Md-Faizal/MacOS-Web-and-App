import React, { useCallback, useEffect, useRef, useState } from 'react';

export interface SegmentedOption<T extends string> {
  id: T;
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  badge?: string | number;
  disabled?: boolean;
}

interface AnimatedSegmentedSliderProps<T extends string> {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (next: T) => void;
  variant?: 'pill' | 'dock';
  className?: string;
}

/**
 * Threshold-based draggable segmented slider.
 * Supports clicking any option OR dragging the active pill across options,
 * automatically snapping/sticking to the nearest option when released.
 */
export function AnimatedSegmentedSlider<T extends string>({
  options,
  value,
  onChange,
  variant = 'pill',
  className = '',
}: AnimatedSegmentedSliderProps<T>) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const [indicator, setIndicator] = useState<{ left: number; width: number }>({
    left: 0,
    width: 0,
  });
  const [dragging, setDragging] = useState(false);
  const [dragLeft, setDragLeft] = useState<number | null>(null);
  const dragStartRef = useRef<{
    pointerX: number;
    initialLeft: number;
    moved: boolean;
  } | null>(null);

  const measureActive = useCallback(() => {
    const container = containerRef.current;
    const activeEl = itemRefs.current[value];
    if (!container || !activeEl) return;
    const cRect = container.getBoundingClientRect();
    const aRect = activeEl.getBoundingClientRect();
    setIndicator({
      left: aRect.left - cRect.left,
      width: aRect.width,
    });
  }, [value]);

  useEffect(() => {
    measureActive();
    window.addEventListener('resize', measureActive);
    return () => window.removeEventListener('resize', measureActive);
  }, [measureActive, options.length]);

  const findNearestOption = useCallback(
    (centerX: number): T => {
      const container = containerRef.current;
      if (!container) return value;
      const cRect = container.getBoundingClientRect();

      let bestId = value;
      let bestDist = Infinity;

      for (const opt of options) {
        if (opt.disabled) continue;
        const el = itemRefs.current[opt.id];
        if (!el) continue;
        const r = el.getBoundingClientRect();
        const optCenter = r.left - cRect.left + r.width / 2;
        const dist = Math.abs(centerX - optCenter);
        if (dist < bestDist) {
          bestDist = dist;
          bestId = opt.id;
        }
      }
      return bestId;
    },
    [options, value]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;

    dragStartRef.current = {
      pointerX: e.clientX,
      initialLeft: indicator.left,
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    const container = containerRef.current;
    if (!start || !container) return;

    const deltaX = e.clientX - start.pointerX;
    // 6px drag threshold before engaging free-slide & pointer capture
    if (!start.moved && Math.abs(deltaX) > 6) {
      start.moved = true;
      setDragging(true);
      if (!container.hasPointerCapture(e.pointerId)) {
        container.setPointerCapture(e.pointerId);
      }
    }
    if (!start.moved) return;

    const maxLeft = Math.max(0, container.clientWidth - indicator.width - 4);
    const clamped = Math.max(4, Math.min(maxLeft, start.initialLeft + deltaX));
    setDragLeft(clamped);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    const container = containerRef.current;
    if (container && container.hasPointerCapture(e.pointerId)) {
      container.releasePointerCapture(e.pointerId);
    }

    if (start?.moved && dragLeft !== null) {
      const nearest = findNearestOption(dragLeft + indicator.width / 2);
      if (nearest !== value) {
        onChange(nearest);
      }
    }
    dragStartRef.current = null;
    setDragging(false);
    setDragLeft(null);
  };

  const activeLeft = dragLeft !== null ? dragLeft : indicator.left;

  const isDock = variant === 'dock';

  return (
    <div
      ref={containerRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      className={`relative inline-flex touch-none select-none items-center ${
        isDock
          ? 'gap-1 rounded-full p-1'
          : 'gap-1 rounded-full bg-slate-100 p-1 dark:bg-white/5'
      } ${className}`}
    >
      {/* Sliding & Auto-Sticking Pill Indicator */}
      {indicator.width > 0 && (
        <div
          aria-hidden="true"
          style={{
            width: `${indicator.width}px`,
            transform: `translate3d(${activeLeft - 4}px, 0, 0)`,
            transition: dragging
              ? 'none'
              : 'transform 340ms cubic-bezier(0.22, 1, 0.36, 1), width 260ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
          className={`pointer-events-none absolute top-1 bottom-1 left-1 rounded-full ${
            isDock
              ? 'bg-slate-900 shadow-sm dark:bg-white'
              : 'bg-white shadow-xs dark:bg-white/15'
          }`}
        />
      )}

      {options.map((opt) => {
        const Icon = opt.icon;
        const isActive = opt.id === value;
        return (
          <button
            key={opt.id}
            ref={(el) => {
              itemRefs.current[opt.id] = el;
            }}
            type="button"
            disabled={opt.disabled}
            onClick={() => {
              if (!dragStartRef.current?.moved && !opt.disabled) {
                onChange(opt.id);
              }
            }}
            className={`relative z-10 flex items-center justify-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors duration-200 ${
              isDock ? 'px-4 py-2 sm:text-sm' : ''
            } ${
              isActive
                ? isDock
                  ? 'text-white dark:text-slate-950'
                  : 'text-slate-950 dark:text-white'
                : opt.disabled
                  ? 'cursor-not-allowed text-slate-400 opacity-50 dark:text-slate-600'
                  : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            {Icon && <Icon className="h-3.5 w-3.5 shrink-0" />}
            <span>{opt.label}</span>
            {opt.badge !== undefined && (
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none ${
                  isActive
                    ? isDock
                      ? 'bg-white/20 text-white dark:bg-slate-900/15 dark:text-slate-950'
                      : 'bg-slate-900/10 text-slate-900 dark:bg-white/20 dark:text-white'
                    : 'bg-indigo-500/15 text-indigo-600 dark:bg-indigo-400/20 dark:text-indigo-300'
                }`}
              >
                {opt.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
