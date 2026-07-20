import { context, redis, reddit } from '@devvit/web/server';
import { approximateMedianFromBuckets } from '../../shared/buckets';
import {
  getDayMeta,
  getDayPlayers,
  getGuess,
  getStreak,
  lockDayAndAddStar,
  lockYesterdayAndAddStar,
  type LockDayResult,
} from './guessStorage';

/**
 * Flair tier ids stored in Redis (`user:{userId}:stats.flairTier`).
 * Display text on Reddit is mapped via {@link FLAIR_TEXT}.
 */
export type FlairTierId =
  | 'rookie'
  | 'consistent'
  | 'accurate'
  | 'wrong_confident'
  | 'veteran';

/**
 * Priority when multiple tiers match (highest first):
 * 1. accurate (Mind Reader)
 * 2. wrong_confident (Delulu Certified)
 * 3. veteran (Touching Grassn't)
 * 4. consistent (Locked In)
 * 5. rookie (Fresh Meat) — default / first 2 days
 *
 * Performance flairs beat streak flairs so a great (or spectacularly bad)
 * guess is what shows on the subreddit that day.
 */
export const FLAIR_TIER_PRIORITY: readonly FlairTierId[] = [
  'accurate',
  'wrong_confident',
  'veteran',
  'consistent',
  'rookie',
] as const;

/** Reddit user-flair text (exact product copy from the tier table). */
export const FLAIR_TEXT: Record<FlairTierId, string> = {
  rookie: 'Fresh Meat',
  consistent: 'Locked In',
  accurate: 'Mind Reader',
  wrong_confident: 'Delulu Certified',
  veteran: "Touching Grassn't",
};

export type UserStats = {
  /** Last tier applied (or computed); used to skip redundant flair API calls. */
  flairTier: FlairTierId;
};

const ZERO_STATS: UserStats = {
  flairTier: 'rookie',
};

const getUserStatsKey = (userId: string): string => `user:${userId}:stats`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isFlairTierId = (value: unknown): value is FlairTierId =>
  value === 'rookie' ||
  value === 'consistent' ||
  value === 'accurate' ||
  value === 'wrong_confident' ||
  value === 'veteran';

const parseUserStats = (raw: string, key: string): UserStats => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      throw new Error('User stats payload is not an object');
    }
    const flairTier = isFlairTierId(parsed.flairTier)
      ? parsed.flairTier
      : ZERO_STATS.flairTier;
    return { flairTier };
  } catch (error) {
    console.error(`[flair] Failed to parse user stats at key "${key}"`, error);
    throw error;
  }
};

export const getUserStats = async (userId: string): Promise<UserStats> => {
  const key = getUserStatsKey(userId);
  try {
    const raw = await redis.get(key);
    if (raw === undefined || raw === '') {
      return { ...ZERO_STATS };
    }
    return parseUserStats(raw, key);
  } catch (error) {
    console.error(`[flair] getUserStats failed for user "${userId}"`, error);
    throw error;
  }
};

export const saveUserStats = async (
  userId: string,
  stats: UserStats
): Promise<void> => {
  const key = getUserStatsKey(userId);
  try {
    await redis.set(key, JSON.stringify(stats));
  } catch (error) {
    console.error(`[flair] saveUserStats failed for user "${userId}"`, error);
    throw error;
  }
};

/**
 * Determine which flair tier applies for `userId`.
 *
 * Reads `user:{userId}:streak` and the user's most recent guess
 * (`guess:{lastPlayed}:{userId}`) plus that day's community median
 * (from `day:{date}:meta` buckets).
 *
 * Thresholds (fixed product table):
 * - accurate: |guess − median| ≤ 5 AND confidence ≥ 4
 * - wrong_confident: |guess − median| ≥ 25 AND confidence ≥ 4
 * - veteran: longest streak ≥ 10
 * - consistent: current streak ≥ 3
 * - rookie: default (first 2 days / nothing else matches)
 */
export const computeFlairTier = async (
  userId: string
): Promise<FlairTierId> => {
  const streak = await getStreak(userId);

  let qualifiesAccurate = false;
  let qualifiesWrongConfident = false;

  if (streak.lastPlayed && /^\d{4}-\d{2}-\d{2}$/.test(streak.lastPlayed)) {
    const guess = await getGuess(userId, streak.lastPlayed);
    if (guess !== null) {
      const meta = await getDayMeta(streak.lastPlayed);
      const median = approximateMedianFromBuckets(meta.buckets);
      if (median !== null) {
        const miss = Math.abs(guess.value - median);
        if (miss <= 5 && guess.confidence >= 4) {
          qualifiesAccurate = true;
        }
        if (miss >= 25 && guess.confidence >= 4) {
          qualifiesWrongConfident = true;
        }
      }
    }
  }

  const qualifiesVeteran = streak.longest >= 10;
  const qualifiesConsistent = streak.current >= 3;
  // Rookie: first 2 play days (current streak ≤ 2 and never built a longer one),
  // or anyone who matches none of the higher tiers.
  // (current ≤ 2 with longest < 3 is the "first 2 days" window for daily players.)

  if (qualifiesAccurate) {
    return 'accurate';
  }
  if (qualifiesWrongConfident) {
    return 'wrong_confident';
  }
  if (qualifiesVeteran) {
    return 'veteran';
  }
  if (qualifiesConsistent) {
    return 'consistent';
  }
  return 'rookie';
};

