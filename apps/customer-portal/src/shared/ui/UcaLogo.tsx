import React from 'react';

interface UcaLogoProps {
  size?: number;
  className?: string;
}

/**
 * Official UCA Seal Vector Logo (translated from ledger_statement.rs `draw_uca_seal_logo`).
 * Uses `currentColor` so it renders black on light surfaces and white on dark surfaces automatically.
 */
export const UcaLogo: React.FC<UcaLogoProps> = ({ size = 42, className = '' }) => {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`shrink-0 text-slate-950 transition-colors dark:text-white ${className}`}
      aria-label="Utkal Chemical Aushadhalaya Seal Logo"
    >
      <defs>
        <path id="ucaSealTopArc" d="M 14,50 A 36,36 0 1,1 86,50" />
        <path id="ucaSealBotArc" d="M 22,74 A 37,37 0 0,0 78,74" />
      </defs>
      <circle cx="50" cy="50" r="46" stroke="currentColor" strokeWidth="2.4" />
      <circle cx="50" cy="50" r="32" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M42.5 25.5 H57.5 V42.5 H74.5 V57.5 H57.5 V74.5 H42.5 V57.5 H25.5 V42.5 H42.5 Z"
        stroke="currentColor"
        strokeWidth="1.8"
        fill="none"
      />
      <text x="50" y="37" textAnchor="middle" fontFamily="Arial, sans-serif" fontWeight="800" fontSize="9.5" fill="currentColor">U</text>
      <text x="34.5" y="53.5" textAnchor="middle" fontFamily="Arial, sans-serif" fontWeight="800" fontSize="9.5" fill="currentColor">U</text>
      <text x="50" y="53.5" textAnchor="middle" fontFamily="Arial, sans-serif" fontWeight="800" fontSize="9.5" fill="currentColor">C</text>
      <text x="65.5" y="53.5" textAnchor="middle" fontFamily="Arial, sans-serif" fontWeight="800" fontSize="9.5" fill="currentColor">A</text>
      <text x="50" y="69.5" textAnchor="middle" fontFamily="Arial, sans-serif" fontWeight="800" fontSize="9.5" fill="currentColor">A</text>
      <text fontFamily="Arial, sans-serif" fontWeight="700" fontSize="6.1" letterSpacing="0.65" fill="currentColor">
        <textPath href="#ucaSealTopArc" startOffset="50%" textAnchor="middle">
          UTKAL CHEMICAL AUSHADHALAYA
        </textPath>
      </text>
      <text fontFamily="Arial, sans-serif" fontWeight="700" fontSize="6.4" letterSpacing="1.4" fill="currentColor">
        <textPath href="#ucaSealBotArc" startOffset="50%" textAnchor="middle">
          ODISHA
        </textPath>
      </text>
      <polygon points="17,67 18.2,69.8 21.2,70 18.9,71.9 19.6,74.8 17,73.2 14.4,74.8 15.1,71.9 12.8,70 15.8,69.8" fill="currentColor" />
      <polygon points="83,67 84.2,69.8 87.2,70 84.9,71.9 85.6,74.8 83,73.2 80.4,74.8 81.1,71.9 78.8,70 81.8,69.8" fill="currentColor" />
    </svg>
  );
};
