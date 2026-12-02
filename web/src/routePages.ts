import { createNamedLoader, lazyRoute } from './utils/routeLoader';

export const loadAppLayout = createNamedLoader(() => import('./components/common/AppLayout'), 'AppLayout');
export const AppLayout = lazyRoute(loadAppLayout);

export const loadDashboardPage = createNamedLoader(() => import('./pages/DashboardPage'), 'DashboardPage');
export const DashboardPage = lazyRoute(loadDashboardPage);

export const loadPlaygroundPage = createNamedLoader(() => import('./pages/playground/PlaygroundPage'), 'PlaygroundPage');
export const PlaygroundPage = lazyRoute(loadPlaygroundPage);

export const loadChannelsPage = createNamedLoader(() => import('./pages/ChannelsPage'), 'ChannelsPage');
export const ChannelsPage = lazyRoute(loadChannelsPage);

export const loadModelsPage = createNamedLoader(() => import('./pages/ModelsPage'), 'ModelsPage');
export const ModelsPage = lazyRoute(loadModelsPage);

export const loadApiKeysPage = createNamedLoader(() => import('./pages/ApiKeysPage'), 'ApiKeysPage');
export const ApiKeysPage = lazyRoute(loadApiKeysPage);

export const loadRoutingPage = createNamedLoader(() => import('./pages/routing/RoutingPage'), 'RoutingPage');
export const RoutingPage = lazyRoute(loadRoutingPage);

export const loadSessionsPage = createNamedLoader(() => import('./pages/SessionsPage'), 'SessionsPage');
export const SessionsPage = lazyRoute(loadSessionsPage);

export const loadRequestsPage = createNamedLoader(() => import('./pages/RequestsPage'), 'RequestsPage');
export const RequestsPage = lazyRoute(loadRequestsPage);

export const loadAuditPage = createNamedLoader(() => import('./pages/AuditPage'), 'AuditPage');
export const AuditPage = lazyRoute(loadAuditPage);

export const loadInsightsPage = createNamedLoader(() => import('./pages/insights/InsightsPage'), 'InsightsPage');
export const InsightsPage = lazyRoute(loadInsightsPage);

export const loadTrendsPage = createNamedLoader(() => import('./pages/trends/TrendsPage'), 'TrendsPage');
export const TrendsPage = lazyRoute(loadTrendsPage);

export const loadRankingPage = createNamedLoader(() => import('./pages/ranking/RankingPage'), 'RankingPage');
export const RankingPage = lazyRoute(loadRankingPage);

export const loadPricingPage = createNamedLoader(() => import('./pages/pricing/PricingPage'), 'PricingPage');
export const PricingPage = lazyRoute(loadPricingPage);

export const loadSettingsPage = createNamedLoader(() => import('./pages/SettingsPage'), 'SettingsPage');
export const SettingsPage = lazyRoute(loadSettingsPage);
