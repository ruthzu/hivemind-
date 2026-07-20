import Phaser, { Scene, GameObjects } from 'phaser';
import type { ErrorResponse, StarDetail, StarsResponse } from '../../shared/api';

// Calm night-sky palette — distinct from the brighter histogram scene.
const COLOR_BG = 0x050814;
const COLOR_BG_MID = 0x0a1030;
const COLOR_TITLE = '#e8eefc';
const COLOR_MUTED = '#8b95b0';
const COLOR_CAPTION = '#a8b4d0';
const COLOR_STAR = 0xfff6d8;
const COLOR_STAR_CORE = 0xffffff;
const COLOR_POPUP_BG = 0x0e1630;
const COLOR_POPUP_BORDER = 0x6b8cff;
const COLOR_POPUP_TEXT = '#f0f4ff';
const COLOR_POPUP_MUTED = '#9aabc8';
const COLOR_CLOSE = '#c5d0ef';

/** How many stars counts as "early" Observatory (show inviting caption). */
const EARLY_STAR_THRESHOLD = 10;

/** Minimum hit radius (world px) so mobile taps are reliable. */
const MIN_HIT_RADIUS = 22;

/** How-to-play lines (same content as guess-screen modal; scannable). */
const HOW_TO_PLAY_LINES: readonly string[] = [
  'Each day: guess where the crowd lands — not the "right" number.',
  'Slider 0–100, confidence stars, one guess per UTC day.',
  'After submit, watch the live histogram fill with everyone else.',
  'Midnight locks the day into a star here in the Observatory.',
  'Close (or confidently wrong) guesses earn flair by your name.',
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const isErrorResponse = (data: unknown): data is ErrorResponse =>
  isRecord(data) && data.status === 'error' && typeof data.message === 'string';

const isStarDetail = (value: unknown): value is StarDetail =>
  isRecord(value) &&
  typeof value.date === 'string' &&
  typeof value.mean === 'number' &&
  typeof value.count === 'number' &&
  Number.isFinite(value.mean) &&
  Number.isFinite(value.count);

const isStarsResponse = (data: unknown): data is StarsResponse =>
  isRecord(data) &&
  Array.isArray(data.dates) &&
  data.dates.every((d) => typeof d === 'string') &&
  Array.isArray(data.details) &&
  data.details.every(isStarDetail);

/**
 * Deterministic 32-bit hash from a date string (stable layout across reloads).
 */
const hashDate = (date: string): number => {
  let h = 2166136261;
  for (let i = 0; i < date.length; i++) {
    h ^= date.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  // Mix a bit more so consecutive dates scatter.
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return h >>> 0;
};

/** Unit float in [0, 1) from hash + salt. */
const unitFromHash = (h: number, salt: number): number => {
  const x = Math.imul(h ^ salt, 0x9e3779b1) >>> 0;
  return (x % 10_000) / 10_000;
};

type StarSprite = {
  date: string;
  detail: StarDetail;
  glow: GameObjects.Arc;
  core: GameObjects.Arc;
  hit: GameObjects.Zone;
  baseAlpha: number;
  twinklePhase: number;
  twinkleSpeed: number;
};

export class Observatory extends Scene {
  private statusText: GameObjects.Text | null = null;
  private titleText: GameObjects.Text | null = null;
  private captionText: GameObjects.Text | null = null;
  private backHint: GameObjects.Text | null = null;
  private helpHint: GameObjects.Text | null = null;
  private ambientGfx: GameObjects.Graphics | null = null;

  private stars: StarSprite[] = [];
  private detailsByDate = new Map<string, StarDetail>();
  private laidOut = false;

  // Popup layer (star detail + how-to-play share the same dim/card chrome)
  private popupRoot: GameObjects.Container | null = null;
  private popupDim: GameObjects.Rectangle | null = null;
  private popupCard: GameObjects.Container | null = null;
  private popupOpen = false;

  constructor() {
    super('Observatory');
  }

  /**
   * Phaser reuses scene instances — clear refs every start (histogram convention).
   */
  init(): void {
    this.statusText = null;
    this.titleText = null;
    this.captionText = null;
    this.backHint = null;
    this.helpHint = null;
    this.ambientGfx = null;
    this.stars = [];
    this.detailsByDate = new Map();
    this.laidOut = false;
    this.popupRoot = null;
    this.popupDim = null;
    this.popupCard = null;
    this.popupOpen = false;
  }

  create(): void {
    this.cameras.main.setBackgroundColor(COLOR_BG);

    this.statusText = this.add
      .text(0, 0, 'Opening the Observatory…', {
        fontFamily: 'system-ui, sans-serif',
        fontSize: '16px',
        color: COLOR_MUTED,
      })
      .setOrigin(0.5);

    this.scale.on('resize', this.onResize, this);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      this.scale.off('resize', this.onResize, this);
    });

    this.positionStatus();
    void this.fetchAndRender();
  }

  override update(_time: number, delta: number): void {
    if (!this.laidOut || this.stars.length === 0) {
      return;
    }
    // Gentle staggered twinkle — opacity only, no position jitter.
    for (const star of this.stars) {
      star.twinklePhase += (delta / 1000) * star.twinkleSpeed;
      const pulse = 0.55 + 0.45 * (0.5 + 0.5 * Math.sin(star.twinklePhase));
      const a = star.baseAlpha * pulse;
      star.core.setAlpha(Math.min(1, a));
      star.glow.setAlpha(Math.min(0.55, a * 0.45));
    }
  }

  private onResize = (): void => {
    if (!this.laidOut) {
      this.positionStatus();
      return;
    }
    this.layoutAll();
  };

  private positionStatus(): void {
    const { width, height } = this.scale;
    this.cameras.resize(width, height);
    if (this.statusText) {
      this.statusText.setPosition(width / 2, height / 2);
    }
  }

  private async fetchAndRender(): Promise<void> {
    try {
      // Same client→server pattern as Phase 1–3: fetch under /api/*
      const res = await fetch('/api/stars');
      const data: unknown = await res.json();

      if (isErrorResponse(data)) {
        this.showStatus(`Error: ${data.message}`);
        return;
      }
      if (!isStarsResponse(data)) {
        this.showStatus('Error: bad stars response');
        return;
      }

      this.detailsByDate.clear();
      for (const detail of data.details) {
        this.detailsByDate.set(detail.date, detail);
      }
      // Ensure every date has a detail entry (zeros if missing from response).
      for (const date of data.dates) {
        if (!this.detailsByDate.has(date)) {
          this.detailsByDate.set(date, { date, mean: 0, count: 0 });
        }
      }

      if (this.statusText) {
        this.statusText.destroy();
        this.statusText = null;
      }

      this.buildSky(data.dates);
      this.layoutAll();
      this.laidOut = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'fetch failed';
      this.showStatus(`Error: ${message}`);
    }
  }

  private showStatus(message: string): void {
    if (this.statusText) {
      this.statusText.setText(message);
      this.positionStatus();
    }
  }

  private buildSky(dates: string[]): void {
    const { width, height } = this.scale;

    // Soft vertical gradient via full-rect + ambient dust (no external assets).
    this.ambientGfx = this.add.graphics();
    this.drawAmbientBackdrop(width, height);

    this.titleText = this.add
      .text(0, 0, 'The Observatory', {
        fontFamily: 'system-ui, sans-serif',
        fontSize: '20px',
        fontStyle: 'bold',
        color: COLOR_TITLE,
      })
      .setOrigin(0.5, 0);

    this.captionText = this.add
      .text(0, 0, '', {
        fontFamily: 'system-ui, sans-serif',
        fontSize: '13px',
        color: COLOR_CAPTION,
        align: 'center',
        wordWrap: { width: Math.max(200, width - 48) },
      })
      .setOrigin(0.5, 0);

    this.backHint = this.add
      .text(0, 0, '← Back', {
        fontFamily: 'system-ui, sans-serif',
        fontSize: '14px',
        fontStyle: 'bold',
        color: COLOR_MUTED,
        backgroundColor: '#121a33aa',
        padding: { x: 12, y: 8 },
      })
      .setOrigin(0, 0)
      .setDepth(100)
      .setInteractive({ useHandCursor: true })
      .on('pointerdown', () => {
        this.game.events.emit('observatory-back');
      });

    // Unobtrusive "?" — same chrome as Back; opens how-to (opt-in, never auto).
    this.helpHint = this.add
      .text(0, 0, '?', {
        fontFamily: 'system-ui, sans-serif',
        fontSize: '16px',
        fontStyle: 'bold',
        color: COLOR_MUTED,
        backgroundColor: '#121a33aa',
        padding: { x: 14, y: 8 },
      })
      .setOrigin(1, 0)
      .setDepth(100)
      .setInteractive({ useHandCursor: true })
      .on('pointerdown', (pointer: Phaser.Input.Pointer) => {
        pointer.event?.stopPropagation();
        this.openHowToPlay();
      });

    // Participation range for size/brightness scaling.
    let maxCount = 1;
    for (const date of dates) {
      const d = this.detailsByDate.get(date);
      if (d && d.count > maxCount) {
        maxCount = d.count;
      }
    }

    for (const date of dates) {
      const detail = this.detailsByDate.get(date) ?? {
        date,
        mean: 0,
        count: 0,
      };
      const h = hashDate(date);
      const t = detail.count <= 0 ? 0 : detail.count / maxCount;
      // Subtle: more players → slightly larger / brighter.
      const radius = 2.2 + t * 3.8;
      const baseAlpha = 0.55 + t * 0.4;

      const glow = this.add.circle(0, 0, radius * 2.4, COLOR_STAR, 0.35);
      const core = this.add.circle(0, 0, radius, COLOR_STAR_CORE, 1);
      core.setStrokeStyle(1, COLOR_STAR, 0.55);

      // Large invisible hit target for touch (min ~44px diameter).
      const hitR = Math.max(MIN_HIT_RADIUS, radius * 3);
      const hit = this.add.zone(0, 0, hitR * 2, hitR * 2).setInteractive({
        hitArea: new Phaser.Geom.Circle(0, 0, hitR),
        hitAreaCallback: Phaser.Geom.Circle.Contains,
        useHandCursor: true,
      });

      // Capture detail now so popup is instant (no lag on tap).
      hit.on('pointerdown', (pointer: Phaser.Input.Pointer) => {
        pointer.event?.stopPropagation();
        this.openPopup(detail);
      });

      this.stars.push({
        date,
        detail,
        glow,
        core,
        hit,
        baseAlpha,
        twinklePhase: unitFromHash(h, 11) * Math.PI * 2,
        twinkleSpeed: 0.55 + unitFromHash(h, 22) * 1.1,
      });
    }

    this.setCaption(dates.length);

    // Dimmer + popup container (created once; shown on demand).
    this.popupDim = this.add
      .rectangle(0, 0, width, height, 0x02040c, 0.55)
      .setOrigin(0)
      .setVisible(false)
      .setInteractive()
      .on('pointerdown', () => {
        this.closePopup();
      });

    this.popupCard = this.add.container(0, 0).setVisible(false);
    this.popupRoot = this.add.container(0, 0, [this.popupDim, this.popupCard]);
    this.popupRoot.setDepth(1000);
  }

  private setCaption(starCount: number): void {
    if (!this.captionText) {
      return;
    }
    if (starCount === 0) {
      this.captionText.setText(
        'The sky is still empty — locked days will light up here.'
      );
      return;
    }
    if (starCount < EARLY_STAR_THRESHOLD) {
      this.captionText.setText(
        `Day ${starCount} of the Observatory — it's just getting started`
      );
      return;
    }
    this.captionText.setText(
      `${starCount} nights locked in the sky. Tap a star to remember.`
    );
  }

  private drawAmbientBackdrop(width: number, height: number): void {
    if (!this.ambientGfx) {
      return;
    }
    this.ambientGfx.clear();
    // Deep gradient bands
    const bands = 8;
    for (let i = 0; i < bands; i++) {
      const t = i / (bands - 1);
      const r = Phaser.Math.Linear(
        (COLOR_BG >> 16) & 0xff,
        (COLOR_BG_MID >> 16) & 0xff,
        t
      );
      const g = Phaser.Math.Linear(
        (COLOR_BG >> 8) & 0xff,
        (COLOR_BG_MID >> 8) & 0xff,
        t
      );
      const b = Phaser.Math.Linear(COLOR_BG & 0xff, COLOR_BG_MID & 0xff, t);
      const color = (r << 16) | (g << 8) | b;
      this.ambientGfx.fillStyle(color, 1);
      this.ambientGfx.fillRect(0, (height / bands) * i, width, height / bands + 1);
    }

    // Faint non-interactive dust so sparse skies still feel intentional.
    const dustCount = 48;
    for (let i = 0; i < dustCount; i++) {
      const hx = Math.imul(0x9e3779b1, i + 1) >>> 0;
      const x = (hx % 1000) / 1000;
      const y = ((hx >>> 10) % 1000) / 1000;
      const a = 0.12 + ((hx >>> 20) % 40) / 200;
      const s = 0.6 + ((hx >>> 5) % 10) / 10;
      this.ambientGfx.fillStyle(0xc8d4ff, a);
      this.ambientGfx.fillCircle(
        16 + x * (width - 32),
        48 + y * (height - 80),
        s
      );
    }
  }

  private layoutAll(): void {
    const { width, height } = this.scale;
    this.cameras.resize(width, height);

    this.drawAmbientBackdrop(width, height);

    const titleSize = width < 360 ? 17 : 20;
    if (this.titleText) {
      this.titleText.setFontSize(titleSize);
      this.titleText.setPosition(width / 2, 14);
    }
    if (this.captionText) {
      this.captionText.setWordWrapWidth(Math.max(200, width - 48));
      this.captionText.setFontSize(width < 360 ? 12 : 13);
      this.captionText.setPosition(width / 2, 42);
    }
    if (this.backHint) {
      this.backHint.setPosition(12, 12);
    }
    if (this.helpHint) {
      // Top-right, 44px-class hit via padding; stays clear of title center.
      this.helpHint.setPosition(width - 12, 12);
    }

    // Usable star field: leave header / footer padding.
    const padL = 28;
    const padR = 28;
    const padT = 78;
    const padB = 36;
    const fieldW = Math.max(40, width - padL - padR);
    const fieldH = Math.max(40, height - padT - padB);

    for (const star of this.stars) {
      const h = hashDate(star.date);
      // Two unit coords in (0,1) with a light radial bias away from dead center clutter.
      let u = unitFromHash(h, 1);
      let v = unitFromHash(h, 2);
      // Mild rejection of extreme edges so stars stay tappable.
      u = 0.06 + u * 0.88;
      v = 0.08 + v * 0.84;
      const x = padL + u * fieldW;
      const y = padT + v * fieldH;
      star.glow.setPosition(x, y);
      star.core.setPosition(x, y);
      star.hit.setPosition(x, y);
    }

    if (this.popupDim) {
      this.popupDim.setSize(width, height);
      this.popupDim.setPosition(0, 0);
    }
    if (this.popupOpen && this.popupCard) {
      // Re-center card on resize without losing content.
      this.popupCard.setPosition(width / 2, height / 2);
    }
  }

  private openPopup(detail: StarDetail): void {
    if (!this.popupDim || !this.popupCard) {
      return;
    }

    // Rebuild card content immediately from preloaded detail (no network).
    this.popupCard.removeAll(true);

    const { width, height } = this.scale;
    const cardW = Math.min(300, width - 40);
    const cardH = 168;

    const bg = this.add
      .rectangle(0, 0, cardW, cardH, COLOR_POPUP_BG, 0.96)
      .setStrokeStyle(1.5, COLOR_POPUP_BORDER, 0.85)
      .setOrigin(0.5);

    const dateLabel = this.add
      .text(0, -cardH / 2 + 22, detail.date, {
        fontFamily: 'system-ui, sans-serif',
        fontSize: '13px',
        fontStyle: 'bold',
        color: COLOR_POPUP_MUTED,
      })
      .setOrigin(0.5);

    const meanRounded =
      Math.abs(detail.mean - Math.round(detail.mean)) < 0.05
        ? String(Math.round(detail.mean))
        : detail.mean.toFixed(1);

    const meanText = this.add
      .text(0, -8, `Mean  ${meanRounded}`, {
        fontFamily: 'system-ui, sans-serif',
        fontSize: '26px',
        fontStyle: 'bold',
        color: COLOR_POPUP_TEXT,
      })
      .setOrigin(0.5);

    const players =
      detail.count === 1 ? '1 player' : `${detail.count} players`;
    const countText = this.add
      .text(0, 28, players, {
        fontFamily: 'system-ui, sans-serif',
        fontSize: '15px',
        color: COLOR_POPUP_MUTED,
      })
      .setOrigin(0.5);

    const { closeHit, closeGlyph } = this.buildPopupClose(cardW, cardH);

    // Stop card taps from dismissing via dimmer only when not on close.
    bg.setInteractive();
    bg.on('pointerdown', (pointer: Phaser.Input.Pointer) => {
      pointer.event?.stopPropagation();
    });

    this.popupCard.add([
      bg,
      dateLabel,
      meanText,
      countText,
      closeHit,
      closeGlyph,
    ]);
    this.showPopupCard(width, height);
  }

  /**
   * How-to-play overlay — same dimmer + card chrome as star detail.
   * Opt-in via "?"; never shown automatically.
   */
  private openHowToPlay(): void {
    if (!this.popupDim || !this.popupCard) {
      return;
    }

    this.popupCard.removeAll(true);

    const { width, height } = this.scale;
    const cardW = Math.min(300, width - 40);
    const lineH = 18;
    const padTop = 48;
    const padBot = 20;
    const bodyH = HOW_TO_PLAY_LINES.length * (lineH + 8) + 8;
    const cardH = Math.min(padTop + bodyH + padBot, height - 48);

    const bg = this.add
      .rectangle(0, 0, cardW, cardH, COLOR_POPUP_BG, 0.96)
      .setStrokeStyle(1.5, COLOR_POPUP_BORDER, 0.85)
      .setOrigin(0.5);

    const title = this.add
      .text(0, -cardH / 2 + 22, 'How to play', {
        fontFamily: 'system-ui, sans-serif',
        fontSize: '15px',
        fontStyle: 'bold',
        color: COLOR_POPUP_TEXT,
      })
      .setOrigin(0.5);

    const { closeHit, closeGlyph } = this.buildPopupClose(cardW, cardH);

    bg.setInteractive();
    bg.on('pointerdown', (pointer: Phaser.Input.Pointer) => {
      pointer.event?.stopPropagation();
    });

    const children: GameObjects.GameObject[] = [
      bg,
      title,
      closeHit,
      closeGlyph,
    ];

    let y = -cardH / 2 + padTop;
    HOW_TO_PLAY_LINES.forEach((line, i) => {
      const row = this.add
        .text(
          -cardW / 2 + 16,
          y,
          `${i + 1}. ${line}`,
          {
            fontFamily: 'system-ui, sans-serif',
            fontSize: '12px',
            color: COLOR_POPUP_MUTED,
            wordWrap: { width: cardW - 32 },
            lineSpacing: 2,
          }
        )
        .setOrigin(0, 0);
      children.push(row);
      y += Math.max(lineH + 8, row.height + 8);
    });

    this.popupCard.add(children);
    this.showPopupCard(width, height);
  }

  private buildPopupClose(
    cardW: number,
    cardH: number
  ): { closeHit: GameObjects.Rectangle; closeGlyph: GameObjects.Text } {
    // Close control — large enough for thumbs (~44px).
    const closeHit = this.add
      .rectangle(cardW / 2 - 22, -cardH / 2 + 22, 44, 44, 0x000000, 0.001)
      .setInteractive({ useHandCursor: true })
      .on('pointerdown', (pointer: Phaser.Input.Pointer) => {
        pointer.event?.stopPropagation();
        this.closePopup();
      });

    const closeGlyph = this.add
      .text(cardW / 2 - 22, -cardH / 2 + 22, '✕', {
        fontFamily: 'system-ui, sans-serif',
        fontSize: '18px',
        color: COLOR_CLOSE,
      })
      .setOrigin(0.5);

    return { closeHit, closeGlyph };
  }

  private showPopupCard(width: number, height: number): void {
    if (!this.popupDim || !this.popupCard) {
      return;
    }
    this.popupCard.setPosition(width / 2, height / 2);
    this.popupCard.setScale(0.92);
    this.popupCard.setAlpha(0);
    this.popupCard.setVisible(true);
    this.popupDim.setVisible(true);
    this.popupOpen = true;

    this.tweens.add({
      targets: this.popupCard,
      scale: 1,
      alpha: 1,
      duration: 140,
      ease: 'Cubic.easeOut',
    });
  }

  private closePopup(): void {
    if (!this.popupOpen || !this.popupDim || !this.popupCard) {
      return;
    }
    this.popupOpen = false;
    this.tweens.add({
      targets: this.popupCard,
      scale: 0.94,
      alpha: 0,
      duration: 100,
      ease: 'Cubic.easeIn',
      onComplete: () => {
        if (this.popupCard) {
          this.popupCard.setVisible(false);
          this.popupCard.removeAll(true);
        }
        if (this.popupDim) {
          this.popupDim.setVisible(false);
        }
      },
    });
  }
}
