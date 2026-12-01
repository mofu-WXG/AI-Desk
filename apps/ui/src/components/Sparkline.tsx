interface SparklineProps {
  values: readonly number[];
  className?: string;
}

export function Sparkline({ values, className }: SparklineProps) {
  const width = 240;
  const height = 28;
  const padX = 2;
  const padY = 4;

  if (values.length < 2) {
    return (
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className={className}
        aria-label="CPU 趋势采样中"
      >
        <line
          x1={padX}
          y1={height - padY}
          x2={width - padX}
          y2={height - padY}
          stroke="#4b5e50"
          strokeWidth="1.5"
          strokeDasharray="4 4"
        />
      </svg>
    );
  }

  const maxVal = Math.max(40, ...values);
  const points = values
    .map((value, idx) => {
      const x = padX + (idx * (width - padX * 2)) / (values.length - 1);
      const ratio = Math.max(0, Math.min(1, value / maxVal));
      const y = height - padY - ratio * (height - padY * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className={className}
      aria-label="CPU 使用率趋势"
    >
      <polyline
        fill="none"
        stroke="#b2d29e"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={points}
      />
    </svg>
  );
}
