import type {
  DayMetaResponse,
  ErrorResponse,
  HasPlayedResponse,
  StreakInfo,
  SubmitGuessResponse,
} from '../shared/api';
import {
  destroyHistogramGame,
  startHistogramGame,
} from './histogramGame';
import {
  destroyObservatoryGame,
  startObservatoryGame,
} from './observatoryGame';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const isErrorResponse = (data: unknown): data is ErrorResponse =>
  isRecord(data) && data.status === 'error' && typeof data.message === 'string';

const isStreakInfo = (value: unknown): value is StreakInfo =>
  isRecord(value) &&
  typeof value.current === 'number' &&
  typeof value.longest === 'number' &&
  typeof value.lastPlayed === 'string';

const isHasPlayedResponse = (data: unknown): data is HasPlayedResponse =>
  isRecord(data) &&
  typeof data.played === 'boolean' &&
  isStreakInfo(data.streak) &&
  (data.value === null || typeof data.value === 'number');

const isSubmitGuessResponse = (data: unknown): data is SubmitGuessResponse =>
  isRecord(data) &&
  typeof data.success === 'boolean' &&
  typeof data.alreadyPlayed === 'boolean' &&
  (data.streak === undefined || isStreakInfo(data.streak));

const isDayMetaResponse = (data: unknown): data is DayMetaResponse =>
  isRecord(data) &&
  typeof data.total === 'number' &&
  typeof data.count === 'number' &&
  typeof data.mean === 'number' &&
  Array.isArray(data.buckets) &&
  typeof data.locked === 'boolean' &&
  typeof data.prompt === 'string';

/** Fallback if day-meta is unavailable — mechanic is unchanged either way. */
const DEFAULT_PROMPT = 'What number will most players land on today?';

/** How-to-play copy: scannable, opt-in only (never auto-shown). */
const HOW_TO_PLAY_STEPS: readonly string[] = [
  "Each day has one question — you're not looking for the \"right\" number, you're guessing where the crowd will land.",
  'Drag the slider (0–100), rate your confidence, and submit. One guess per UTC day.',
  "Right after you lock in, watch the live histogram fill with everyone else's takes — see where you sit.",
  'At midnight the day freezes. That result becomes a star in the Observatory — a night sky of every past day.',
  'How close (or how confidently wrong) you were earns flair next to your name on the subreddit.',
];

const shell = document.getElementById('shell');
if (!shell) {
  throw new Error('Missing #shell mount point');
}

const state = {
  value: 50,
  confidence: null as number | null,
  sliderTouched: false,
  submitting: false,
};

const streakHeadline = (streak: StreakInfo): string => {
  if (streak.current <= 0) {
    return 'No active streak yet';
  }
  if (streak.current === 1) {
    return "You're on a 1-day streak!";
  }
  return `You're on a ${streak.current}-day streak!`;
};

const streakSubline = (streak: StreakInfo): string => {
  if (streak.longest <= 0) {
    return 'Come back tomorrow to keep it going.';
  }
  return `Longest: ${streak.longest} day${streak.longest === 1 ? '' : 's'}`;
};

const canSubmit = (): boolean =>
  state.sliderTouched && state.confidence !== null && !state.submitting;

const escapeHtml = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

/** Snapshot of the last results screen so Back from Observatory restores it. */
let lastResultsOpts: {
  title: string;
  subtitle: string;
  eyebrow: string;
  icon: string;
  iconClass: string;
  streak: StreakInfo;
  userValue: number | null;
  animateUserBucket: boolean;
} | null = null;

