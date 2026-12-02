import {
  ApiOutlined,
  AuditOutlined,
  BarChartOutlined,
  CloudServerOutlined,
  CodeSandboxOutlined,
  DashboardOutlined,
  DollarOutlined,
  GaugeOutlined,
  HistoryOutlined,
  InsightsOutlined,
  KeyOutlined,
  LayersOutlined,
  LineChartOutlined,
  ListOutlined,
  NodeIndexOutlined,
  ProfileOutlined,
  SettingOutlined,
  ToolOutlined,
  TrophyOutlined,
} from '../icons';
import { STATIC_NAV_GROUP_SPECS, type NavEntry, type NavEntrySpec, type NavGroup } from '../../types/sidebarNav';

const NAV_ENTRY_ICONS: Readonly<Record<string, React.ReactNode>> = {
  '/dashboard': <DashboardOutlined />,
  '/playground': <CodeSandboxOutlined />,
  '/channels': <CloudServerOutlined />,
  '/models': <ApiOutlined />,
  '/api-keys': <KeyOutlined />,
  '/routing': <LayersOutlined />,
  '/sessions': <NodeIndexOutlined />,
  '/requests': <HistoryOutlined />,
  '/audit': <AuditOutlined />,
  '/insights': <InsightsOutlined />,
  '/trends': <LineChartOutlined />,
  '/ranking': <TrophyOutlined />,
  '/pricing': <DollarOutlined />,
  '/settings': <SettingOutlined />,
};

/** Each foldable group's mark on the collapsed rail; never one of its own pages' icons. */
export const NAV_GROUP_ICONS: Readonly<Record<string, React.ReactNode>> = {
  operate: <GaugeOutlined />,
  gateway: <NodeIndexOutlined />,
  observe: <BarChartOutlined />,
  records: <ListOutlined />,
  control: <ToolOutlined />,
};

function toNavEntry(spec: NavEntrySpec): NavEntry {
  return {
    key: spec.key,
    labelKey: spec.labelKey,
    icon: NAV_ENTRY_ICONS[spec.key] ?? <ProfileOutlined />,
  };
}

export const STATIC_NAV_GROUPS: readonly NavGroup[] = STATIC_NAV_GROUP_SPECS.map((group) => ({
  key: group.key,
  labelKey: group.labelKey,
  items: group.items.map(toNavEntry),
}));

export function buildNavGroups(): NavGroup[] {
  return [...STATIC_NAV_GROUPS];
}
