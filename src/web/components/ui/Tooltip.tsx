'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

interface TooltipProps {
  label: ReactNode;
  children: ReactNode;
}

export function Tooltip({ label, children }: TooltipProps) {
  const [visible, setVisible] = useState(false);
  const [clicked, setClicked] = useState(false);
  const tooltipId = useId();
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const tooltipRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    if (!visible) return;
    const position = () => {
      const wrapper = wrapperRef.current;
      const tooltip = tooltipRef.current;
      if (!wrapper || !tooltip) return;
      const left = wrapper.getBoundingClientRect().left;
      const width = tooltip.getBoundingClientRect().width;
      const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
      const target = Math.max(8, Math.min(left, viewportWidth - 8 - width));
      tooltip.style.left = `${target - left}px`;
    };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [visible, label]);

  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setVisible(false); setClicked(false); }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !wrapperRef.current?.contains(event.target)) {
        setVisible(false);
        setClicked(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [visible]);

  const show = () => setVisible(true);
  const hide = () => { setVisible(false); setClicked(false); };

  return (
    <span ref={wrapperRef} className="relative inline-flex" onMouseEnter={show} onMouseLeave={(event) => { if (!clicked && !event.currentTarget.contains(document.activeElement)) hide(); }}>
      <button type="button" onFocus={show} onBlur={hide} onClick={(event) => {
        const next = event.detail === 0 ? !visible : !clicked;
        setVisible(next);
        setClicked(next);
      }} aria-describedby={visible ? tooltipId : undefined}>
        {children}
      </button>
      {visible && (
        <span
          id={tooltipId}
          role="tooltip"
          ref={tooltipRef}
          // Keep the box within the viewport while preserving its content-based width.
          className="absolute bottom-full left-0 z-10 mb-2 w-max max-w-[min(20rem,calc(100vw-16px))] whitespace-normal rounded-md border border-card-border bg-background px-2 py-1 text-xs leading-relaxed text-foreground shadow-lg"
        >
          {label}
        </span>
      )}
    </span>
  );
}
