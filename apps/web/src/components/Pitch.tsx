// Pitch drawn in source coordinates (0–100 × 0–100, Opta-style), rendered on a 105×68 m canvas.
import type { ReactNode } from 'react';

export const px = (x: number) => (x / 100) * 105;
export const py = (y: number) => ((100 - y) / 100) * 68;

export function Pitch({ children, height = 340 }: { children?: ReactNode; height?: number }) {
  const s = { fill: 'none', stroke: 'var(--pitch-line)', strokeWidth: 0.35 };
  return (
    <div className="pitch-wrap">
      <svg viewBox="-2 -2 109 72" style={{ width: '100%', height, display: 'block' }}>
        <rect x={0} y={0} width={105} height={68} {...s} />
        <line x1={52.5} y1={0} x2={52.5} y2={68} {...s} />
        <circle cx={52.5} cy={34} r={9.15} {...s} />
        <rect x={0} y={13.84} width={16.5} height={40.32} {...s} />
        <rect x={88.5} y={13.84} width={16.5} height={40.32} {...s} />
        <rect x={0} y={24.84} width={5.5} height={18.32} {...s} />
        <rect x={99.5} y={24.84} width={5.5} height={18.32} {...s} />
        <rect x={-1.5} y={30.34} width={1.5} height={7.32} {...s} />
        <rect x={105} y={30.34} width={1.5} height={7.32} {...s} />
        <circle cx={11} cy={34} r={0.4} fill="var(--pitch-line)" />
        <circle cx={94} cy={34} r={0.4} fill="var(--pitch-line)" />
        {children}
      </svg>
    </div>
  );
}
