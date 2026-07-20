import { redis, type SetOptions } from '@devvit/web/server';
import {
  BUCKET_COUNT,
  emptyBuckets,
  valueToBucketIndex,
} from '../../shared/buckets';

export type GuessRecord = {
  value: number;
  confidence: number;
  ts: number;
};

export type DayMeta = {
  total: number;
  count: number;
  mean: number;
  /** Histogram: 11 buckets (0–9 … 90–99, 100). Same key as total/count/mean. */
  buckets: number[];
  /**
   * When true, the day is finalized for the Observatory — no further guesses
   * may update this meta (enforced in submitGuess).
   */
  locked: boolean;
  prompt?: string;
};

export type StreakRecord = {
  current: number;
  longest: number;
  lastPlayed: string;
};

/**
 * Rotating display prompts for the daily guess screen.
 * Mechanic is always the same (0–100 → crowd median); only this copy rotates.
 */
export const PROMPTS: readonly string[] = [
  'What number will most players land on today?',
  'Guess where the crowd will center itself.',
  "If everyone's guesses were lined up, where's the middle?",
  "Predict today's most common answer.",
  'What will the average Redditor guess right now?',
  "Guess the number today's players agree on most.",
  'Where will the herd land today?',
  'What\'s the "safe" guess everyone secretly makes?',
  "Guess the number that splits today's players in half.",
  "What will today's crowd converge on?",
  "Predict the pulse of today's players.",
  'Guess where the middle of the pack lands.',
  'What number feels "average" to everyone else today?',
  "Guess today's collective gut feeling.",
  "Where does the group's instinct point today?",
  'What will most people quietly agree on?',
  "Guess the number today's players can't help but pick.",
  "Predict where today's consensus settles.",
  "What's today's unspoken group answer?",
  "Guess the center of today's chaos.",
  'Where will the majority land, without talking to each other?',
  'What number is everyone thinking today?',
  "Guess today's silent agreement.",
  "Predict the crowd's shared instinct.",
  'What will the group land on, without a word exchanged?',
];

/**
 * Deterministic prompt for a UTC YYYY-MM-DD day.
 * Cycles the array by day index so consecutive calendar days never share
 * the same string (array length > 1).
 */
export const getPromptForDate = (dateStr: string): string => {
  const fallback = PROMPTS[0] ?? 'What number will most players land on today?';
  const parts = dateStr.split('-');
  if (parts.length !== 3) {
    return fallback;
  }
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day)
  ) {
    return fallback;
  }
  // Stable epoch: day-0 → PROMPTS[0], day-1 → PROMPTS[1], …
  const utcDate = Date.UTC(year, month - 1, day);
  const epoch = Date.UTC(2026, 0, 1);
  const diffDays = Math.floor((utcDate - epoch) / (1000 * 60 * 60 * 24));
  const len = PROMPTS.length;
  // Positive modulo so negative dates before epoch still cycle cleanly.
  const index = ((diffDays % len) + len) % len;
  return PROMPTS[index] ?? fallback;
};

const ZERO_DAY_META: DayMeta = {
  total: 0,
  count: 0,
  mean: 0,
  buckets: emptyBuckets(),
  locked: false,
};

const ZERO_STREAK: StreakRecord = {
  current: 0,
  longest: 0,
  lastPlayed: '',
};

const STARS_INDEX_KEY = 'stars:index';

const getGuessKey = (userId: string, date: string): string =>
  `guess:${date}:${userId}`;

const getDayMetaKey = (date: string): string => `day:${date}:meta`;

/**
 * Sorted-set of usernames who submitted a guess on `date`.
 * Needed because Devvit Redis has no keyspace KEYS/SCAN — we cannot list
 * `guess:{date}:*` patterns. Written on accept; used by the lock job to
 * re-evaluate flair against the final locked distribution.
 */
const getDayPlayersKey = (date: string): string => `day:${date}:players`;

const getStreakKey = (userId: string): string => `user:${userId}:streak`;

/**
 * UTC calendar day immediately before `date` (YYYY-MM-DD).
 *
 * We parse/format entirely in UTC so "yesterday" is never influenced by the
 * server process's local timezone. Off-by-one bugs show up if you use
 * `new Date('YYYY-MM-DD')` (parsed as UTC midnight in ES5+ but easy to mix
 * with local getters) or `setDate` without the UTC variants.
 */
