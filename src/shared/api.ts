export type InitResponse = {
  type: 'init';
  postId: string;
  count: number;
  username: string;
};

export type IncrementResponse = {
  type: 'increment';
  postId: string;
  count: number;
};

export type DecrementResponse = {
  type: 'decrement';
  postId: string;
  count: number;
};

/** Play-streak state for a user (UTC calendar days). */
export type StreakInfo = {
  current: number;
  longest: number;
  lastPlayed: string;
};

export type SubmitGuessResponse = {
  success: boolean;
  alreadyPlayed: boolean;
  /** Present when success is true (streak just updated with this guess). */
  streak?: StreakInfo;
  /**
   * Flair tier after this guess (only on success). `changed` is true when
   * Reddit setUserFlair was called because the tier differed from last time.
   */
  flair?: {
    tier: string;
    text: string;
    changed: boolean;
  };
};

export type HasPlayedResponse = {
  played: boolean;
  streak: StreakInfo;
  /** User's submitted value for today when played; otherwise null. */
  value: number | null;
};

export type DayMetaResponse = {
  total: number;
  count: number;
  mean: number;
  buckets: number[];
  /** True once the daily lock job has finalized this day. */
  locked: boolean;
  /**
   * Rotating display prompt for the guess screen (display-only).
   * Always present for "today" once ensureDayPrompt has run.
   */
  prompt: string;
};

export type BucketsResponse = {
  buckets: number[];
};

/** One locked day in the Observatory (from day:{date}:meta). */
export type StarDetail = {
  date: string;
  mean: number;
  count: number;
};

/** Full Observatory index + optional preloaded details for instant popups. */
export type StarsResponse = {
  dates: string[];
  /** Parallel details for each date (same order as `dates`). */
  details: StarDetail[];
};

export type StarDetailResponse = StarDetail;

export type ErrorResponse = {
  status: 'error';
  message: string;
};

/** TEMP debug: seed historical Observatory days — remove before launch. */
export type DebugSeedStarsResponse = {
  seeded: number;
  dates: string[];
  message: string;
};

/** TEMP debug: run lock job / lock a date — remove before launch. */
export type DebugLockDayResponse = {
  action: 'skipped' | 'locked';
  date: string;
  count: number;
  mean: number;
  alreadyLocked?: boolean;
  reason?: string;
  message: string;
  /** Post-lock flair re-eval summary (when day was locked). */
  flairReapply?: {
    date: string;
    candidates: number;
    evaluated: number;
    flairUpdated: number;
    errors: number;
  };
};
