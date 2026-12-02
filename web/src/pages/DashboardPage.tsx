import { PageHeader } from '../components/common/PageHeader';
import { EmptyState } from '../components/common/EmptyState';

export function DashboardPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="仪表盘" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
