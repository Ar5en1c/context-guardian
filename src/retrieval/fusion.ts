export interface RankedList<K> {
  keys: K[];
  weight?: number;
}

/**
 * Reciprocal rank fusion (Cormack et al. 2009). Each list contributes
 * weight / (k + rank) for every key it ranks, with rank starting at 1.
 * Ties break on first appearance so the output is deterministic.
 */
export function reciprocalRankFusion<K>(lists: Array<RankedList<K>>, k = 60): Array<{ key: K; score: number }> {
  const scores = new Map<K, number>();
  const firstSeen = new Map<K, number>();
  let order = 0;

  for (const list of lists) {
    const weight = list.weight ?? 1;
    list.keys.forEach((key, index) => {
      scores.set(key, (scores.get(key) ?? 0) + weight / (k + index + 1));
      if (!firstSeen.has(key)) firstSeen.set(key, order++);
    });
  }

  return [...scores.entries()]
    .map(([key, score]) => ({ key, score }))
    .sort((a, b) => b.score - a.score || (firstSeen.get(a.key)! - firstSeen.get(b.key)!));
}
