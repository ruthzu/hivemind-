import { Hono } from 'hono';
import { context, redis, reddit } from '@devvit/web/server';
import {
  submitGuess,
  getDayMeta,
  getBuckets,
  getGuess,
  hasPlayedToday,
  getStreak,
  getStars,
  getStarDetail,
  addStar,
  seedStarDay,
  ensureDayPrompt,
  getPromptForDate,
} from '../core/guessStorage';
import {
  applyFlairIfChanged,
  computeFlairTier,
  getUserStats,
  FLAIR_TEXT,
  lockDayAndAddStarWithFlairReapply,
  lockYesterdayAndAddStarWithFlairReapply,
} from '../core/flair';
import type {
  DecrementResponse,
  IncrementResponse,
  InitResponse,
  SubmitGuessResponse,
  HasPlayedResponse,
  DayMetaResponse,
  BucketsResponse,
  StarsResponse,
  StarDetailResponse,
  ErrorResponse,
  StreakInfo,
  DebugSeedStarsResponse,
  DebugLockDayResponse,
} from '../../shared/api';

/**
 * After an accepted guess: recompute tier and set subreddit flair only if it
 * changed. Never fails the guess response if flair/Reddit errors.
 */
const runFlairAfterAcceptedGuess = async (
  userId: string
): Promise<SubmitGuessResponse['flair']> => {
  try {
    const result = await applyFlairIfChanged(userId);
    return {
      tier: result.tier,
      text: result.text,
      changed: result.changed,
    };
  } catch (error) {
    console.error(`[flair] apply after guess failed for user "${userId}"`, error);
    return undefined;
  }
};

const toStreakInfo = (streak: {
  current: number;
  longest: number;
  lastPlayed: string;
}): StreakInfo => ({
  current: streak.current,
  longest: streak.longest,
  lastPlayed: streak.lastPlayed,
});

export const api = new Hono();

api.get('/init', async (c) => {
  const { postId } = context;

  if (!postId) {
    console.error('API Init Error: postId not found in devvit context');
    return c.json<ErrorResponse>(
      {
        status: 'error',
        message: 'postId is required but missing from context',
      },
      400
    );
  }

  try {
    const [count, username] = await Promise.all([
      redis.get('count'),
      reddit.getCurrentUsername(),
    ]);

    return c.json<InitResponse>({
      type: 'init',
      postId: postId,
      count: count ? parseInt(count) : 0,
      username: username ?? 'anonymous',
    });
  } catch (error) {
    console.error(`API Init Error for post ${postId}:`, error);
    let errorMessage = 'Unknown error during initialization';
    if (error instanceof Error) {
      errorMessage = `Initialization failed: ${error.message}`;
    }
    return c.json<ErrorResponse>(
      { status: 'error', message: errorMessage },
      400
    );
  }
});

api.post('/increment', async (c) => {
  const { postId } = context;
  if (!postId) {
    return c.json<ErrorResponse>(
      {
        status: 'error',
        message: 'postId is required',
      },
      400
    );
  }

  const count = await redis.incrBy('count', 1);
  return c.json<IncrementResponse>({
    count,
    postId,
    type: 'increment',
  });
});

api.post('/decrement', async (c) => {
  const { postId } = context;
  if (!postId) {
    return c.json<ErrorResponse>(
      {
        status: 'error',
        message: 'postId is required',
      },
      400
    );
  }

  const count = await redis.incrBy('count', -1);
  return c.json<DecrementResponse>({
    count,
    postId,
    type: 'decrement',
  });
});

api.post('/submit-guess', async (c) => {
  const userId = await reddit.getCurrentUsername();
  if (!userId) {
    return c.json<ErrorResponse>(
      { status: 'error', message: 'Could not resolve current user' },
      400
    );
  }

  const body = await c.req.json<unknown>();
  if (
    typeof body !== 'object' ||
    body === null ||
    typeof (body as Record<string, unknown>).value !== 'number' ||
    typeof (body as Record<string, unknown>).confidence !== 'number'
  ) {
    return c.json<ErrorResponse>(
      {
        status: 'error',
        message: 'Body must contain numeric value and confidence fields',
      },
      400
    );
  }

  const { value, confidence } = body as { value: number; confidence: number };
  const date = new Date().toISOString().slice(0, 10);

  try {
    const result = await submitGuess(userId, date, value, confidence);
    if (!result.accepted) {
      if (result.reason === 'day-locked') {
        return c.json<ErrorResponse>(
          {
            status: 'error',
            message: `Day ${date} is locked and can no longer accept guesses`,
          },
          409
        );
      }
      const streak = toStreakInfo(await getStreak(userId));
      return c.json<SubmitGuessResponse>({
        success: false,
        alreadyPlayed: true,
        streak,
      });
    }
    // Flair assignment runs immediately after a successful Phase-1/2 submit.
    const flair = await runFlairAfterAcceptedGuess(userId);
    return c.json<SubmitGuessResponse>({
      success: true,
      alreadyPlayed: false,
      streak: toStreakInfo(result.streak),
      flair,
    });
  } catch (error) {
    console.error('[/api/submit-guess] error:', error);
    let errorMessage = 'Unknown error during guess submission';
    if (error instanceof Error) {
      errorMessage = error.message;
    }
    return c.json<ErrorResponse>({ status: 'error', message: errorMessage }, 500);
  }
});

