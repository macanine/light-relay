export interface AppConfig {
  basePath: string;
  apiBaseUrl: string;
  mediaBaseUrl: string;
  appName: string;
  /** Light Relay has no public demonstration build; kept so shared components read one shape. */
  demo: boolean;
  version?: string;
  defaultLanguage?: string;
}

/** The console is served from the gateway's own root, with the admin API beside it. */
export function getAppConfig(): AppConfig {
  return {
    basePath: '',
    apiBaseUrl: '/admin/v1',
    mediaBaseUrl: '/media',
    appName: 'Light Relay',
    demo: false,
  };
}
