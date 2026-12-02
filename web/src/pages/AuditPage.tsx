import { PageHeader } from '../components/common/PageHeader';
import { EmptyState } from '../components/common/EmptyState';

export function AuditPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="操作审计" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
