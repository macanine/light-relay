import React from 'react';
import { Button } from '@/components/ui/button';
import { GithubOutlined, LogoutOutlined, ReloadOutlined } from '../icons';
import { useIsPhoneViewport } from '../../hooks/useIsPhoneViewport';
import { useTheme } from '../../theme/ThemeContext';
import { ActionMenu } from './ActionMenu';
import { HeaderAction } from './HeaderAction';
import { PreferenceMenus } from './PreferenceMenus';
import { useT } from '../../i18n';

const REPOSITORY_URL = 'https://github.com/macanine/light-relay';

interface HeaderNavProps {
  isDiscovering?: boolean;
  onDiscover?: () => void;
  onLogout?: () => void;
  isLoggingOut?: boolean;
}

/** The shell's right-hand actions: repository, refresh, theme, sign out. */
export const HeaderNav: React.FC<HeaderNavProps> = ({ isDiscovering = false, onDiscover, onLogout, isLoggingOut = false }) => {
  const t = useT();
  const isPhone = useIsPhoneViewport();
  const { modePreference, setModePreference } = useTheme();

  if (isPhone) {
    return (
      <div className="app-header-actions">
        <Button variant="ghost" icon={<ReloadOutlined />} loading={isDiscovering} onClick={onDiscover} aria-label={t('header.refresh_all')} />
        <ActionMenu label={t('header.tools')}>
          <span className="action-menu-label">{t('header.theme')}</span>
          {(['light', 'dark', 'system'] as const).map((mode) => (
            <Button key={mode} variant="ghost" aria-pressed={modePreference === mode} onClick={() => setModePreference(mode)}>
              {t(`omc.theme_mode_${mode}`)}
            </Button>
          ))}
          <Button variant="ghost" icon={<GithubOutlined />} href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer">
            {t('header.open_repository')}
          </Button>
          <Button variant="ghost" icon={<LogoutOutlined />} loading={isLoggingOut} onClick={onLogout}>{t('header.logout')}</Button>
        </ActionMenu>
      </div>
    );
  }

  return (
    <div className="app-header-actions">
      <HeaderAction label={t('header.open_repository')} icon={<GithubOutlined />} href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer" />
      <span className="app-header-divider" aria-hidden="true" />
      <HeaderAction label={t('header.refresh_all')} icon={<ReloadOutlined />} loading={isDiscovering} onClick={onDiscover} />
      <PreferenceMenus />
      <HeaderAction className="header-logout" tone="muted" label={t('header.logout')} icon={<LogoutOutlined />} loading={isLoggingOut} onClick={onLogout} />
    </div>
  );
};
