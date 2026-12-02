import { PageHeader } from '../components/common/PageHeader';
import { EmptyState } from '../components/common/EmptyState';

export function RequestsPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="请求记录" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
