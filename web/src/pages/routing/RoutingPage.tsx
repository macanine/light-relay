import { PageHeader } from '../../components/common/PageHeader';
import { EmptyState } from '../../components/common/EmptyState';

export function RoutingPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="路由编排" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