const mountHistogram = (
  userValue: number | null,
  animateUserBucket: boolean
): void => {
  const host = document.getElementById('histogram-host');
  if (!host) {
    return;
  }
  try {
    startHistogramGame({
      parentId: 'histogram-host',
      userValue,
      animateUserBucket,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'histogram failed';
    host.innerHTML = `<p class="meta-note">Could not load chart: ${escapeHtml(message)}</p>`;
  }
};

const openObservatory = (): void => {
  destroyHistogramGame();
  destroyObservatoryGame();
  shell.innerHTML = `
    <section class="observatory-shell" aria-label="The Observatory">
      <div id="observatory-host" class="observatory-host" role="img" aria-label="Night sky of locked days"></div>
    </section>
  `;
  requestAnimationFrame(() => {
    try {
      startObservatoryGame({
        parentId: 'observatory-host',
        onBack: () => {
          destroyObservatoryGame();
          if (lastResultsOpts) {
            // Returning from Observatory: skip one-shot bar animation.
            renderResultsShell({
              ...lastResultsOpts,
              animateUserBucket: false,
            });
          } else {
            void bootstrap();
          }
        },
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'observatory failed';
      renderError(message);
    }
  });
};

const renderError = (message: string): void => {
  shell.innerHTML = `
    <section class="card status-card">
      <div class="status-icon error" aria-hidden="true">!</div>
      <h1>Something went wrong</h1>
      <p class="meta-note">${escapeHtml(message)}</p>
    </section>
  `;
};

const renderResultsShell = (opts: {
  title: string;
  subtitle: string;
  eyebrow: string;
  icon: string;
  iconClass: string;
  streak: StreakInfo;
  userValue: number | null;
  animateUserBucket: boolean;
}): void => {
  lastResultsOpts = { ...opts };
  destroyObservatoryGame();

  shell.innerHTML = `
    <section class="card status-card results-card">
      <div class="status-icon ${opts.iconClass}" aria-hidden="true">${opts.icon}</div>
      <p class="eyebrow">${escapeHtml(opts.eyebrow)}</p>
      <h1>${escapeHtml(opts.title)}</h1>
      <p class="subtitle">${escapeHtml(opts.subtitle)}</p>
      <div class="streak-banner">
        <strong>${escapeHtml(streakHeadline(opts.streak))}</strong>
        <span>${escapeHtml(streakSubline(opts.streak))}</span>
      </div>
      <div class="histogram-wrap">
        <div id="histogram-host" class="histogram-host" role="img" aria-label="Guess histogram"></div>
      </div>
      ${
        opts.userValue !== null
          ? `<p class="meta-note">Gold bar + pulse = your guess (${opts.userValue}).</p>`
          : ''
      }
      <button type="button" class="observatory-btn" id="observatory-btn">
        See the Observatory
      </button>
    </section>
  `;

  const obsBtn = document.getElementById(
    'observatory-btn'
  ) as HTMLButtonElement | null;
  if (obsBtn) {
    obsBtn.addEventListener('click', () => {
      openObservatory();
    });
  }

  // Defer Phaser mount until the host has layout size.
  requestAnimationFrame(() => {
    mountHistogram(opts.userValue, opts.animateUserBucket);
  });
};

const renderAlreadyPlayed = (
  streak: StreakInfo,
  userValue: number | null
): void => {
  renderResultsShell({
    title: 'Already played',
    subtitle:
      "You've locked in today's guess. Here's where the crowd stands.",
    eyebrow: 'Today',
    icon: '✓',
    iconClass: 'played',
    streak,
    userValue,
    animateUserBucket: false,
  });
};

const renderSuccess = (streak: StreakInfo, userValue: number): void => {
  renderResultsShell({
    title: 'Submitted!',
    subtitle: 'Nice. Your take is in — watch your bar grow.',
    eyebrow: 'Guess locked in',
    icon: '★',
    iconClass: 'success',
    streak,
    userValue,
    animateUserBucket: true,
  });
};

const howToPlayModalHtml = (): string => {
  const steps = HOW_TO_PLAY_STEPS.map(
    (line) => `<li>${escapeHtml(line)}</li>`
  ).join('');
  return `
    <div class="howto-overlay" id="howto-overlay" hidden>
      <div class="howto-backdrop" id="howto-backdrop" tabindex="-1"></div>
      <div
        class="howto-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="howto-title"
        id="howto-card"
      >
        <div class="howto-card-header">
          <h2 id="howto-title">How to play</h2>
          <button type="button" class="howto-close" id="howto-close" aria-label="Close">
            ✕
          </button>
        </div>
        <ol class="howto-list">
          ${steps}
        </ol>
      </div>
    </div>
  `;
};

const wireHowToPlay = (): void => {
  const helpBtn = document.getElementById(
    'howto-open'
  ) as HTMLButtonElement | null;
  const overlay = document.getElementById('howto-overlay');
  const backdrop = document.getElementById('howto-backdrop');
  const closeBtn = document.getElementById(
    'howto-close'
  ) as HTMLButtonElement | null;
  const card = document.getElementById('howto-card');

  if (!helpBtn || !overlay || !backdrop || !closeBtn || !card) {
    return;
  }

  const open = (): void => {
    overlay.hidden = false;
    overlay.classList.add('is-open');
    closeBtn.focus();
  };

  const close = (): void => {
    overlay.classList.remove('is-open');
    overlay.hidden = true;
    helpBtn.focus();
  };

  helpBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    open();
  });
  closeBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    close();
  });
  backdrop.addEventListener('click', () => {
    close();
  });
  // Stop card clicks from bubbling to anything behind.
  card.addEventListener('click', (event) => {
    event.stopPropagation();
  });
  overlay.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && overlay.classList.contains('is-open')) {
      close();
    }
  });
};