export type ApplyFlairResult = {
  tier: FlairTierId;
  text: string;
  /** True when Reddit setUserFlair was invoked. */
  flairApiCalled: boolean;
  changed: boolean;
};

/**
 * Recompute flair after a successful guess. Calls Reddit `setUserFlair` only
 * when the tier differs from the value stored in `user:{userId}:stats`.
 *
 * Failures are logged and rethrown by callers that care; the submit path
 * should catch so a flair glitch never undoes an accepted guess.
 */
export const applyFlairIfChanged = async (
  userId: string
): Promise<ApplyFlairResult> => {
  const tier = await computeFlairTier(userId);
  const text = FLAIR_TEXT[tier];
  const previous = await getUserStats(userId);

  if (previous.flairTier === tier) {
    return {
      tier,
      text,
      flairApiCalled: false,
      changed: false,
    };
  }

  const subredditName = context.subredditName;
  if (!subredditName) {
    throw new Error('context.subredditName is required to set user flair');
  }

  // Official Devvit API: reddit.setUserFlair(SetUserFlairOptions)
  // @see @devvit/reddit RedditClient.setUserFlair
  await reddit.setUserFlair({
    subredditName,
    username: userId,
    text,
  });

  await saveUserStats(userId, { flairTier: tier });

  console.log(
    `[flair] set user=${userId} tier=${tier} text="${text}" (was ${previous.flairTier}) subreddit=${subredditName}`
  );

  return {
    tier,
    text,
    flairApiCalled: true,
    changed: true,
  };
};

export type DayLockFlairReapplyResult = {
  date: string;
  /** Users listed on day:{date}:players. */
  candidates: number;
  /** Users whose streak.lastPlayed is still this date (most recent guess). */
  evaluated: number;
  /** Users for whom setUserFlair ran (tier changed). */
  flairUpdated: number;
  /** Per-user failures (logged; do not fail the lock job). */
  errors: number;
};

/**
 * After a day is locked, re-run flair for players whose **most recent** guess
 * was on that date, so Mind Reader / Delulu use the final locked histogram
 * median rather than the mid-day bucket snapshot at submit time.
 *
 * Requires the day player index (`day:{date}:players`) — see guessStorage.
 * Days before that index existed will no-op with candidates=0.
 */
export const reapplyFlairsAfterDayLock = async (
  date: string
): Promise<DayLockFlairReapplyResult> => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid date string (expected YYYY-MM-DD): "${date}"`);
  }

  const players = await getDayPlayers(date);
  let evaluated = 0;
  let flairUpdated = 0;
  let errors = 0;

  console.log(
    `[flair] reapply after lock date=${date} candidates=${players.length}`
  );

  for (const userId of players) {
    try {
      const streak = await getStreak(userId);
      // Spec: only users whose most recent guess was on the locked day.
      if (streak.lastPlayed !== date) {
        continue;
      }
      evaluated += 1;
      const result = await applyFlairIfChanged(userId);
      if (result.changed) {
        flairUpdated += 1;
      }
    } catch (error) {
      errors += 1;
      console.error(
        `[flair] reapply after lock failed for user="${userId}" date=${date}`,
        error
      );
    }
  }

  console.log(
    `[flair] reapply after lock DONE date=${date} evaluated=${evaluated} flairUpdated=${flairUpdated} errors=${errors}`
  );

  return {
    date,
    candidates: players.length,
    evaluated,
    flairUpdated,
    errors,
  };
};

export type LockDayWithFlairResult = LockDayResult & {
  /** Present when the day was locked (not skipped); flair pass summary. */
  flairReapply?: DayLockFlairReapplyResult;
};

/**
 * Phase 5 lock + Phase 6 post-lock flair correction (single job entrypoint).
 * Skipped empty days do not touch flair.
 */
export const lockDayAndAddStarWithFlairReapply = async (
  date: string
): Promise<LockDayWithFlairResult> => {
  const result = await lockDayAndAddStar(date);
  if (result.action !== 'locked') {
    return result;
  }
  const flairReapply = await reapplyFlairsAfterDayLock(date);
  return { ...result, flairReapply };
};

export const lockYesterdayAndAddStarWithFlairReapply =
  async (): Promise<LockDayWithFlairResult> => {
    const today = new Date().toISOString().slice(0, 10);
    // Reuse the same date math as lockYesterdayAndAddStar for logging parity.
    const result = await lockYesterdayAndAddStar();
    if (result.action !== 'locked') {
      console.log(
        `[lock+flair] skipped flair reapply (day not locked) date=${result.date}`
      );
      return result;
    }
    const flairReapply = await reapplyFlairsAfterDayLock(result.date);
    console.log(
      `[lock+flair] date=${result.date} today=${today} flairUpdated=${flairReapply.flairUpdated}`
    );
    return { ...result, flairReapply };
  };
