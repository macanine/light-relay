import { PageHeader } from '../../components/common/PageHeader';
import { EmptyState } from '../../components/common/EmptyState';

export function TrendsPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="趋势" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