api.get('/has-played', async (c) => {
  const userId = await reddit.getCurrentUsername();
  if (!userId) {
    return c.json<ErrorResponse>(
      { status: 'error', message: 'Could not resolve current user' },
      400
    );
  }

  const date = new Date().toISOString().slice(0, 10);

  try {
    const [played, streak, guess] = await Promise.all([
      hasPlayedToday(userId, date),
      getStreak(userId),
      getGuess(userId, date),
    ]);
    return c.json<HasPlayedResponse>({
      played,
      streak: toStreakInfo(streak),
      value: guess?.value ?? null,
    });
  } catch (error) {
    console.error('[/api/has-played] error:', error);
    let errorMessage = 'Unknown error';
    if (error instanceof Error) {
      errorMessage = error.message;
    }
    return c.json<ErrorResponse>({ status: 'error', message: errorMessage }, 500);
  }
});

api.get('/day-meta', async (c) => {
  const date = new Date().toISOString().slice(0, 10);

  try {
    // Persist today's rotating prompt if the lock job hasn't opened the day yet.
    const prompt = await ensureDayPrompt(date);
    const meta = await getDayMeta(date);
    return c.json<DayMetaResponse>({
      total: meta.total,
      count: meta.count,
      mean: meta.mean,
      buckets: meta.buckets,
      locked: meta.locked,
      prompt: meta.prompt ?? prompt ?? getPromptForDate(date),
    });
  } catch (error) {
    console.error('[/api/day-meta] error:', error);
    let errorMessage = 'Unknown error';
    if (error instanceof Error) {
      errorMessage = error.message;
    }
    return c.json<ErrorResponse>({ status: 'error', message: errorMessage }, 500);
  }
});

/** Today's bucket histogram (same Phase-1 fetch pattern as has-played / day-meta). */
api.get('/buckets', async (c) => {
  const date = new Date().toISOString().slice(0, 10);

  try {
    const buckets = await getBuckets(date);
    return c.json<BucketsResponse>({ buckets });
  } catch (error) {
    console.error('[/api/buckets] error:', error);
    let errorMessage = 'Unknown error';
    if (error instanceof Error) {
      errorMessage = error.message;
    }
    return c.json<ErrorResponse>({ status: 'error', message: errorMessage }, 500);
  }
});

/**
 * Observatory index: every locked day (UTC YYYY-MM-DD) plus star details
 * preloaded so the client can show popups with no extra round-trip on tap.
 */
api.get('/stars', async (c) => {
  try {
    const dates = await getStars();
    const details = await Promise.all(dates.map((date) => getStarDetail(date)));
    return c.json<StarsResponse>({ dates, details });
  } catch (error) {
    console.error('[/api/stars] error:', error);
    let errorMessage = 'Unknown error';
    if (error instanceof Error) {
      errorMessage = error.message;
    }
    return c.json<ErrorResponse>({ status: 'error', message: errorMessage }, 500);
  }
});

/** Single star detail for a locked day (query: ?date=YYYY-MM-DD). */
api.get('/star-detail', async (c) => {
  const date = c.req.query('date');
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return c.json<ErrorResponse>(
      {
        status: 'error',
        message: 'Query param date (YYYY-MM-DD) is required',
      },
      400
    );
  }

  try {
    const detail = await getStarDetail(date);
    return c.json<StarDetailResponse>(detail);
  } catch (error) {
    console.error('[/api/star-detail] error:', error);
    let errorMessage = 'Unknown error';
    if (error instanceof Error) {
      errorMessage = error.message;
    }
    return c.json<ErrorResponse>({ status: 'error', message: errorMessage }, 500);
  }
});

/**
 * TEMP debug: register a single date in stars:index (and optional meta seed).
 * Body: { date: string, mean?: number, count?: number }
 * If mean/count provided, writes day meta via seedStarDay; otherwise only addStar.
 */
