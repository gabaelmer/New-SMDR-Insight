import { BarChart, GaugeChart, LineChart, PieChart } from 'echarts/charts';
import {
  GraphicComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TooltipComponent,
} from 'echarts/components';
import * as echarts from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { useEffect, useRef } from 'react';
import { getAccentHex } from '../lib/theme.ts';
import type { UiThemeSettings } from '../types/smdr.ts';

echarts.use([
  BarChart,
  LineChart,
  PieChart,
  GaugeChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  MarkLineComponent,
  GraphicComponent,
  CanvasRenderer,
]);

export interface ChartClickPayload {
  name: string;
  seriesName?: string;
  dataIndex: number;
  value?: unknown;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.trim().replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return hex;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

interface EChartPanelProps {
  option: echarts.EChartsCoreOption;
  height?: number;
  dark?: boolean;
  className?: string;
  ariaLabel?: string;
  summaryText?: string;
  highlightIndex?: number | null;
  onItemClick?: (payload: ChartClickPayload) => void;
  onItemHover?: (payload: ChartClickPayload | null) => void;
}

/**
 * Shared layout preset for vertical bar/line charts with legends so category labels
 * and legend items never overlap at desktop or mobile widths.
 */
export function buildBarChartLayout(tokens: { textSecondary: string; axisLine: string; gridLine: string }, options?: {
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
  legendTop?: number;
  legendFontSize?: number;
  maxLabelWidth?: number;
  rotate?: number;
}) {
  const legendFontSize = options?.legendFontSize ?? 11;
  return {
    legend: {
      top: options?.legendTop ?? 0,
      left: 'center' as const,
      type: 'scroll' as const,
      textStyle: { color: tokens.textSecondary, fontSize: legendFontSize },
      itemWidth: 12,
      itemHeight: 8,
      itemGap: 12,
    },
    grid: {
      top: options?.top ?? 34,
      right: options?.right ?? 12,
      bottom: options?.bottom ?? 28,
      left: options?.left ?? 48,
      containLabel: true,
    },
    xAxisLabel: {
      color: tokens.textSecondary,
      fontSize: 10,
      interval: 0,
      width: options?.maxLabelWidth ?? 86,
      overflow: 'truncate' as const,
      rotate: options?.rotate ?? 0,
    },
  };
}

export function getChartTokens(dark: boolean, accentHue: UiThemeSettings['accentHue'] = 'teal') {
  const accentPrimary = getAccentHex(accentHue);
  const brightPalette =
    accentHue === 'sky'
      ? ['#38bdf8', '#2dd4bf', '#818cf8', '#f59e0b', '#fb7185', '#a78bfa']
      : accentHue === 'purple'
        ? ['#c084fc', '#2dd4bf', '#38bdf8', '#f59e0b', '#fb7185', '#34d399']
        : accentHue === 'emerald'
          ? ['#34d399', '#38bdf8', '#818cf8', '#f59e0b', '#fb7185', '#2dd4bf']
          : accentHue === 'wood'
            ? ['#e0a56d', '#c9884f', '#f0c492', '#f59e0b', '#fb7185', '#b89a78']
            : accentHue === 'burgundy'
              ? ['#f07190', '#fb7185', '#f59e0b', '#38bdf8', '#c084fc', '#2dd4bf']
              : ['#2dd4bf', '#38bdf8', '#818cf8', '#f59e0b', '#fb7185', '#a78bfa'];

  const lightPalette =
    accentHue === 'sky'
      ? ['#0284c7', '#0f766e', '#4f46e5', '#d97706', '#e11d48', '#7c3aed']
      : accentHue === 'purple'
        ? ['#7e22ce', '#0f766e', '#0284c7', '#d97706', '#e11d48', '#059669']
        : accentHue === 'emerald'
          ? ['#059669', '#0284c7', '#4f46e5', '#d97706', '#e11d48', '#0d9488']
          : accentHue === 'wood'
            ? ['#8a5328', '#b0723b', '#633818', '#b45309', '#be123c', '#7c5c43']
            : accentHue === 'burgundy'
              ? ['#881337', '#be123c', '#9f1239', '#b45309', '#0284c7', '#0f766e']
              : ['#0f766e', '#0284c7', '#4f46e5', '#d97706', '#e11d48', '#7c3aed'];

  return {
    accentPrimary,
    accentBright: brightPalette[0],
    palette: dark ? brightPalette : lightPalette,
    textPrimary: dark ? '#f1f5f9' : '#0f172a',
    textSecondary: dark ? '#94a3b8' : '#475569',
    textMuted: dark ? '#64748b' : '#64748b',
    gridLine: dark ? 'rgba(148, 163, 184, 0.11)' : 'rgba(15, 23, 42, 0.08)',
    axisLine: dark ? 'rgba(148, 163, 184, 0.18)' : 'rgba(15, 23, 42, 0.14)',
    trackBg: dark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(15, 23, 42, 0.08)',
    ringGapColor: dark ? '#0b1220' : '#f8fafc',
    tooltip: {
      backgroundColor: dark ? 'rgba(11, 18, 32, 0.96)' : 'rgba(255, 255, 255, 0.97)',
      borderColor: dark ? 'rgba(148, 163, 184, 0.22)' : 'rgba(15, 23, 42, 0.12)',
      borderWidth: 1,
      textStyle: {
        color: dark ? '#f1f5f9' : '#0f172a',
        fontSize: 12,
        fontFamily: '"DM Sans", sans-serif',
      },
      extraCssText: dark
        ? 'border-radius: 12px; box-shadow: 0 12px 32px rgba(0,0,0,0.55); backdrop-filter: blur(12px);'
        : 'border-radius: 12px; box-shadow: 0 12px 30px rgba(15,23,42,0.14); backdrop-filter: blur(12px);',
    },
  };
}

export function EChartPanel({
  option,
  height = 280,
  dark = false,
  className = '',
  ariaLabel,
  summaryText,
  highlightIndex = null,
  onItemClick,
  onItemHover,
}: EChartPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const clickHandlerRef = useRef(onItemClick);
  const hoverHandlerRef = useRef(onItemHover);
  const prevLegendHighlightRef = useRef<number | null>(null);

  clickHandlerRef.current = onItemClick;
  hoverHandlerRef.current = onItemHover;

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = echarts.init(el, dark ? 'dark' : undefined);
    chartRef.current = chart;
    prevLegendHighlightRef.current = null;

    chart.on('click', (params: Record<string, unknown>) => {
      if (!clickHandlerRef.current) return;
      clickHandlerRef.current({
        name: String(params.name ?? ''),
        seriesName: typeof params.seriesName === 'string' ? params.seriesName : undefined,
        dataIndex: typeof params.dataIndex === 'number' ? params.dataIndex : 0,
        value: params.value,
      });
    });

    chart.on('mouseover', (params: Record<string, unknown>) => {
      if (!hoverHandlerRef.current) return;
      hoverHandlerRef.current({
        name: String(params.name ?? ''),
        seriesName: typeof params.seriesName === 'string' ? params.seriesName : undefined,
        dataIndex: typeof params.dataIndex === 'number' ? params.dataIndex : 0,
        value: params.value,
      });
    });

    chart.on('globalout', () => {
      if (hoverHandlerRef.current) {
        hoverHandlerRef.current(null);
      }
    });

    const observer = new ResizeObserver(() => {
      if (!chart.isDisposed()) {
        chart.resize();
      }
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      if (!chart.isDisposed()) {
        chart.dispose();
      }
      chartRef.current = null;
    };
  }, [dark]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || chart.isDisposed()) return;
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    chart.setOption(
      {
        backgroundColor: 'transparent',
        animation: !prefersReducedMotion,
        animationDuration: prefersReducedMotion ? 0 : 360,
        animationEasing: 'cubicOut',
        ...option,
      },
      true
    );
    prevLegendHighlightRef.current = null;
  }, [option, dark]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || chart.isDisposed()) return;
    const prev = prevLegendHighlightRef.current;
    if (prev !== null && prev !== highlightIndex) {
      chart.dispatchAction({ type: 'downplay', seriesIndex: 0, dataIndex: prev });
    }
    if (typeof highlightIndex === 'number' && highlightIndex >= 0) {
      chart.dispatchAction({ type: 'highlight', seriesIndex: 0, dataIndex: highlightIndex });
    }
    prevLegendHighlightRef.current = typeof highlightIndex === 'number' && highlightIndex >= 0 ? highlightIndex : null;
  }, [highlightIndex, option, dark]);

  const computedLabel = summaryText
    ? `${ariaLabel || 'Chart'}. ${summaryText}`
    : ariaLabel || 'Data visualization chart';

  return (
    <div
      ref={containerRef}
      role="img"
      aria-label={computedLabel}
      style={{ height: `${height}px`, width: '100%' }}
      className={`${onItemClick ? 'cursor-pointer' : ''} ${className}`}
    />
  );
}