const getUtcYesterday = (date: string): string => {
  const parts = date.split('-');
  if (parts.length !== 3) {
    throw new Error(`Invalid date string (expected YYYY-MM-DD): "${date}"`);
  }
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day)
  ) {
    throw new Error(`Invalid date string (non-integer parts): "${date}"`);
  }

  // Date.UTC months are 0-based; setUTCDate handles month/year rollbacks.
  const utc = new Date(Date.UTC(year, month - 1, day));
  utc.setUTCDate(utc.getUTCDate() - 1);
  return utc.toISOString().slice(0, 10);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readRedis = async (key: string): Promise<string | undefined> => {
  try {
    return await redis.get(key);
  } catch (error) {
    console.error(`[guessStorage] redis.get failed for key "${key}"`, error);
    throw error;
  }
};

const writeRedis = async (
  key: string,
  value: string,
  options?: SetOptions
): Promise<string> => {
  try {
    return await redis.set(key, value, options);
  } catch (error) {
    console.error(`[guessStorage] redis.set failed for key "${key}"`, error);
    throw error;
  }
};

const deleteRedis = async (...keys: string[]): Promise<void> => {
  try {
    await redis.del(...keys);
  } catch (error) {
    console.error(
      `[guessStorage] redis.del failed for keys "${keys.join(', ')}"`,
      error
    );
    throw error;
  }
};

const parseGuessRecord = (raw: string, key: string): GuessRecord => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      throw new Error('Guess payload is not an object');
    }

    const value = parsed.value;
    const confidence = parsed.confidence;
    const ts = parsed.ts;

    if (
      typeof value !== 'number' ||
      typeof confidence !== 'number' ||
      typeof ts !== 'number' ||
      !Number.isFinite(value) ||
      !Number.isFinite(confidence) ||
      !Number.isFinite(ts)
    ) {
      throw new Error('Guess payload has invalid numeric fields');
    }

    return { value, confidence, ts };
  } catch (error) {
    console.error(`[guessStorage] Failed to parse guess at key "${key}"`, error);
    throw error;
  }
};

const normalizeBuckets = (raw: unknown): number[] => {
  if (!Array.isArray(raw) || raw.length !== BUCKET_COUNT) {
    return emptyBuckets();
  }
  return raw.map((entry) =>
    typeof entry === 'number' && Number.isFinite(entry) ? entry : 0
  );
};

const parseDayMeta = (raw: string, key: string): DayMeta => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      throw new Error('Day meta payload is not an object');
    }

    const total = parsed.total;
    const count = parsed.count;
    const mean = parsed.mean;

    if (
      typeof total !== 'number' ||
      typeof count !== 'number' ||
      typeof mean !== 'number' ||
      !Number.isFinite(total) ||
      !Number.isFinite(count) ||
      !Number.isFinite(mean)
    ) {
      throw new Error('Day meta payload has invalid numeric fields');
    }

    // Legacy day meta without buckets → zeros (do not invent a separate Redis key).
    const buckets = normalizeBuckets(parsed.buckets);

    // Legacy day meta without locked → treat as unlocked.
    const locked = parsed.locked === true;

    // Optional display prompt (set by ensureDayPrompt / lock job / first write).
    const prompt =
      typeof parsed.prompt === 'string' && parsed.prompt.length > 0
        ? parsed.prompt
        : undefined;

    return { total, count, mean, buckets, locked, prompt };
  } catch (error) {
    console.error(`[guessStorage] Failed to parse day meta at key "${key}"`, error);
    throw error;
  }
};

/**
 * Ensure `day:{date}:meta` has a stored `prompt` string.
 * Deterministic from the date; idempotent if already present.
 * Called when the daily lock job opens a new UTC day, and on first read
 * of today's meta so the guess screen always has copy before any guesses.
 */