const helpButtonHtml = (): string => `
  <button type="button" class="howto-open" id="howto-open" aria-label="How to play" title="How to play">
    <span class="howto-open-glyph" aria-hidden="true">?</span>
  </button>
`;

const renderForm = (prompt: string): void => {
  shell.innerHTML = `
    <section class="card card--guess" id="guess-form">
      <div class="card-top-row">
        <p class="eyebrow">Daily consensus</p>
        ${helpButtonHtml()}
      </div>
      <h1 class="daily-prompt">${escapeHtml(prompt)}</h1>
      <p class="subtitle">Drag the slider (0–100), rate your confidence, then submit. One guess per UTC day.</p>

      <div class="field">
        <div class="field-label-row">
          <span class="field-label" id="value-label">Your number</span>
          <span class="live-value" id="live-value" aria-live="polite">${state.value}</span>
        </div>
        <div class="slider-wrap">
          <div class="slider-track-bg" aria-hidden="true">
            <div class="slider-fill" id="slider-fill" style="width: ${state.value}%"></div>
          </div>
          <input
            class="guess-slider"
            id="guess-slider"
            type="range"
            min="0"
            max="100"
            step="1"
            value="${state.value}"
            aria-labelledby="value-label"
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow="${state.value}"
          />
        </div>
        <div class="range-ends"><span>0</span><span>100</span></div>
        <p class="hint" id="slider-hint">${
          state.sliderTouched ? '' : 'Move the slider to set your guess'
        }</p>
      </div>

      <div class="field">
        <div class="field-label-row">
          <span class="field-label" id="confidence-label">Confidence</span>
        </div>
        <div
          class="stars"
          id="stars"
          role="radiogroup"
          aria-labelledby="confidence-label"
        ></div>
        <p class="hint" id="confidence-hint">${
          state.confidence === null ? 'Tap a star to rate confidence (1–5)' : ''
        }</p>
      </div>

      <button type="button" class="submit-btn" id="submit-btn" disabled>
        Submit guess
      </button>
    </section>
    ${howToPlayModalHtml()}
  `;

  wireHowToPlay();

  const slider = document.getElementById('guess-slider') as HTMLInputElement | null;
  const liveValue = document.getElementById('live-value');
  const sliderFill = document.getElementById('slider-fill');
  const sliderHint = document.getElementById('slider-hint');
  const starsRoot = document.getElementById('stars');
  const confidenceHint = document.getElementById('confidence-hint');
  const submitBtn = document.getElementById('submit-btn') as HTMLButtonElement | null;

  if (!slider || !liveValue || !sliderFill || !starsRoot || !submitBtn) {
    renderError('UI failed to mount');
    return;
  }

  const syncSubmit = (): void => {
    submitBtn.disabled = !canSubmit();
    submitBtn.textContent = state.submitting ? 'Submitting…' : 'Submit guess';
  };

  const setValue = (raw: number): void => {
    const next = Math.min(100, Math.max(0, Math.round(raw)));
    state.value = next;
    state.sliderTouched = true;
    slider.value = String(next);
    slider.setAttribute('aria-valuenow', String(next));
    liveValue.textContent = String(next);
    sliderFill.style.width = `${next}%`;
    if (sliderHint) {
      sliderHint.textContent = '';
    }
    syncSubmit();
  };

  slider.addEventListener('input', () => {
    setValue(Number(slider.value));
  });
  slider.addEventListener('change', () => {
    setValue(Number(slider.value));
  });

  const onPointer = (event: PointerEvent): void => {
    if (event.buttons === 0 && event.type !== 'pointerdown') {
      return;
    }
    const rect = slider.getBoundingClientRect();
    if (rect.width <= 0) {
      return;
    }
    const t = (event.clientX - rect.left) / rect.width;
    setValue(t * 100);
  };
  slider.addEventListener('pointerdown', (event) => {
    slider.setPointerCapture(event.pointerId);
    onPointer(event);
  });
  slider.addEventListener('pointermove', onPointer);

  let hoverLevel = 0;

  const paintStars = (): void => {
    const active = hoverLevel > 0 ? hoverLevel : (state.confidence ?? 0);
    const buttons = starsRoot.querySelectorAll<HTMLButtonElement>('.star-btn');
    buttons.forEach((btn, index) => {
      const level = index + 1;
      const filled = level <= active;
      const selected = state.confidence !== null && level <= state.confidence;
      btn.classList.toggle('is-selected', selected || (hoverLevel > 0 && filled));
      btn.classList.toggle('is-hover', hoverLevel > 0 && filled);
      btn.setAttribute('aria-checked', state.confidence === level ? 'true' : 'false');
      btn.textContent = filled || selected ? '★' : '☆';
    });
  };

  for (let level = 1; level <= 5; level++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'star-btn';
    btn.dataset.level = String(level);
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-label', `${level} star${level === 1 ? '' : 's'}`);
    btn.textContent = '☆';

    btn.addEventListener('click', () => {
      state.confidence = level;
      if (confidenceHint) {
        confidenceHint.textContent = `Confidence: ${level} / 5`;
      }
      paintStars();
      syncSubmit();
    });

    btn.addEventListener('pointerenter', () => {
      hoverLevel = level;
      paintStars();
    });
    btn.addEventListener('pointerleave', () => {
      hoverLevel = 0;
      paintStars();
    });
    btn.addEventListener('focus', () => {
      hoverLevel = level;
      paintStars();
    });
    btn.addEventListener('blur', () => {
      hoverLevel = 0;
      paintStars();
    });

    starsRoot.appendChild(btn);
  }

  paintStars();
  syncSubmit();

  submitBtn.addEventListener('click', () => {
    void handleSubmit();
  });
};

