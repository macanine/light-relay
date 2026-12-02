import { PageHeader } from '../components/common/PageHeader';
import { EmptyState } from '../components/common/EmptyState';

export function SessionsPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="会话亲和" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