export const ensureDayPrompt = async (date: string): Promise<string> => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid date string (expected YYYY-MM-DD): "${date}"`);
  }

  const dayMetaKey = getDayMetaKey(date);
  const chosen = getPromptForDate(date);

  try {
    const rawMeta = await readRedis(dayMetaKey);
    if (rawMeta === undefined) {
      const meta: DayMeta = {
        ...ZERO_DAY_META,
        buckets: emptyBuckets(),
        locked: false,
        prompt: chosen,
      };
      await writeRedis(dayMetaKey, JSON.stringify(meta));
      console.log(
        `[ensureDayPrompt] created day meta with prompt date=${date} prompt=${JSON.stringify(chosen)}`
      );
      return chosen;
    }

    const meta = parseDayMeta(rawMeta, dayMetaKey);
    if (meta.prompt !== undefined && meta.prompt.length > 0) {
      return meta.prompt;
    }

    const nextMeta: DayMeta = {
      ...meta,
      buckets: [...meta.buckets],
      prompt: chosen,
    };
    await writeRedis(dayMetaKey, JSON.stringify(nextMeta));
    console.log(
      `[ensureDayPrompt] backfilled prompt date=${date} prompt=${JSON.stringify(chosen)}`
    );
    return chosen;
  } catch (error) {
    console.error(
      `[guessStorage] ensureDayPrompt failed for date "${date}"`,
      error
    );
    throw error;
  }
};

const parseStreakRecord = (raw: string, key: string): StreakRecord => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      throw new Error('Streak payload is not an object');
    }

    const current = parsed.current;
    const longest = parsed.longest;
    const lastPlayed = parsed.lastPlayed;

    if (
      typeof current !== 'number' ||
      typeof longest !== 'number' ||
      typeof lastPlayed !== 'string' ||
      !Number.isFinite(current) ||
      !Number.isFinite(longest)
    ) {
      throw new Error('Streak payload has invalid fields');
    }

    return { current, longest, lastPlayed };
  } catch (error) {
    console.error(`[guessStorage] Failed to parse streak at key "${key}"`, error);
    throw error;
  }
};

/**
 * Update the user's play streak for a successful guess on `date` (UTC YYYY-MM-DD).
 *
 * Date-comparison logic (string equality on YYYY-MM-DD; both sides UTC):
 * - lastPlayed === yesterday  → continuing streak → current += 1
 * - lastPlayed === date       → already counted today → no change to current
 * - otherwise                 → gap or first play → current = 1
 *
 * Then longest = max(longest, current), lastPlayed = date, persist.
 */
export const updateStreak = async (
  userId: string,
  date: string
): Promise<StreakRecord> => {
  const streakKey = getStreakKey(userId);

  try {
    const raw = await readRedis(streakKey);
    const previous =
      raw === undefined ? { ...ZERO_STREAK } : parseStreakRecord(raw, streakKey);

    // "Yesterday" is the previous UTC calendar day relative to `date`, never local time.
    const yesterday = getUtcYesterday(date);

    let current = previous.current;

    if (previous.lastPlayed === date) {
      // Idempotent: same UTC day already applied this streak step.
      current = previous.current;
    } else if (previous.lastPlayed === yesterday) {
      // Played on the immediately previous UTC day → continue the streak.
      current = previous.current + 1;
    } else {
      // first play (lastPlayed === "") OR gap of 2+ UTC days → start at 1.
      current = 1;
    }

    const longest = Math.max(previous.longest, current);
    const next: StreakRecord = {
      current,
      longest,
      lastPlayed: date,
    };

    await writeRedis(streakKey, JSON.stringify(next));
    return next;
  } catch (error) {
    console.error(
      `[guessStorage] updateStreak failed for user "${userId}" and date "${date}"`,
      error
    );
    throw error;
  }
};

export type SubmitGuessResult =
  | { accepted: false; reason: 'already-played' }
  | { accepted: false; reason: 'day-locked' }
  | { accepted: true; streak: StreakRecord };

export const submitGuess = async (
  userId: string,
  date: string,
  value: number,
  confidence: number
): Promise<SubmitGuessResult> => {
  const guessKey = getGuessKey(userId, date);
  const dayMetaKey = getDayMetaKey(date);

  try {
    // Reject before any write if this day was finalized by the lock job.
    const currentMetaRaw = await readRedis(dayMetaKey);
    const currentMeta =
      currentMetaRaw === undefined
        ? { ...ZERO_DAY_META, buckets: emptyBuckets() }
        : parseDayMeta(currentMetaRaw, dayMetaKey);

    if (currentMeta.locked) {
      return { accepted: false, reason: 'day-locked' };
    }

    const existingGuess = await readRedis(guessKey);
    if (existingGuess !== undefined) {
      return { accepted: false, reason: 'already-played' };
    }

    const guessPayload: GuessRecord = {
      value,
      confidence,
      ts: Date.now(),
    };

    const setReply = await writeRedis(guessKey, JSON.stringify(guessPayload), {
      nx: true,
    });
    if (setReply !== 'OK') {
      return { accepted: false, reason: 'already-played' };
    }

    // Re-read meta after NX in case of concurrent updates; refuse if locked raced in.
    const metaAfterNxRaw = await readRedis(dayMetaKey);
    const metaAfterNx =
      metaAfterNxRaw === undefined
        ? { ...ZERO_DAY_META, buckets: emptyBuckets() }
        : parseDayMeta(metaAfterNxRaw, dayMetaKey);

    if (metaAfterNx.locked) {
      // Do not mutate locked aggregates. Leave the NX guess key (orphan is rare
      // and safer than writing locked meta); client/API still see day-locked.
      return { accepted: false, reason: 'day-locked' };
    }

    const total = metaAfterNx.total + value;
    const count = metaAfterNx.count + 1;
    const mean = count === 0 ? 0 : total / count;

    // Bucket histogram lives on the same day:*:meta object (one source of truth).
    const buckets = [...metaAfterNx.buckets];
    const bucketIndex = valueToBucketIndex(value);
    const previousBucketCount = buckets[bucketIndex] ?? 0;
    buckets[bucketIndex] = previousBucketCount + 1;

    const nextMeta: DayMeta = {
      total,
      count,
      mean,
      buckets,
      locked: false,
      // Preserve rotating prompt (display-only); never drop it on guess writes.
      prompt: metaAfterNx.prompt ?? getPromptForDate(date),
    };

    await writeRedis(dayMetaKey, JSON.stringify(nextMeta));

    // Index this user for the lock job (flair re-eval after final median).
    // Sorted set is concurrent-safe; Devvit has no set type / keyspace scan.
    await recordDayPlayer(date, userId);

    // Streak advances with the accepted guess (same call path — client never
    // has to remember a separate updateStreak step).
    const streak = await updateStreak(userId, date);

    return { accepted: true, streak };
  } catch (error) {
    console.error(
      `[guessStorage] submitGuess failed for user "${userId}" and date "${date}"`,
      error
    );
    throw error;
  }
};

/**
 * Record that `userId` played on `date` (idempotent via zAdd).
 * See {@link getDayPlayersKey} for why this index exists.
 */
export const recordDayPlayer = async (
  date: string,
  userId: string
): Promise<void> => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid date string (expected YYYY-MM-DD): "${date}"`);
  }
  try {
    await redis.zAdd(getDayPlayersKey(date), {
      member: userId,
      score: Date.now(),
    });
  } catch (error) {
    console.error(
      `[guessStorage] recordDayPlayer failed for date "${date}" user "${userId}"`,
      error
    );
    throw error;
  }
};

