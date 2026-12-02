import type { TrafficBucket } from '../../types/dashboard';

export interface ActivityBlock {
  startMs: number;
  endMs: number;
  total: number;
  failure: number;
  successRate: number | null;
}

/** One block per bucket of the server's grid, idle buckets included, clipped to the window. */
export function activityBlocks(
  buckets: readonly TrafficBucket[],
  starts: readonly number[],
  fromMs: number,
  toMs: number,
  bucketMs: number,
): ActivityBlock[] {
  const byStart = new Map(buckets.map((bucket) => [bucket.start_ms, bucket]));
  return starts.map((start, index) => {
    const bucket = byStart.get(start);
    const total = bucket?.total ?? 0;
    const failure = bucket?.failure ?? 0;
    const next = starts[index + 1] ?? start + bucketMs;
    return {
      startMs: Math.max(start, fromMs),
      endMs: Math.min(next, toMs),
      total,
      failure,
      successRate: total > 0 ? (Math.max(0, total - failure) / total) * 100 : null,
    };
  });
}
