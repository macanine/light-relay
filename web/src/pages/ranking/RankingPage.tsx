import { PageHeader } from '../../components/common/PageHeader';
import { EmptyState } from '../../components/common/EmptyState';

export function RankingPage() {
  return (
    <div className="terminal-page">
      <PageHeader title="排行榜" />
      <EmptyState title="页面迁移中" />
    </div>
  );
}