/** Remove a user from the day player index (debug reset). */
export const removeDayPlayer = async (
  date: string,
  userId: string
): Promise<void> => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid date string (expected YYYY-MM-DD): "${date}"`);
  }
  try {
    await redis.zRem(getDayPlayersKey(date), [userId]);
  } catch (error) {
    console.error(
      `[guessStorage] removeDayPlayer failed for date "${date}" user "${userId}"`,
      error
    );
    throw error;
  }
};

/** Usernames who submitted a guess on `date` (empty if none / pre-index days). */
export const getDayPlayers = async (date: string): Promise<string[]> => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid date string (expected YYYY-MM-DD): "${date}"`);
  }
  try {
    const rows = await redis.zRange(getDayPlayersKey(date), 0, -1);
    return rows.map((row) => row.member);
  } catch (error) {
    console.error(`[guessStorage] getDayPlayers failed for date "${date}"`, error);
    throw error;
  }
};

export const getGuess = async (
  userId: string,
  date: string
): Promise<GuessRecord | null> => {
  const guessKey = getGuessKey(userId, date);

  try {
    const rawGuess = await readRedis(guessKey);
    if (rawGuess === undefined) {
      return null;
    }
    return parseGuessRecord(rawGuess, guessKey);
  } catch (error) {
    console.error(
      `[guessStorage] getGuess failed for user "${userId}" and date "${date}"`,
      error
    );
    throw error;
  }
};

export const getDayMeta = async (date: string): Promise<DayMeta> => {
  const dayMetaKey = getDayMetaKey(date);

  try {
    const rawMeta = await readRedis(dayMetaKey);
    if (rawMeta === undefined) {
      return { ...ZERO_DAY_META, buckets: emptyBuckets() };
    }
    return parseDayMeta(rawMeta, dayMetaKey);
  } catch (error) {
    console.error(`[guessStorage] getDayMeta failed for date "${date}"`, error);
    throw error;
  }
};

