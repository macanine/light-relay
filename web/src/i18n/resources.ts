import type { Catalog } from './catalog';
import type { Lang } from './language';
import zh from './locales/zh';

/** The console reads Simplified Chinese only. */
export const CATALOGS: Record<Lang, Catalog | (() => Promise<Catalog>)> = {
  zh,
};
