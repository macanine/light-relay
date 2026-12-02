import { PageHeader } from '../../components/common/PageHeader';
import { EmptyState } from '../../components/common/EmptyState';

export function PlaygroundPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="操练场" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
