import React from 'react';
import { DesktopOutlined, MoonOutlined, SunOutlined } from '../icons';
import { useT, type MessageKey } from '../../i18n';
import { useTheme } from '../../theme/ThemeContext';
import type { ThemeModePreference } from '../../theme/themePreference';
import { HeaderAction } from './HeaderAction';

const MODE_ICONS: Record<ThemeModePreference, React.ReactNode> = {
  light: <SunOutlined />,
  dark: <MoonOutlined />,
  system: <DesktopOutlined />,
};

const MODE_LABEL_KEYS: Record<ThemeModePreference, MessageKey> = {
  light: 'omc.theme_mode_light',
  dark: 'omc.theme_mode_dark',
  system: 'omc.theme_mode_system',
};

/** The theme switch shared by the shell header and the sign-in page. */
export const PreferenceMenus: React.FC = () => {
  const t = useT();
  const { modePreference, cycleModePreference } = useTheme();
  return (
    <HeaderAction
      label={t('header.theme_state', { mode: t(MODE_LABEL_KEYS[modePreference]) })}
      tooltip={t('header.theme')}
      icon={MODE_ICONS[modePreference]}
      onClick={cycleModePreference}
    />
  );
};
