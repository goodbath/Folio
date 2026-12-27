interface SpokenFolioLogoProps {
  className?: string;
}

/**
 * Transparent vector brand mark for Spoken Folio:
 * three layered pages fanning toward a bottom-right spine with true transparent
 * text-line and notch cutouts where a 7-bar mint-teal audio wave emerges.
 */
export function SpokenFolioLogo({ className = 'h-8 w-auto' }: SpokenFolioLogoProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 124 90"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <defs>
        <mask id="sf-front-page-mask">
          <rect x="0" y="0" width="124" height="90" fill="#FFFFFF" />
          {/* Three rounded horizontal text lines punched cleanly out of the front page */}
          <rect x="33.5" y="29" width="21" height="4.4" rx="2.2" fill="#000000" />
          <rect x="33.5" y="41" width="18" height="4.4" rx="2.2" fill="#000000" />
          <rect x="33.5" y="53" width="16.5" height="4.4" rx="2.2" fill="#000000" />
          {/* Semicircular notch around the emerging first waveform bar */}
          <circle cx="62" cy="49.5" r="10.2" fill="#000000" />
        </mask>
      </defs>

      {/* Back stacked page (bottom/leftmost) */}
      <path
        d="M5 24.5C5 21.6 7.4 19.6 10.2 20.1L14.8 20.9V68.2C14.8 72.1 17.6 75.3 21.4 76L53.5 81.8C36.5 79.4 20.5 79.6 8.8 81.4C6.6 81.7 5 80 5 77.8V24.5Z"
        fill="currentColor"
        fillOpacity="0.86"
      />

      {/* Middle passing page */}
      <path
        d="M17.2 15.6C17.2 12.7 19.7 10.6 22.6 11.2L26.8 12.1V61.6C26.8 65.8 29.7 69.3 33.7 70.3L57.5 80.5C44.8 75.2 31.6 72.8 20.4 72.1C18.5 72 17.2 70.5 17.2 68.7V15.6Z"
        fill="currentColor"
        fillOpacity="0.93"
      />

      {/* Front turning page with genuine transparent line & wave-notch cutouts */}
      <path
        d="M29 7.8C29 4.5 32.1 2.2 35.2 3.3C46.5 7.4 56 13.8 59.6 22.2C60.5 24.3 61 26.5 61 28.8V78.8C54.6 71.9 45.2 66.8 33.4 64.5C30.8 64 29 61.7 29 59.1V7.8Z"
        fill="currentColor"
        mask="url(#sf-front-page-mask)"
      />

      {/* Seven symmetrical rounded mint-teal audio waveform bars */}
      <rect x="59.4" y="43.5" width="5.2" height="12" rx="2.6" fill="#00D9AE" />
      <rect x="68.8" y="37.5" width="5.2" height="24" rx="2.6" fill="#00D9AE" />
      <rect x="78.2" y="29" width="5.2" height="41" rx="2.6" fill="#00D9AE" />
      <rect x="87.6" y="18.5" width="5.2" height="62" rx="2.6" fill="#00D9AE" />
      <rect x="97" y="29" width="5.2" height="41" rx="2.6" fill="#00D9AE" />
      <rect x="106.4" y="37.5" width="5.2" height="24" rx="2.6" fill="#00D9AE" />
      <rect x="115.8" y="43.5" width="5.2" height="12" rx="2.6" fill="#00D9AE" />
    </svg>
  );
}
