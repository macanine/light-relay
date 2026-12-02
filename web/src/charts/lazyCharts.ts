import { createNamedLoader, lazyRoute } from '../utils/routeLoader';
import type { DashboardTrendChartProps } from './DashboardTrendChart';
import type { ModelTokenTrendProps } from './ModelTokenTrend';

/**
 * Shared preloadable loaders for lazy chart modules across Dashboard, Insights and Trends.
 *
 * Centralizing these loaders lets `routePreload` settle both the route module and its nested
 * chart modules in parallel, so `lazyRoute` renders charts synchronously on first mount without
 * triggering nested `React.lazy` Suspense fallbacks.
 */

export const loadDashboardTrendChart = createNamedLoader(
  () => import('./DashboardTrendChart'),
  'DashboardTrendChart',
);
export const LazyDashboardTrendChart = lazyRoute<DashboardTrendChartProps>(loadDashboardTrendChart);

export const loadModelTokenTrend = createNamedLoader(
  () => import('./ModelTokenTrend'),
  'ModelTokenTrend',
);
export const LazyModelTokenTrend = lazyRoute<ModelTokenTrendProps>(loadModelTokenTrend);

export function preloadDashboardCharts(): Promise<unknown> {
  return loadModelTokenTrend();
}