/** Returns the day's 11-bucket histogram (zeros if the day has no meta yet). */
export const getBuckets = async (date: string): Promise<number[]> => {
  try {
    const meta = await getDayMeta(date);
    return [...meta.buckets];
  } catch (error) {
    console.error(`[guessStorage] getBuckets failed for date "${date}"`, error);
    throw error;
  }
};

// ---------------------------------------------------------------------------
// Observatory: locked-day star index (Phase 4)
// ---------------------------------------------------------------------------

/** Payload shown when a user taps a star in the Observatory. */
export type StarDetail = {
  date: string;
  /** Community mean for that locked day (from day:{date}:meta). */
  mean: number;
  /** Total guesses that day. */
  count: number;
};

const parseStarsIndex = (raw: string, key: string): string[] => {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('Stars index payload is not an array');
    }
    return parsed.filter(
      (entry): entry is string =>
        typeof entry === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry)
    );
  } catch (error) {
    console.error(
      `[guessStorage] Failed to parse stars index at key "${key}"`,
      error
    );
    throw error;
  }
};

/**
 * Append `date` (UTC YYYY-MM-DD) to `stars:index` if not already present.
 * Idempotent — safe to call more than once for the same date.
 * Ordered by append order (typically chronological when locked by a job).
 */
export const addStar = async (date: string): Promise<string[]> => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid date string (expected YYYY-MM-DD): "${date}"`);
  }

  try {
    const raw = await readRedis(STARS_INDEX_KEY);
    const current =
      raw === undefined ? [] : parseStarsIndex(raw, STARS_INDEX_KEY);

    if (current.includes(date)) {
      return [...current];
    }

    const next = [...current, date];
    await writeRedis(STARS_INDEX_KEY, JSON.stringify(next));
    return next;
  } catch (error) {
    console.error(`[guessStorage] addStar failed for date "${date}"`, error);
    throw error;
  }
};

/** Full ordered list of locked days in the Observatory (`stars:index`). */
export const getStars = async (): Promise<string[]> => {
  try {
    const raw = await readRedis(STARS_INDEX_KEY);
    if (raw === undefined) {
      return [];
    }
    return parseStarsIndex(raw, STARS_INDEX_KEY);
  } catch (error) {
    console.error('[guessStorage] getStars failed', error);
    throw error;
  }
};

/**
 * Locked-day summary for a star: date + mean + guess count from
 * `day:{date}:meta`. Returns zeros for mean/count if meta is missing.
 */
export const getStarDetail = async (date: string): Promise<StarDetail> => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid date string (expected YYYY-MM-DD): "${date}"`);
  }

  try {
    const meta = await getDayMeta(date);
    return {
      date,
      mean: meta.mean,
      count: meta.count,
    };
  } catch (error) {
    console.error(
      `[guessStorage] getStarDetail failed for date "${date}"`,
      error
    );
    throw error;
  }
};

/**
 * TEMP debug helper: write fake day meta for `date` and register it as a star.
 * Used to seed Observatory history without the Phase-5 lock job.
 */
