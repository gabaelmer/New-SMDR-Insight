import * as echarts from 'echarts';
import { useEffect, useRef } from 'react';

interface EChartPanelProps {
  option: echarts.EChartsCoreOption;
  height?: number;
  dark?: boolean;
}

export function EChartPanel({ option, height = 280, dark = false }: EChartPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = echarts.init(el, dark ? 'dark' : undefined);
    chartRef.current = chart;

    const observer = new ResizeObserver(() => {
      chart.resize();
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, [dark]);

  useEffect(() => {
    if (!chartRef.current) return;
    chartRef.current.setOption(
      {
        backgroundColor: 'transparent',
        ...option,
      },
      true
    );
  }, [option, dark]);

  return <div ref={containerRef} style={{ height: `${height}px`, width: '100%' }} />;
}
