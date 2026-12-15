import React from 'react';

interface UcaLogoProps {
  size?: number;
  className?: string;
}

/**
 * Monochrome adaptive UCA emblem:
 * Uses `currentColor` so it renders black (#0f172a) on light backgrounds
 * and white (#f8fafc) on dark backgrounds automatically.
 */
export const UcaLogo: React.FC<UcaLogoProps> = ({ size = 38, className = '' }) => {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`shrink-0 text-slate-950 dark:text-white transition-colors ${className}`}
      aria-label="Utkal Chemical Aushadhalaya Logo"
    >
      <rect
        x="1.5"
        y="1.5"
        width="37"
        height="37"
        rx="11"
        stroke="currentColor"
        strokeWidth="2"
      />
      <path
        d="M27.5 11.5C20.5 11.5 14.5 15.2 13 21.8C12.3 24.9 13.4 27.6 15.2 29C17.1 26.2 19.6 23.2 23.2 20.6C20.4 23.8 18.6 26.8 17.5 29.3C20.8 29.8 24.4 28.4 26.6 25.1C28.8 21.8 28.6 16.5 27.5 11.5Z"
        fill="currentColor"
      />
      <circle cx="13.5" cy="13.5" r="2.2" fill="currentColor" />
    </svg>
  );
};