export const seedStarDay = async (
  date: string,
  mean: number,
  count: number
): Promise<StarDetail> => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid date string (expected YYYY-MM-DD): "${date}"`);
  }
  if (!Number.isFinite(mean) || !Number.isFinite(count) || count < 0) {
    throw new Error('seedStarDay requires finite mean and non-negative count');
  }

  const safeCount = Math.round(count);
  const safeMean = Math.min(100, Math.max(0, mean));
  const total = safeMean * safeCount;

  // Spread count across a few buckets around the mean so meta looks plausible.
  const buckets = emptyBuckets();
  if (safeCount > 0) {
    const center = valueToBucketIndex(safeMean);
    const weights = [0.15, 0.25, 0.35, 0.15, 0.1];
    let assigned = 0;
    for (let i = 0; i < weights.length; i++) {
      const idx = Math.min(
        BUCKET_COUNT - 1,
        Math.max(0, center + i - 2)
      );
      const n =
        i === weights.length - 1
          ? safeCount - assigned
          : Math.floor(safeCount * (weights[i] ?? 0));
      buckets[idx] = (buckets[idx] ?? 0) + Math.max(0, n);
      assigned += Math.max(0, n);
    }
  }

  const meta: DayMeta = {
    total,
    count: safeCount,
    mean: safeCount === 0 ? 0 : total / safeCount,
    buckets,
    locked: true,
    prompt: getPromptForDate(date),
  };

  try {
    await writeRedis(getDayMetaKey(date), JSON.stringify(meta));
    await addStar(date);
    return { date, mean: meta.mean, count: meta.count };
  } catch (error) {
    console.error(
      `[guessStorage] seedStarDay failed for date "${date}"`,
      error
    );
    throw error;
  }
};

// ---------------------------------------------------------------------------
// Daily lock job: finalize yesterday + Observatory star
// ---------------------------------------------------------------------------

export type LockDayResult =
  | {
      action: 'skipped';
      reason: 'no-guesses';
      date: string;
      count: number;
      mean: number;
    }
  | {
      action: 'locked';
      date: string;
      count: number;
      mean: number;
      /** True when meta was already locked; still ensured stars:index entry. */
      alreadyLocked: boolean;
    };

/**
 * Finalize a single UTC day for the Observatory:
 * - if count === 0: skip (no star for empty days)
 * - else: set locked:true on day:{date}:meta, write back, addStar(date)
 *
 * Idempotent: re-running on an already-locked day re-calls addStar (no-op
 * if already indexed) and logs the same summary.
 */
export const lockDayAndAddStar = async (date: string): Promise<LockDayResult> => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`Invalid date string (expected YYYY-MM-DD): "${date}"`);
  }

  try {
    const meta = await getDayMeta(date);

    if (meta.count <= 0) {
      console.log(
        `[lockDayAndAddStar] SKIP date=${date} count=0 mean=${meta.mean} (no guesses — no star)`
      );
      return {
        action: 'skipped',
        reason: 'no-guesses',
        date,
        count: meta.count,
        mean: meta.mean,
      };
    }

    const alreadyLocked = meta.locked === true;
    if (!alreadyLocked) {
      const lockedMeta: DayMeta = {
        ...meta,
        buckets: [...meta.buckets],
        locked: true,
        // Keep display prompt if present (does not affect scoring).
        prompt: meta.prompt ?? getPromptForDate(date),
      };
      await writeRedis(getDayMetaKey(date), JSON.stringify(lockedMeta));
    }

    await addStar(date);

    console.log(
      `[lockDayAndAddStar] LOCKED date=${date} mean=${meta.mean} count=${meta.count}` +
        (alreadyLocked ? ' (already locked; ensured stars:index)' : ' (newly locked + star)')
    );

    return {
      action: 'locked',
      date,
      count: meta.count,
      mean: meta.mean,
      alreadyLocked,
    };
  } catch (error) {
    console.error(`[lockDayAndAddStar] failed for date "${date}"`, error);
    throw error;
  }
};

/**
 * Compute yesterday as UTC YYYY-MM-DD (same clock basis as API "today"),
 * then lock + star that day. Intended for the 00:05 UTC cron job.
 *
 * Also opens the new UTC day by storing today's rotating prompt on
 * day:{today}:meta (display-only; does not affect scoring).
 */
export const lockYesterdayAndAddStar = async (): Promise<LockDayResult> => {
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = getUtcYesterday(today);
  console.log(
    `[lockYesterdayAndAddStar] run at ${new Date().toISOString()} today=${today} yesterday=${yesterday}`
  );
  const result = await lockDayAndAddStar(yesterday);
  // Phase 5 "open new day": pick + persist today's prompt deterministically.
  try {
    const prompt = await ensureDayPrompt(today);
    console.log(
      `[lockYesterdayAndAddStar] opened today=${today} with prompt=${JSON.stringify(prompt)}`
    );
  } catch (error) {
    // Lock of yesterday already succeeded — don't fail the job if prompt write fails.
    console.error(
      `[lockYesterdayAndAddStar] ensureDayPrompt failed for today=${today}`,
      error
    );
  }
  return result;
};

export const hasPlayedToday = async (
  userId: string,
  date: string
): Promise<boolean> => {
  try {
    const guess = await getGuess(userId, date);
    return guess !== null;
  } catch (error) {
    console.error(
      `[guessStorage] hasPlayedToday failed for user "${userId}" and date "${date}"`,
      error
    );
    throw error;
  }
};

/** Read streak state (defaults to zeros if missing). Useful for tests / UI. */
export const getStreak = async (userId: string): Promise<StreakRecord> => {
  const streakKey = getStreakKey(userId);

  try {
    const raw = await readRedis(streakKey);
    if (raw === undefined) {
      return { ...ZERO_STREAK };
    }
    return parseStreakRecord(raw, streakKey);
  } catch (error) {
    console.error(`[guessStorage] getStreak failed for user "${userId}"`, error);
    throw error;
  }
};

