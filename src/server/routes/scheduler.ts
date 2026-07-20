import { Hono } from 'hono';
import type { TaskResponse } from '@devvit/web/server';
import { lockYesterdayAndAddStarWithFlairReapply } from '../core/flair';

/**
 * Scheduled tasks registered in devvit.json → scheduler.tasks.
 * Cron job hits POST /internal/scheduler/* at the configured times.
 */
export const schedulerRoutes = new Hono();

/**
 * Daily Observatory lock — runs at 00:05 UTC (cron: "5 0 * * *").
 * Locks yesterday's day:{date}:meta (if count > 0), adds it to stars:index,
 * then re-evaluates flair for players whose most recent guess was that day
 * (final locked median via day meta buckets).
 */
schedulerRoutes.post('/lock-yesterday', async (c) => {
  try {
    const result = await lockYesterdayAndAddStarWithFlairReapply();

    if (result.action === 'skipped') {
      console.log(
        `[scheduler/lock-yesterday] DONE skipped date=${result.date} count=${result.count} mean=${result.mean}`
      );
    } else {
      console.log(
        `[scheduler/lock-yesterday] DONE locked date=${result.date} mean=${result.mean} count=${result.count} alreadyLocked=${result.alreadyLocked} flairUpdated=${result.flairReapply?.flairUpdated ?? 0}`
      );
    }

    return c.json<TaskResponse & { result: typeof result }>({ result }, 200);
  } catch (error) {
    console.error('[scheduler/lock-yesterday] FAILED', error);
    let message = 'lock-yesterday job failed';
    if (error instanceof Error) {
      message = error.message;
    }
    // Non-2xx so Devvit surfaces a failed run in logs.
    return c.json({ status: 'error', message }, 500);
  }
});
