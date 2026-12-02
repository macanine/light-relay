import { bindActiveRouteRegistry, createRouteRegistry, type RouteDescriptor, type RoutePrefetchContext } from './performance/routeContract';
import {
  loadApiKeysPage,
  loadAppLayout,
  loadAuditPage,
  loadChannelsPage,
  loadDashboardPage,
  loadInsightsPage,
  loadModelsPage,
  loadPlaygroundPage,
  loadPricingPage,
  loadRankingPage,
  loadRequestsPage,
  loadRoutingPage,
  loadSessionsPage,
  loadSettingsPage,
  loadTrendsPage,
} from './routePages';

/**
 * Declarative route registry for the console's views: the frame each route draws while its code
 * downloads, and the chunk that hover intent warms before the click lands.
 */
export const ROUTE_DESCRIPTORS: readonly RouteDescriptor[] = [
  { path: '/dashboard', priority: 'critical', loadingBody: 'dashboard', preloadChunk: loadDashboardPage },
  { path: '/requests', priority: 'high', loadingBody: 'table', preloadChunk: loadRequestsPage },
  { path: '/insights', priority: 'high', loadingBody: 'insights', preloadChunk: loadInsightsPage },
  { path: '/trends', priority: 'high', loadingBody: 'trends', preloadChunk: loadTrendsPage },
  { path: '/ranking', priority: 'normal', loadingBody: 'ranking', preloadChunk: loadRankingPage },
  { path: '/pricing', priority: 'normal', loadingBody: 'table', preloadChunk: loadPricingPage },
  { path: '/channels', priority: 'normal', loadingBody: 'directory', preloadChunk: loadChannelsPage },
  { path: '/models', priority: 'normal', loadingBody: 'directory', preloadChunk: loadModelsPage },
  { path: '/api-keys', priority: 'normal', loadingBody: 'directory', preloadChunk: loadApiKeysPage },
  { path: '/routing', priority: 'normal', loadingBody: 'routing', preloadChunk: loadRoutingPage },
  { path: '/sessions', priority: 'normal', loadingBody: 'table', preloadChunk: loadSessionsPage },
  { path: '/audit', priority: 'normal', loadingBody: 'directory', preloadChunk: loadAuditPage },
  { path: '/playground', priority: 'normal', loadingBody: 'workspace', preloadChunk: loadPlaygroundPage },
  { path: '/settings', priority: 'normal', loadingBody: 'settings', preloadChunk: loadSettingsPage },
];

export const consoleRouteRegistry = createRouteRegistry(ROUTE_DESCRIPTORS);
bindActiveRouteRegistry(consoleRouteRegistry);

export function preloadRoute(path: string): void {
  void consoleRouteRegistry.preloadChunk(path);
}

export function warmRouteIntent(path: string, context?: RoutePrefetchContext): void {
  consoleRouteRegistry.warmIntent(path, context);
}

export function currentConsolePathname(): string {
  if (typeof window === 'undefined') return '/dashboard';
  return window.location.pathname || '/';
}

/** Starts downloading the shell and the landing route's chunks while the session is verified. */
export function preloadBootChunks(pathname = currentConsolePathname()): void {
  void loadAppLayout().catch(() => undefined);
  void consoleRouteRegistry.preloadChunk(pathname);
}

/** Retry policy shared by the trends page's reads. */
export function retryTrendsQuery(count: number): boolean {
  return count < 2;
}
