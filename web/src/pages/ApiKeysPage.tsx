import { PageHeader } from '../components/common/PageHeader';
import { EmptyState } from '../components/common/EmptyState';

export function ApiKeysPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="密钥管理" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