api.post('/debug/add-star', async (c) => {
  const body = await c.req.json<unknown>();
  if (
    typeof body !== 'object' ||
    body === null ||
    typeof (body as Record<string, unknown>).date !== 'string'
  ) {
    return c.json<ErrorResponse>(
      { status: 'error', message: 'Body must contain date string (YYYY-MM-DD)' },
      400
    );
  }

  const { date, mean, count } = body as {
    date: string;
    mean?: number;
    count?: number;
  };

  try {
    if (typeof mean === 'number' && typeof count === 'number') {
      const detail = await seedStarDay(date, mean, count);
      return c.json({ ok: true as const, detail });
    }
    const dates = await addStar(date);
    const detail = await getStarDetail(date);
    return c.json({ ok: true as const, dates, detail });
  } catch (error) {
    console.error('[/api/debug/add-star] error:', error);
    let errorMessage = 'Unknown error';
    if (error instanceof Error) {
      errorMessage = error.message;
    }
    return c.json<ErrorResponse>({ status: 'error', message: errorMessage }, 500);
  }
});

/**
 * TEMP debug: seed ~18 fake historical Observatory days with varied meta.
 * Idempotent per date (addStar + overwrite meta for those dates).
 * Remove before production launch.
 */
api.post('/debug/seed-stars', async (c) => {
  try {
    // Fixed seed set: ~18 UTC days ending yesterday, varied means/counts.
    const today = new Date();
    const utcToday = Date.UTC(
      today.getUTCFullYear(),
      today.getUTCMonth(),
      today.getUTCDate()
    );

    const seedSpecs: { daysAgo: number; mean: number; count: number }[] = [
      { daysAgo: 1, mean: 42, count: 128 },
      { daysAgo: 2, mean: 67, count: 95 },
      { daysAgo: 3, mean: 31, count: 210 },
      { daysAgo: 4, mean: 55, count: 44 },
      { daysAgo: 5, mean: 78, count: 156 },
      { daysAgo: 6, mean: 22, count: 73 },
      { daysAgo: 7, mean: 50, count: 301 },
      { daysAgo: 8, mean: 88, count: 62 },
      { daysAgo: 9, mean: 15, count: 41 },
      { daysAgo: 10, mean: 61, count: 189 },
      { daysAgo: 11, mean: 39, count: 112 },
      { daysAgo: 12, mean: 73, count: 28 },
      { daysAgo: 13, mean: 47, count: 245 },
      { daysAgo: 14, mean: 58, count: 90 },
      { daysAgo: 15, mean: 33, count: 17 },
      { daysAgo: 16, mean: 81, count: 134 },
      { daysAgo: 17, mean: 26, count: 56 },
      { daysAgo: 18, mean: 64, count: 172 },
    ];

    const dates: string[] = [];
    for (const spec of seedSpecs) {
      const ms = utcToday - spec.daysAgo * 24 * 60 * 60 * 1000;
      const date = new Date(ms).toISOString().slice(0, 10);
      await seedStarDay(date, spec.mean, spec.count);
      dates.push(date);
    }

    return c.json<DebugSeedStarsResponse>({
      seeded: dates.length,
      dates,
      message: `Seeded ${dates.length} Observatory stars with fake day meta`,
    });
  } catch (error) {
    console.error('[/api/debug/seed-stars] error:', error);
    let errorMessage = 'Unknown error during star seed';
    if (error instanceof Error) {
      errorMessage = error.message;
    }
    return c.json<ErrorResponse>({ status: 'error', message: errorMessage }, 500);
  }
});

/**
 * TEMP debug: run the same logic as the 00:05 UTC lock-yesterday cron job now.
 * Does not wait for midnight — locks UTC yesterday if count > 0.
 * Remove before production launch.
 */
api.post('/debug/run-lock-yesterday', async (c) => {
  try {
    const result = await lockYesterdayAndAddStarWithFlairReapply();
    const message =
      result.action === 'skipped'
        ? `Skipped ${result.date}: no guesses (count=0)`
        : `Locked ${result.date}: mean=${result.mean} count=${result.count}` +
          (result.alreadyLocked ? ' (already locked)' : '') +
          (result.flairReapply
            ? ` | flair re-eval: ${result.flairReapply.evaluated} users, ${result.flairReapply.flairUpdated} updated`
            : '');
    return c.json<DebugLockDayResponse>({
      action: result.action,
      date: result.date,
      count: result.count,
      mean: result.mean,
      alreadyLocked:
        result.action === 'locked' ? result.alreadyLocked : undefined,
      reason: result.action === 'skipped' ? result.reason : undefined,
      message,
      flairReapply: result.flairReapply,
    });
  } catch (error) {
    console.error('[/api/debug/run-lock-yesterday] error:', error);
    let errorMessage = 'Unknown error running lock job';
    if (error instanceof Error) {
      errorMessage = error.message;
    }
    return c.json<ErrorResponse>({ status: 'error', message: errorMessage }, 500);
  }
});

