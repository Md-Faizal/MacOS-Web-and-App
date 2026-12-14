import React from 'react';

interface UcaLogoProps {
  size?: number;
  className?: string;
}

/**
 * Custom vector SVG emblem for Utkal Chemical Aushadhalaya (Since 1952).
 * Combines a squircle frame with a botanical leaf & precision drop motif.
 */
export const UcaLogo: React.FC<UcaLogoProps> = ({ size = 38, className = '' }) => {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`shrink-0 ${className}`}
      aria-label="Utkal Chemical Aushadhalaya Logo"
    >
      <defs>
        <linearGradient id="ucaBgGrad" x1="0" y1="0" x2="40" y2="40" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0F172A" />
          <stop offset="100%" stopColor="#1E293B" />
        </linearGradient>
        <linearGradient id="ucaLeafGrad" x1="12" y1="10" x2="28" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#34D399" />
          <stop offset="100%" stopColor="#059669" />
        </linearGradient>
      </defs>

      {/* Squircle Outer Frame */}
      <rect
        x="1"
        y="1"
        width="38"
        height="38"
        rx="12"
        fill="url(#ucaBgGrad)"
        stroke="currentColor"
        strokeOpacity="0.12"
        strokeWidth="1.2"
      />

      {/* Botanical Leaf / Ayurvedic Drop Motif */}
      <path
        d="M27.5 11.5C20.5 11.5 14.5 15.2 13 21.8C12.3 24.9 13.4 27.6 15.2 29C17.1 26.2 19.6 23.2 23.2 20.6C20.4 23.8 18.6 26.8 17.5 29.3C20.8 29.8 24.4 28.4 26.6 25.1C28.8 21.8 28.6 16.5 27.5 11.5Z"
        fill="url(#ucaLeafGrad)"
      />

      {/* Precision Accent Dot */}
      <circle cx="13.5" cy="13.5" r="2.2" fill="#A7F3D0" fillOpacity="0.9" />
    </svg>
  );
};
