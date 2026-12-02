import { PageHeader } from '../components/common/PageHeader';
import { EmptyState } from '../components/common/EmptyState';

export function SettingsPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="网关设置" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