/**
 * TEMP debug: lock a specific UTC date (and addStar if count > 0).
 * Body: { date: "YYYY-MM-DD" } — use today's date to test submitGuess rejection.
 * Remove before production launch.
 */
api.post('/debug/lock-date', async (c) => {
  const body = await c.req.json<unknown>();
  if (
    typeof body !== 'object' ||
    body === null ||
    typeof (body as Record<string, unknown>).date !== 'string'
  ) {
    return c.json<ErrorResponse>(
      { status: 'error', message: 'Body must contain date string (YYYY-MM-DD)' },
      400
    );
  }

  const { date } = body as { date: string };

  try {
    const result = await lockDayAndAddStarWithFlairReapply(date);
    const message =
      result.action === 'skipped'
        ? `Skipped ${result.date}: no guesses (count=0)`
        : `Locked ${result.date}: mean=${result.mean} count=${result.count}` +
          (result.alreadyLocked ? ' (already locked)' : '') +
          (result.flairReapply
            ? ` | flair re-eval: ${result.flairReapply.evaluated} users, ${result.flairReapply.flairUpdated} updated`
            : '');
    return c.json<DebugLockDayResponse>({
      action: result.action,
      date: result.date,
      count: result.count,
      mean: result.mean,
      alreadyLocked:
        result.action === 'locked' ? result.alreadyLocked : undefined,
      reason: result.action === 'skipped' ? result.reason : undefined,
      message,
      flairReapply: result.flairReapply,
    });
  } catch (error) {
    console.error('[/api/debug/lock-date] error:', error);
    let errorMessage = 'Unknown error locking date';
    if (error instanceof Error) {
      errorMessage = error.message;
    }
    return c.json<ErrorResponse>({ status: 'error', message: errorMessage }, 500);
  }
});

/**
 * TEMP debug: call submitGuess for an arbitrary date (same user identity).
 * Body: { date, value, confidence } — use a locked date to verify rejection.
 * Remove before production launch.
 */
api.post('/debug/submit-guess-for-date', async (c) => {
  const userId = await reddit.getCurrentUsername();
  if (!userId) {
    return c.json<ErrorResponse>(
      { status: 'error', message: 'Could not resolve current user' },
      400
    );
  }

  const body = await c.req.json<unknown>();
  if (
    typeof body !== 'object' ||
    body === null ||
    typeof (body as Record<string, unknown>).date !== 'string' ||
    typeof (body as Record<string, unknown>).value !== 'number' ||
    typeof (body as Record<string, unknown>).confidence !== 'number'
  ) {
    return c.json<ErrorResponse>(
      {
        status: 'error',
        message: 'Body must contain date (string), value and confidence (numbers)',
      },
      400
    );
  }

  const { date, value, confidence } = body as {
    date: string;
    value: number;
    confidence: number;
  };

  try {
    const result = await submitGuess(userId, date, value, confidence);
    if (!result.accepted) {
      if (result.reason === 'day-locked') {
        return c.json(
          {
            success: false as const,
            reason: 'day-locked' as const,
            message: `Rejected: day ${date} is locked`,
          },
          409
        );
      }
      return c.json({
        success: false as const,
        reason: 'already-played' as const,
        message: `Rejected: already played on ${date}`,
      });
    }
    const flair = await runFlairAfterAcceptedGuess(userId);
    return c.json({
      success: true as const,
      streak: toStreakInfo(result.streak),
      flair,
      message: `Accepted guess for ${date}`,
    });
  } catch (error) {
    console.error('[/api/debug/submit-guess-for-date] error:', error);
    let errorMessage = 'Unknown error';
    if (error instanceof Error) {
      errorMessage = error.message;
    }
    return c.json<ErrorResponse>({ status: 'error', message: errorMessage }, 500);
  }
});

/**
 * TEMP debug: recompute flair for the current user and set Reddit flair if tier
 * changed. Useful when testing without a new guess. Remove before launch.
 */
api.post('/debug/refresh-flair', async (c) => {
  const userId = await reddit.getCurrentUsername();
  if (!userId) {
    return c.json<ErrorResponse>(
      { status: 'error', message: 'Could not resolve current user' },
      400
    );
  }

  try {
    const previous = await getUserStats(userId);
    const computed = await computeFlairTier(userId);
    const result = await applyFlairIfChanged(userId);
    return c.json({
      ok: true as const,
      userId,
      previousTier: previous.flairTier,
      computedTier: computed,
      applied: result,
      flairText: FLAIR_TEXT[result.tier],
    });
  } catch (error) {
    console.error('[/api/debug/refresh-flair] error:', error);
    let errorMessage = 'Unknown error refreshing flair';
    if (error instanceof Error) {
      errorMessage = error.message;
    }
    return c.json<ErrorResponse>({ status: 'error', message: errorMessage }, 500);
  }
});
