import { PageHeader } from '../components/common/PageHeader';
import { EmptyState } from '../components/common/EmptyState';

export function ChannelsPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="渠道管理" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
