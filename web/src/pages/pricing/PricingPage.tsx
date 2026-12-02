import { PageHeader } from '../../components/common/PageHeader';
import { EmptyState } from '../../components/common/EmptyState';

export function PricingPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="模型定价" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
