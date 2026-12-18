import type { IconProps } from './icons/props.ts'
import { KINWORK_LOGO_PATH, KINWORK_LOGO_VIEWBOX } from './KinworkLogo.tsx'

/** Display options for the Kinwork wordmark. */
export interface KinworkWordmarkProps extends IconProps {
  /** Whether to include the leading mark; defaults to true. */
  includeMark?: boolean | undefined
}

const WORDMARK_WIDTH = 98.4
const WORDMARK_OFFSET_X = 2.52
const LOCKUP_WIDTH = 119.67
const MARK_WIDTH = 15.27

/**
 * Render the Kinwork wordmark, optionally with its leading glyph.
 * @param props.size - height in px (default 24; width follows the selected artwork).
 * @param props.className - extra class for layout placement.
 * @param props.includeMark - whether to include the leading Kinwork mark.
 * @returns the wordmark svg (aria-hidden decorative brand art).
 */
export function KinworkWordmark({ size = 24, className, includeMark = true }: KinworkWordmarkProps) {
  const width = includeMark ? LOCKUP_WIDTH : WORDMARK_WIDTH
  return (
    <svg
      width={(size * width) / 24}
      height={size}
      className={className}
      viewBox={`0 0 ${width} 24`}
      fill="none"
      aria-hidden="true"
    >
      {includeMark && (
        <g transform={`translate(0 2) scale(${(20 / KINWORK_LOGO_VIEWBOX.height).toFixed(6)})`}>
          <path d={KINWORK_LOGO_PATH} fill="currentColor" />
        </g>
      )}
      <g transform={`translate(${includeMark ? MARK_WIDTH + 6 : 0} 0) translate(-${WORDMARK_OFFSET_X} 0)`}>
        <path d="M4.63 16.74L4.51 13.82L14.04 4.00L16.78 4.00L9.41 11.78L8.06 13.26ZM2.52 20.80L2.52 4.00L4.92 4.00L4.92 20.80ZM14.42 20.80L7.54 12.78L9.14 11.01L17.23 20.80ZM19.44 20.80L19.44 8.08L21.74 8.08L21.74 20.80ZM20.59 5.63Q19.92 5.63 19.48 5.20Q19.03 4.77 19.03 4.14Q19.03 3.50 19.48 3.06Q19.92 2.63 20.59 2.63Q21.26 2.63 21.71 3.05Q22.15 3.47 22.15 4.10Q22.15 4.74 21.72 5.19Q21.29 5.63 20.59 5.63ZM26.14 20.80L26.14 8.08L28.34 8.08L28.34 11.51L27.98 10.60Q28.61 9.35 29.90 8.66Q31.20 7.96 32.93 7.96Q34.49 7.96 35.68 8.56Q36.86 9.16 37.54 10.38Q38.21 11.61 38.21 13.48L38.21 20.80L35.90 20.80L35.90 13.74Q35.90 11.90 35.00 10.96Q34.10 10.02 32.47 10.02Q31.25 10.02 30.34 10.50Q29.42 10.98 28.93 11.92Q28.44 12.86 28.44 14.25L28.44 20.80ZM44.93 20.80L40.20 8.08L42.38 8.08L46.58 19.60L45.55 19.60L49.92 8.08L51.86 8.08L56.14 19.60L55.13 19.60L59.42 8.08L61.49 8.08L56.74 20.80L54.53 20.80L50.52 10.29L51.19 10.29L47.14 20.80ZM68.90 20.94Q66.98 20.94 65.50 20.10Q64.01 19.26 63.14 17.79Q62.28 16.31 62.28 14.44Q62.28 12.54 63.14 11.08Q64.01 9.62 65.50 8.79Q66.98 7.96 68.90 7.96Q70.80 7.96 72.30 8.79Q73.80 9.62 74.65 11.07Q75.50 12.52 75.50 14.44Q75.50 16.34 74.65 17.80Q73.80 19.26 72.30 20.10Q70.80 20.94 68.90 20.94ZM68.90 18.93Q70.13 18.93 71.10 18.38Q72.07 17.82 72.62 16.80Q73.18 15.78 73.18 14.44Q73.18 13.07 72.62 12.08Q72.07 11.08 71.10 10.53Q70.13 9.98 68.90 9.98Q67.68 9.98 66.72 10.53Q65.76 11.08 65.18 12.08Q64.61 13.07 64.61 14.44Q64.61 15.78 65.18 16.80Q65.76 17.82 66.72 18.38Q67.68 18.93 68.90 18.93ZM78.70 20.80L78.70 8.08L80.90 8.08L80.90 11.54L80.69 10.67Q81.22 9.35 82.46 8.66Q83.71 7.96 85.54 7.96L85.54 10.19Q85.39 10.17 85.26 10.17Q85.13 10.17 85.01 10.17Q83.16 10.17 82.08 11.27Q81.00 12.38 81.00 14.46L81.00 20.80ZM90.24 17.73L90.29 14.78L97.61 8.08L100.39 8.08L94.78 13.60L93.53 14.66ZM88.37 20.80L88.37 2.99L90.67 2.99L90.67 20.80ZM98.09 20.80L93.10 14.61L94.58 12.76L100.92 20.80Z" fill="currentColor" />
      </g>
    </svg>
  )
}
