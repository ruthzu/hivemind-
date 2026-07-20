/** Number of histogram buckets: 0–9, 10–19, …, 90–99, 100. */
export const BUCKET_COUNT = 11;

/** Labels for each bucket (display / seeding docs). */
export const BUCKET_LABELS: readonly string[] = [
  '0-9',
  '10-19',
  '20-29',
  '30-39',
  '40-49',
  '50-59',
  '60-69',
  '70-79',
  '80-89',
  '90-99',
  '100',
] as const;

export const emptyBuckets = (): number[] =>
  Array.from({ length: BUCKET_COUNT }, () => 0);

/**
 * Map a guess value (0–100) to a bucket index.
 * 0–9 → 0, 10–19 → 1, …, 90–99 → 9, 100 → 10.
 */
export const valueToBucketIndex = (value: number): number => {
  if (!Number.isFinite(value)) {
    return 0;
  }
  if (value >= 100) {
    return BUCKET_COUNT - 1;
  }
  if (value <= 0) {
    return 0;
  }
  return Math.min(BUCKET_COUNT - 2, Math.floor(value / 10));
};

/**
 * Representative value for a histogram bucket (midpoint of the range).
 * Used when approximating median/mean from bucket counts only.
 */
export const bucketRepresentativeValue = (index: number): number => {
  if (index >= BUCKET_COUNT - 1) {
    return 100;
  }
  if (index <= 0) {
    return 4.5;
  }
  return index * 10 + 4.5;
};

/**
 * Approximate the community median from the 11-bucket histogram.
 * Returns null when there are no guesses (total count 0).
 *
 * We never store raw guess lists, so this is the best median available for
 * flair tiers that compare a player to the "final" crowd center.
 */
export const approximateMedianFromBuckets = (
  buckets: readonly number[]
): number | null => {
  let total = 0;
  for (let i = 0; i < BUCKET_COUNT; i++) {
    const n = buckets[i] ?? 0;
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) {
      total += n;
    }
  }
  if (total <= 0) {
    return null;
  }

  // Position of the median sample (1-based). For even N this lands on the
  // upper of the two central ranks — good enough with coarse buckets.
  const target = (total + 1) / 2;
  let cumulative = 0;
  for (let i = 0; i < BUCKET_COUNT; i++) {
    cumulative += buckets[i] ?? 0;
    if (cumulative >= target) {
      return bucketRepresentativeValue(i);
    }
  }
  return bucketRepresentativeValue(BUCKET_COUNT - 1);
};
