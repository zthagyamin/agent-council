import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M32 14L15.5 44.5H48.5L32 14ZM32 23.5L40.8 39.8H23.2L32 23.5Z"
        fill="currentColor"
        fillOpacity={0.38}
      />
      <circle cx="32" cy="13" r="8" fill="currentColor" />
      <circle cx="14.5" cy="45.5" r="8" fill="currentColor" />
      <circle cx="49.5" cy="45.5" r="8" fill="currentColor" />
      <circle cx="32" cy="34.5" r="4.5" fill="currentColor" />
    </svg>
  );
}
