import { PageHeader } from '../components/common/PageHeader';
import { EmptyState } from '../components/common/EmptyState';

export function ModelsPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="模型路由" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
