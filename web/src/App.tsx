import React from 'react';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthGate } from './components/common/AuthGate';
import { RouteErrorPage } from './components/common/RouteErrorPage';
import { ConfirmDialogHost, Toaster } from './components/feedback';
import { ShellLoading } from './components/common/ShellLoading';
import {
  ApiKeysPage,
  AppLayout,
  AuditPage,
  ChannelsPage,
  DashboardPage,
  InsightsPage,
  ModelsPage,
  PlaygroundPage,
  PricingPage,
  RankingPage,
  RequestsPage,
  RoutingPage,
  SessionsPage,
  SettingsPage,
  TrendsPage,
} from './routePages';
import { ThemeProvider } from './theme/ThemeContext';
import { I18nProvider } from './i18n';
import { TokenDisplayProvider } from './types/tokenDisplayContext';
import { useScrollSmoothing } from './hooks/useScrollSmoothing';
import { MotionPreferenceSync, MotionProvider } from './hooks/useReducedMotionPreference';
import { useConsoleFonts } from './hooks/useFonts';
import { DEFAULT_SWR_STALE_TIME_MS } from './api/queryKeys';
import { TimeZoneProvider } from './utils/TimeZoneProvider';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: DEFAULT_SWR_STALE_TIME_MS,
      gcTime: 5 * 60_000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

export const App: React.FC = () => (
  <QueryClientProvider client={queryClient}>
    <I18nProvider>
      <ThemeProvider>
        <ThemedShell />
      </ThemeProvider>
    </I18nProvider>
  </QueryClientProvider>
);

const ScrollSmoothingSync: React.FC = () => {
  useScrollSmoothing();
  return null;
};

const FontSync: React.FC = () => {
  useConsoleFonts();
  return null;
};

const ThemedShell: React.FC = () => (
  <MotionProvider>
    <ScrollSmoothingSync />
    <Toaster />
    <ConfirmDialogHost />
    <TokenDisplayProvider>
      <AppRoutes />
    </TokenDisplayProvider>
  </MotionProvider>
);

const AppRoutes: React.FC = () => {
  const router = React.useMemo(() => createBrowserRouter([
    {
      path: '/',
      element: (
        <React.Suspense fallback={<ShellLoading />}>
          <AppLayout />
        </React.Suspense>
      ),
      errorElement: <RouteErrorPage />,
      children: [
        { index: true, element: <Navigate to="/dashboard" replace /> },
        { path: 'dashboard', element: <DashboardPage /> },
        { path: 'playground', element: <PlaygroundPage /> },
        { path: 'channels', element: <ChannelsPage /> },
        { path: 'models', element: <ModelsPage /> },
        { path: 'api-keys', element: <ApiKeysPage /> },
        { path: 'routing', element: <RoutingPage /> },
        { path: 'sessions', element: <SessionsPage /> },
        { path: 'requests', element: <RequestsPage /> },
        { path: 'audit', element: <AuditPage /> },
        { path: 'insights', element: <InsightsPage /> },
        { path: 'trends', element: <TrendsPage /> },
        { path: 'ranking', element: <RankingPage /> },
        { path: 'pricing', element: <PricingPage /> },
        { path: 'settings', element: <SettingsPage /> },
        // Addresses the previous console used, so bookmarks keep working.
        { path: 'logs', element: <Navigate to="/requests" replace /> },
        { path: 'keys', element: <Navigate to="/api-keys" replace /> },
        { path: '*', element: <Navigate to="/dashboard" replace /> },
      ],
    },
  ]), []);

  return (
    <AuthGate>
      <MotionPreferenceSync />
      <FontSync />
      <TimeZoneProvider fallback={<ShellLoading />}>
        <RouterProvider router={router} />
      </TimeZoneProvider>
    </AuthGate>
  );
};
