import { ArrowDownRight, ArrowRight, ArrowUpRight } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { EChartPanel, escapeHtml, getChartTokens } from './EChartPanel.tsx';
import type { UiThemeSettings } from '../types/smdr.ts';

export interface DonutSliceItem {
  key: string;
  label: string;
  value: number;
  displayValue: string;
  secondaryValue?: string;
  pct: number;
  color: string;
}

interface InteractiveRingDonutProps {
  items: DonutSliceItem[];
  defaultCenterPrimary: string;
  defaultCenterSecondary: string;
  dark: boolean;
  accentHue?: UiThemeSettings['accentHue'];
  height?: number;
  ariaLabel?: string;
  emptyText?: string;
  onSelect?: (item: DonutSliceItem) => void;
}

export function InteractiveRingDonut({
  items,
  defaultCenterPrimary,
  defaultCenterSecondary,
  dark,
  accentHue = 'teal',
  height = 176,
  ariaLabel,
  emptyText = 'No activity yet',
  onSelect,
}: InteractiveRingDonutProps) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [hoverSource, setHoverSource] = useState<'chart' | 'legend' | null>(null);

  const nonZeroItems = useMemo(() => items.filter((i) => i.value > 0), [items]);
  const activeItem = hoveredKey ? items.find((i) => i.key === hoveredKey) ?? null : null;

  const centerPrimary = activeItem ? `${activeItem.pct.toFixed(1)}%` : defaultCenterPrimary;
  const centerSecondary = activeItem ? activeItem.label : defaultCenterSecondary;

  const legendHighlightIndex = useMemo(() => {
    if (hoverSource !== 'legend' || !hoveredKey) return null;
    const idx = nonZeroItems.findIndex((i) => i.key === hoveredKey);
    return idx >= 0 ? idx : null;
  }, [hoverSource, hoveredKey, nonZeroItems]);

  const option = useMemo(() => {
    const tokens = getChartTokens(dark, accentHue);
    return {
      tooltip: {
        trigger: 'item' as const,
        ...tokens.tooltip,
        formatter: (params: { name: string; dataIndex: number }) => {
          const item = nonZeroItems[params.dataIndex];
          if (!item) return escapeHtml(params.name);
          return `<div style="font-weight:600;margin-bottom:2px">${escapeHtml(item.label)}</div>
            <div style="font-family:'JetBrains Mono',monospace;font-size:11px">
              ${escapeHtml(item.displayValue)} · ${item.pct.toFixed(1)}%
            </div>
            ${item.secondaryValue ? `<div style="opacity:0.75;font-size:11px">${escapeHtml(item.secondaryValue)}</div>` : ''}`;
        },
      },
      series: [
        {
          type: 'pie',
          radius: ['66%', '86%'],
          center: ['50%', '50%'],
          avoidLabelOverlap: false,
          padAngle: 2.5,
          itemStyle: {
            borderRadius: 4,
            borderColor: tokens.ringGapColor,
            borderWidth: 1.5,
          },
          emphasis: {
            focus: 'self' as const,
            scale: true,
            scaleSize: 4,
          },
          blur: {
            itemStyle: {
              opacity: 0.42,
            },
          },
          label: { show: false },
          labelLine: { show: false },
          data: nonZeroItems.map((item) => ({
            name: item.label,
            value: item.value,
            itemStyle: {
              color: item.color,
            },
          })),
        },
      ],
    };
  }, [nonZeroItems, dark, accentHue]);

  if (nonZeroItems.length === 0) {
    return (
      <div
        style={{ minHeight: `${height}px` }}
        className="flex items-center justify-center text-xs text-slate-500 dark:text-slate-400"
      >
        {emptyText}
      </div>
    );
  }

  const summaryText = items
    .filter((i) => i.value > 0)
    .slice(0, 6)
    .map((i) => `${i.label} ${i.pct.toFixed(1)}% (${i.displayValue})`)
    .join(', ');

  const ringSize = Math.min(height, 168);

  return (
    <div className="flex flex-col gap-3 min-w-0 w-full">
      <div
        className="relative mx-auto w-full shrink-0"
        style={{ height: `${ringSize}px`, maxWidth: `${ringSize}px` }}
      >
        <EChartPanel
          option={option}
          height={ringSize}
          dark={dark}
          ariaLabel={ariaLabel || `${defaultCenterSecondary} breakdown`}
          summaryText={summaryText}
          highlightIndex={legendHighlightIndex}
          onItemHover={(p) => {
            if (!p) {
              setHoveredKey(null);
              setHoverSource(null);
              return;
            }
            const item = nonZeroItems[p.dataIndex];
            setHoveredKey(item ? item.key : null);
            setHoverSource(item ? 'chart' : null);
          }}
          onItemClick={(p) => {
            const item = nonZeroItems[p.dataIndex];
            if (item && onSelect) onSelect(item);
          }}
        />
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-4 text-center">
          <div className="text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 leading-tight truncate max-w-[100px]">
            {centerPrimary}
          </div>
          <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400 truncate max-w-[96px] mt-0.5">
            {centerSecondary}
          </div>
        </div>
      </div>

      <div className="pt-2 border-t border-[var(--glass-line)] space-y-0.5 min-w-0 w-full">
        {items.map((item) => {
          const isHovered = hoveredKey === item.key;
          const isDimmed = Boolean(hoveredKey && !isHovered);
          const rowClass = `w-full min-w-0 min-h-[34px] md:min-h-[28px] flex items-center justify-between gap-2 px-2 py-1 rounded-[8px] text-xs transition-all text-left ${
            onSelect ? 'cursor-pointer' : 'cursor-default'
          } ${
            isHovered ? 'bg-[var(--glass-hover)]' : 'hover:bg-[var(--glass-hover)]'
          } ${isDimmed ? 'opacity-55' : 'opacity-100'}`;
          const rowInner = (
            <>
              <span className="flex items-center gap-2 min-w-0 flex-1">
                <span
                  className="w-2.5 h-2.5 rounded-[3px] shrink-0"
                  style={{ backgroundColor: item.color }}
                />
                <span className="font-medium text-slate-800 dark:text-slate-200 truncate" title={item.label}>
                  {item.label}
                </span>
              </span>
              <span className="flex flex-col sm:flex-row sm:items-center sm:gap-2.5 shrink-0 font-mono tabular-nums text-right leading-tight">
                <span className="font-semibold text-slate-900 dark:text-slate-100 sm:order-2 sm:w-12">
                  {item.pct.toFixed(1)}%
                </span>
                <span className="text-slate-600 dark:text-slate-400 text-[10px] sm:text-[11px] sm:order-1">
                  {item.displayValue}
                </span>
              </span>
            </>
          );
          if (onSelect) {
            return (
              <button
                key={item.key}
                type="button"
                title={`${item.label}: ${item.displayValue} (${item.pct.toFixed(1)}%)`}
                onMouseEnter={() => {
                  setHoverSource('legend');
                  setHoveredKey(item.key);
                }}
                onMouseLeave={() => {
                  setHoverSource(null);
                  setHoveredKey(null);
                }}
                onFocus={() => {
                  setHoverSource('legend');
                  setHoveredKey(item.key);
                }}
                onBlur={() => {
                  setHoverSource(null);
                  setHoveredKey(null);
                }}
                onClick={() => onSelect(item)}
                className={rowClass}
              >
                {rowInner}
              </button>
            );
          }
          return (
            <div
              key={item.key}
              tabIndex={0}
              title={`${item.label}: ${item.displayValue} (${item.pct.toFixed(1)}%)`}
              onMouseEnter={() => {
                setHoverSource('legend');
                setHoveredKey(item.key);
              }}
              onMouseLeave={() => {
                setHoverSource(null);
                setHoveredKey(null);
              }}
              onFocus={() => {
                setHoverSource('legend');
                setHoveredKey(item.key);
              }}
              onBlur={() => {
                setHoverSource(null);
                setHoveredKey(null);
              }}
              className={rowClass}
            >
              {rowInner}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface SparklineTileProps {
  label: string;
  value: string;
  deltaLabel?: string | null;
  deltaTone?: 'positive' | 'negative' | 'neutral';
  deltaDirection?: 'up' | 'down' | 'flat';
  deltaTitle?: string;
  series: number[];
  labels?: string[];
  color: string;
  formatPoint?: (val: number) => string;
}

export function SparklineMetricTile({
  label,
  value,
  deltaLabel,
  deltaTone = 'neutral',
  deltaDirection,
  deltaTitle,
  series,
  labels = [],
  color,
  formatPoint,
}: SparklineTileProps) {
  const gradId = useId().replace(/:/g, '');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const finiteSeries = series.map((v) => (Number.isFinite(v) ? v : 0));
  const safeSeries = finiteSeries.length >= 2 ? finiteSeries : finiteSeries.length === 1 ? [finiteSeries[0], finiteSeries[0]] : [0, 0];
  const minVal = Math.min(...safeSeries);
  const maxVal = Math.max(...safeSeries);
  const span = maxVal - minVal || 1;
  const width = 140;
  const height = 40;
  const padX = 4;
  const padY = 5;

  const coords = safeSeries.map((v, idx) => {
    const x = padX + (idx / Math.max(1, safeSeries.length - 1)) * (width - padX * 2);
    const y = padY + (1 - (v - minVal) / span) * (height - padY * 2);
    return { x, y, val: v, label: labels[idx] ?? `#${idx + 1}` };
  });

  const linePath = coords.reduce((acc, pt, i) => {
    if (i === 0) return `M ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`;
    const prev = coords[i - 1];
    const cx = ((prev.x + pt.x) / 2).toFixed(1);
    return `${acc} C ${cx} ${prev.y.toFixed(1)}, ${cx} ${pt.y.toFixed(1)}, ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`;
  }, '');

  const areaPath = `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${height} L ${coords[0].x.toFixed(1)} ${height} Z`;
  const activeCoord = hoverIdx !== null && coords[hoverIdx] ? coords[hoverIdx] : coords[coords.length - 1];

  const deltaColorClass =
    deltaTone === 'positive'
      ? 'text-emerald-700 dark:text-emerald-400'
      : deltaTone === 'negative'
        ? 'text-rose-600 dark:text-rose-400'
        : 'text-slate-500 dark:text-slate-400';

  return (
    <div className="flex flex-col justify-between min-w-0">
      <div>
        <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400 truncate">{label}</div>
        <div className="text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1 truncate">
          {hoverIdx !== null && coords[hoverIdx] && formatPoint ? formatPoint(coords[hoverIdx].val) : value}
        </div>
        <div
          title={deltaTitle}
          className={`text-[11px] font-medium font-mono tabular-nums mt-0.5 inline-flex items-center gap-1 max-w-full ${deltaColorClass}`}
        >
          {hoverIdx === null && deltaDirection === 'up' && <ArrowUpRight className="w-3 h-3 shrink-0" aria-hidden="true" />}
          {hoverIdx === null && deltaDirection === 'down' && <ArrowDownRight className="w-3 h-3 shrink-0" aria-hidden="true" />}
          {hoverIdx === null && deltaDirection === 'flat' && <ArrowRight className="w-3 h-3 shrink-0" aria-hidden="true" />}
          <span className="truncate">
            {hoverIdx !== null && coords[hoverIdx] ? coords[hoverIdx].label : deltaLabel || 'Current window'}
          </span>
        </div>
      </div>

      <div className="mt-2.5 h-10 w-full">
        <svg
          role="img"
          aria-label={`${label} trend sparkline: ${value}`}
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-full overflow-visible"
          preserveAspectRatio="none"
          onMouseLeave={() => setHoverIdx(null)}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity="0.34" />
              <stop offset="100%" stopColor={color} stopOpacity="0.02" />
            </linearGradient>
          </defs>
          <path d={areaPath} fill={`url(#${gradId})`} />
          <path d={linePath} fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" />
          <circle
            cx={activeCoord.x}
            cy={activeCoord.y}
            r={hoverIdx !== null ? 3.5 : 2.5}
            fill={color}
          />
          {coords.map((pt, idx) => (
            <rect
              key={idx}
              x={Math.max(0, pt.x - width / (coords.length * 2))}
              y={0}
              width={width / Math.max(1, coords.length)}
              height={height}
              fill="transparent"
              onMouseEnter={() => setHoverIdx(idx)}
            />
          ))}
        </svg>
      </div>
    </div>
  );
}
