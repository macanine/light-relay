import { PageHeader } from '../../components/common/PageHeader';
import { EmptyState } from '../../components/common/EmptyState';

export function InsightsPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="洞察" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
