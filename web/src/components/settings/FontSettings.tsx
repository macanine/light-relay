import type { MessageKey } from '../../i18n/catalog';
import React from 'react';
import type { SelectOptionItem } from '@/components/ui/select';
import { Button } from '@/components/ui/button';

import { useT } from '../../i18n';
import { useDeviceFonts, useFontLibrary, useFontRoles, useLocalFonts } from '../../hooks/useFonts';
import { registerLibraryFont } from '../../theme/fontLibrary';
import { isFontAvailable, type LocalFont } from '../../theme/localFonts';
import {
  BUILT_IN_FONTS,
  FONT_ROLES,
  builtInRef,
  fontStackFor,
  libraryRef,
  localFamilyOf,
  localRef,
  withDeviceFonts,
  type FontRole,
  type InstalledFont,
} from '../../types/fonts';
import { SearchSelect } from '../common/SearchSelect';
import { SettingRow } from '../common/SettingRow';
import { useToast } from '../feedback';
import styles from './FontSettings.module.css';

const ROLE_LABEL_KEYS: Record<FontRole, { label: MessageKey; description: MessageKey }> = {
  ui: { label: 'omc.font_ui', description: 'omc.font_ui_desc' },
  mono: { label: 'omc.font_mono', description: 'omc.font_mono_desc' },
};



/**
 * FontSettings is the typeface half of the appearance group: the two role pickers, the fonts
 * on this device, and the entry to the font library behind them.
 *
 * It follows the shape WordPress's Font Library settled on - one library of installed
 * families, filled by uploading files or by installing from Google Fonts, from which each
 * typographic role is chosen - because it keeps "which fonts this deployment has" apart
 * from "which font this role uses". Installing does not switch anything, and switching
 * never downloads anything: every family in a picker is already stored here or on the
 * device, so a choice repaints the console on the frame it is made.
 *
 * The library is managed in a dialog rather than inline. Choosing a role is the frequent
 * act and belongs on the page; maintaining the library is occasional, and a list of
 * families with their own actions would make a settings page of one-line rows grow a
 * panel no other setting has.
 */
export const FontSettings: React.FC = () => {
  const t = useT();
  const toast = useToast();
  const library = useFontLibrary();
  const local = useLocalFonts();
  const fonts = React.useMemo(() => library.data ?? [], [library.data]);

  // Each picker option draws its family's own name in that family. That is the preview: the
  // browser fetches only the slices those few characters need.
  React.useEffect(() => {
    fonts.forEach((font) => registerLibraryFont(font));
  }, [fonts]);

  return (
    <>
      {FONT_ROLES.map((role) => (
        <SettingRow
          key={role}
          label={t(ROLE_LABEL_KEYS[role].label)}
          description={t(ROLE_LABEL_KEYS[role].description)}
          control={<FontPicker role={role} fonts={fonts} localFonts={local.fonts} />}
        />
      ))}
      {local.isListable && (
        <SettingRow
          label={t('omc.font_local')}
          description={t(local.isComplete ? 'omc.font_local_all' : 'omc.font_local_common', { n: local.fonts.length })}
          control={!local.isComplete && (
            <Button
              loading={local.isListing}
              onClick={() => { void local.listAll().then((isListed) => { if (!isListed) toast.error(t('omc.font_local_denied')); }); }}
            >
              {t('omc.font_local_list_all')}
            </Button>
          )}
        />
      )}
    </>
  );
};

type FontOption = SelectOptionItem<string> & { searchText: string };

function fontOption(value: string, name: string, stack: string, label: React.ReactNode = name): FontOption {
  return { value, title: name, searchText: name, label: <span style={{ fontFamily: stack }}>{label}</span> };
}

/**
 * One role's picker: the built-ins, the library, and the families on this device. The mono
 * role lists only the device's monospaced families, though a family typed by name is offered
 * to either role.
 *
 * A built-in or library family is the shared choice and follows the operator to every device.
 * A device family is kept by this browser alone and stands over the shared choice here; picking
 * a shared one again hands the role back to it.
 */
const FontPicker: React.FC<{ role: FontRole; fonts: readonly InstalledFont[]; localFonts: readonly LocalFont[] }> = ({ role, fonts, localFonts }) => {
  const t = useT();
  const { value: shared, loaded, setRole } = useFontRoles();
  const { device, setDeviceFont } = useDeviceFonts();
  const value = withDeviceFonts(shared, device);
  const [query, setQuery] = React.useState('');
  const choose = (next: string) => {
    setQuery('');
    const family = localFamilyOf(next);
    setDeviceFont(role, family);
    if (family === undefined && next !== shared[role]) void setRole(role, next);
  };

  const options = React.useMemo(() => {
    const builtIns = BUILT_IN_FONTS.map((font) => fontOption(builtInRef(font.id), t(font.nameKey), font.stack));
    const installed = fonts.map((font) => fontOption(libraryRef(font.id), font.family, fontStackFor(libraryRef(font.id), role, fonts)));
    const families = localFonts.filter((font) => role === 'ui' || font.isMonospace).map((font) => font.family);
    const chosen = localFamilyOf(value[role]);
    if (chosen !== undefined && !families.includes(chosen)) families.unshift(chosen);
    const typed = query.trim();
    const isKnown = (family: string) => families.some((candidate) => candidate.toLocaleLowerCase() === family.toLocaleLowerCase());
    const onDevice = families.map((family) => fontOption(localRef(family), family, fontStackFor(localRef(family), role, fonts)));
    if (typed && !isKnown(typed) && isFontAvailable(typed)) {
      onDevice.unshift(fontOption(localRef(typed), typed, fontStackFor(localRef(typed), role, fonts), t('omc.font_local_use', { family: typed })));
    }
    const groups = [
      { label: t('omc.font_group_builtin'), options: builtIns },
      { label: t('omc.font_group_library'), options: installed },
      { label: t('omc.font_group_local'), options: onDevice },
    ];
    return groups.filter((group) => group.options.length > 0);
  }, [fonts, localFonts, query, role, t, value]);

  return (
    <SearchSelect<string, FontOption>
      className={styles.picker}
      label={t(ROLE_LABEL_KEYS[role].label)}
      value={value[role]}
      disabled={!loaded}
      onChange={choose}
      onOpenChange={(isOpen) => { if (!isOpen) setQuery(''); }}
      showSearch={{ searchValue: query, onSearch: setQuery, optionFilterProp: 'searchText' }}
      popupMatchSelectWidth={false}
      options={options as unknown as FontOption[]}
    />
  );
};