const fetchTodayPrompt = async (): Promise<string> => {
  try {
    const res = await fetch('/api/day-meta');
    const data: unknown = await res.json();
    if (isDayMetaResponse(data) && data.prompt.trim().length > 0) {
      return data.prompt;
    }
  } catch {
    // Fall through to default — guess form still works without prompt.
  }
  return DEFAULT_PROMPT;
};

const handleSubmit = async (): Promise<void> => {
  if (!canSubmit() || state.confidence === null) {
    return;
  }

  state.submitting = true;
  const submitBtn = document.getElementById('submit-btn') as HTMLButtonElement | null;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting…';
  }

  try {
    const res = await fetch('/api/submit-guess', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: state.value,
        confidence: state.confidence,
      }),
    });
    const data: unknown = await res.json();

    if (isErrorResponse(data)) {
      renderError(data.message);
      return;
    }
    if (!isSubmitGuessResponse(data)) {
      renderError('Unexpected response from server');
      return;
    }
    if (data.success && data.streak) {
      // Success → results UI mounts Phaser; Game scene re-fetches /api/buckets
      // once and tweens the user's bar (no polling).
      renderSuccess(data.streak, state.value);
      return;
    }
    if (data.alreadyPlayed) {
      renderAlreadyPlayed(
        data.streak ?? { current: 0, longest: 0, lastPlayed: '' },
        state.value
      );
      return;
    }
    renderError('Submit failed');
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Network error';
    renderError(message);
  } finally {
    state.submitting = false;
  }
};

const bootstrap = async (): Promise<void> => {
  try {
    const res = await fetch('/api/has-played');
    const data: unknown = await res.json();

    if (isErrorResponse(data)) {
      renderError(data.message);
      return;
    }
    if (!isHasPlayedResponse(data)) {
      renderError('Unexpected response from server');
      return;
    }
    if (data.played) {
      renderAlreadyPlayed(data.streak, data.value);
      return;
    }
    const prompt = await fetchTodayPrompt();
    renderForm(prompt);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Network error';
    renderError(message);
  }
};

void bootstrap();
