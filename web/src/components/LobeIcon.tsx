import React, { memo } from 'react';
import { resolveProviderArtwork, type CustomIcon } from '../types/customIcons';
import { resolveMarkArtworks, resolveProviderMark, resolveCredentialMark, type ProviderBrandIdentity, type ProviderBrandSources, type BrandMark } from '../types/brandMark';
import type { CredentialBrandIdentity } from '../types/credentialIdentity';
import { MarkArtwork } from './common/MarkArtwork';
import { CloudServerOutlined } from './icons';

interface LobeIconProps {
  iconId?: string;
  size?: number | string;
  className?: string;
  style?: React.CSSProperties;
  variant?: 'color' | 'mono';
  loading?: 'eager' | 'lazy';
}

export const LobeIcon = memo(function LobeIcon({ iconId, ...props }: LobeIconProps) {
  return <BrandArtwork mark={{ iconId }} {...props} />;
});

export interface ProviderBrandIconProps extends Omit<LobeIconProps, 'iconId'> {
  mark: BrandMark;
}

/** Semantic resolvers carry identity evidence alongside the selected artwork. */
export function ProviderBrandIcon(props: ProviderBrandIconProps) {
  return <BrandArtwork {...props} />;
}

/** A configured connection, distinct from the protocol or a credential-provider identity. */
export function ProviderMark({ provider, sources, ...props }: Omit<ProviderBrandIconProps, 'mark'> & { provider: ProviderBrandIdentity; sources: ProviderBrandSources }) {
  return <ProviderBrandIcon mark={resolveProviderMark(provider, sources)} {...props} />;
}

/**
 * A credential's mark, from an identity that already names the portal which issued it.
 *
 * Portal canonicalization happens in the projection that holds the credential, so a surface
 * cannot draw the whole plugin's logo for a credential one of its portals issued.
 */
export function CredentialMark({ credential, pluginLogos, ...props }: Omit<ProviderBrandIconProps, 'mark'> & {
  credential: CredentialBrandIdentity;
  pluginLogos?: ProviderBrandSources['pluginLogos'];
}) {
  return <ProviderBrandIcon mark={resolveCredentialMark(credential, pluginLogos)} {...props} />;
}

function BrandArtwork(props: ProviderBrandIconProps & { isPluginOwned?: boolean; isOwnershipUnknown?: boolean }) {
  // The library is needed only for a selected custom reference, not for every catalog mark.
  const selected = resolveProviderArtwork(props.mark.iconId, props.mark.fallbackIconId, Boolean(props.mark.logo), Boolean(props.isPluginOwned), Boolean(props.mark.isIdentityUnknown || props.isOwnershipUnknown));
  void selected;
  return <ResolvedBrandArtwork {...props} />;
}

function ResolvedBrandArtwork({ mark, size = 24, className, style, loading, variant, customIcons, isPluginOwned, isOwnershipUnknown }: React.ComponentProps<typeof BrandArtwork> & { customIcons?: CustomIcon[] }) {
  const artworks = resolveMarkArtworks(mark, { baseURL: import.meta.env.BASE_URL, customIconURL: () => '', customIcons, variant, isPluginOwned, isOwnershipUnknown });
  return <MarkArtwork artworks={artworks} size={size} className={className} style={style} loading={loading}
    fallback={<CloudServerOutlined style={{ fontSize: size, ...style }} className={className} />} />;
}
