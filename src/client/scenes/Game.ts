import Phaser, { Scene, GameObjects } from 'phaser';
import {
  BUCKET_COUNT,
  BUCKET_LABELS,
  valueToBucketIndex,
} from '../../shared/buckets';
import type { BucketsResponse, ErrorResponse } from '../../shared/api';

/** Registry / scene data keys set by the DOM shell before Phaser boots. */
export type HistogramLaunchData = {
  /** User's guess value (0–100); null if unknown (no "you" marker). */
  userValue: number | null;
  /**
   * When true, the user's bucket bar grows from (count-1) → count with a
   * bounce tween after a post-submit re-fetch. One-shot — not polling.
   */
  animateUserBucket: boolean;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const isErrorResponse = (data: unknown): data is ErrorResponse =>
  isRecord(data) && data.status === 'error' && typeof data.message === 'string';

const isBucketsResponse = (data: unknown): data is BucketsResponse =>
  isRecord(data) &&
  Array.isArray(data.buckets) &&
  data.buckets.length === BUCKET_COUNT &&
  data.buckets.every((n) => typeof n === 'number' && Number.isFinite(n));

// High-contrast palette (readable on small mobile screens)
const COLOR_BG = 0x0b0f1a;
const COLOR_BAR = 0x4da3ff;
const COLOR_BAR_USER = 0xffd166;
const COLOR_MARKER = 0xffffff;
const COLOR_MARKER_GLOW = 0xffd166;
const COLOR_AXIS = 0x3a4258;
const COLOR_LABEL = '#c5cce0';
const COLOR_TITLE = '#f4f6fb';
const COLOR_MUTED = '#9aa3b8';

const TWEEN_MS = 420;

export class Game extends Scene {
  private userValue: number | null = null;
  private animateUserBucket = false;

  private bars: GameObjects.Rectangle[] = [];
  private labels: GameObjects.Text[] = [];
  private countLabels: GameObjects.Text[] = [];
  private marker: GameObjects.Arc | null = null;
  private markerGlow: GameObjects.Arc | null = null;
  private titleText: GameObjects.Text | null = null;
  private statusText: GameObjects.Text | null = null;
  private baselineGfx: GameObjects.Graphics | null = null;

  private buckets: number[] = Array.from({ length: BUCKET_COUNT }, () => 0);
  private laidOut = false;

  constructor() {
    super('Game');
  }

  /**
   * Phaser reuses scene instances — clear refs every start (MainMenu convention).
   */
  init(data?: Partial<HistogramLaunchData>): void {
    const fromRegistryUser = this.registry.get('userValue');
    const fromRegistryAnimate = this.registry.get('animateUserBucket');

    this.userValue =
      data?.userValue !== undefined
        ? data.userValue
        : typeof fromRegistryUser === 'number'
          ? fromRegistryUser
          : fromRegistryUser === null
            ? null
            : null;

    this.animateUserBucket =
      data?.animateUserBucket !== undefined
        ? data.animateUserBucket
        : fromRegistryAnimate === true;

    this.bars = [];
    this.labels = [];
    this.countLabels = [];
    this.marker = null;
    this.markerGlow = null;
    this.titleText = null;
    this.statusText = null;
    this.baselineGfx = null;
    this.buckets = Array.from({ length: BUCKET_COUNT }, () => 0);
    this.laidOut = false;
  }

  create(): void {
    this.cameras.main.setBackgroundColor(COLOR_BG);
    this.statusText = this.add
      .text(0, 0, 'Loading consensus…', {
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

  private onResize = (): void => {
    if (!this.laidOut) {
      this.positionStatus();
      return;
    }
    this.layoutBars(false);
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
      // Same client→server pattern as Phase 1: fetch under /api/*
      const res = await fetch('/api/buckets');
      const data: unknown = await res.json();

      if (isErrorResponse(data)) {
        this.showStatus(`Error: ${data.message}`);
        return;
      }
      if (!isBucketsResponse(data)) {
        this.showStatus('Error: bad buckets response');
        return;
      }

      this.buckets = data.buckets.map((n) => Math.max(0, Math.round(n)));
      if (this.statusText) {
        this.statusText.destroy();
        this.statusText = null;
      }
      this.buildChart();
      this.layoutBars(this.animateUserBucket);
      // One-shot animation only after the post-submit re-fetch path.
      this.animateUserBucket = false;
      this.registry.set('animateUserBucket', false);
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

  private buildChart(): void {
    this.titleText = this.add
      .text(0, 0, "Today's guesses", {
        fontFamily: 'system-ui, sans-serif',
        fontSize: '18px',
        fontStyle: 'bold',
        color: COLOR_TITLE,
      })
      .setOrigin(0.5, 0);

    this.baselineGfx = this.add.graphics();

    for (let i = 0; i < BUCKET_COUNT; i++) {
      const isUser =
        this.userValue !== null && valueToBucketIndex(this.userValue) === i;
      const bar = this.add
        .rectangle(0, 0, 10, 4, isUser ? COLOR_BAR_USER : COLOR_BAR)
        .setOrigin(0.5, 1);
      this.bars.push(bar);

      const label = this.add
        .text(0, 0, BUCKET_LABELS[i] ?? String(i), {
          fontFamily: 'system-ui, sans-serif',
          fontSize: '10px',
          color: COLOR_LABEL,
        })
        .setOrigin(0.5, 0);
      this.labels.push(label);

      const countLabel = this.add
        .text(0, 0, '', {
          fontFamily: 'system-ui, sans-serif',
          fontSize: '11px',
          fontStyle: 'bold',
          color: isUser ? '#ffd166' : COLOR_MUTED,
        })
        .setOrigin(0.5, 1);
      this.countLabels.push(countLabel);
    }

    if (this.userValue !== null) {
      this.markerGlow = this.add.circle(0, 0, 10, COLOR_MARKER_GLOW, 0.35);
      this.marker = this.add.circle(0, 0, 5, COLOR_MARKER);
      this.marker.setStrokeStyle(2, COLOR_MARKER_GLOW, 1);

      this.tweens.add({
        targets: [this.marker, this.markerGlow],
        scale: 1.35,
        duration: 650,
        yoyo: true,
        repeat: -1,
        ease: 'Sine.easeInOut',
      });
    }

    this.laidOut = true;
  }

  /**
   * Positions bars from current buckets. When `animateUser` is true, the
   * user's bucket starts at the pre-increment height and tweens up with bounce.
   */
  private layoutBars(animateUser: boolean): void {
    const { width, height } = this.scale;
    this.cameras.resize(width, height);

    const padX = Math.max(12, width * 0.04);
    const topPad = 44;
    const bottomPad = 36;
    const chartBottom = height - bottomPad;
    const maxBarHeight = Math.max(40, chartBottom - topPad - 28);

    if (this.titleText) {
      this.titleText.setPosition(width / 2, 10);
      const titleSize = width < 360 ? 15 : 18;
      this.titleText.setFontSize(titleSize);
    }

    if (this.baselineGfx) {
      this.baselineGfx.clear();
      this.baselineGfx.lineStyle(2, COLOR_AXIS, 1);
      this.baselineGfx.lineBetween(padX, chartBottom, width - padX, chartBottom);
    }

    const innerW = width - padX * 2;
    const slot = innerW / BUCKET_COUNT;
    const barW = Math.max(8, slot * 0.62);

    const maxCount = Math.max(1, ...this.buckets);
    const userBucket =
      this.userValue !== null ? valueToBucketIndex(this.userValue) : -1;

    for (let i = 0; i < BUCKET_COUNT; i++) {
      const bar = this.bars[i];
      const label = this.labels[i];
      const countLabel = this.countLabels[i];
      if (!bar || !label || !countLabel) {
        continue;
      }

      const count = this.buckets[i] ?? 0;
      const targetH = count <= 0 ? 0 : (count / maxCount) * maxBarHeight;
      const x = padX + slot * i + slot / 2;

      bar.setPosition(x, chartBottom);
      bar.setDisplaySize(barW, Math.max(targetH, count > 0 ? 3 : 0));

      // Start height for one-shot grow: previous count (after this user's +1).
      let startH = targetH;
      if (animateUser && i === userBucket && count > 0) {
        const prevCount = Math.max(0, count - 1);
        startH = prevCount <= 0 ? 0 : (prevCount / maxCount) * maxBarHeight;
        bar.setDisplaySize(barW, Math.max(startH, prevCount > 0 ? 3 : 0));
      }

      countLabel.setText(count > 0 ? String(count) : '');
      countLabel.setPosition(x, chartBottom - Math.max(targetH, 0) - 6);
      if (animateUser && i === userBucket) {
        countLabel.setAlpha(0);
      }

      const fontSize = width < 360 ? 8 : 10;
      label.setFontSize(fontSize);
      label.setPosition(x, chartBottom + 6);
      // On narrow screens show abbreviated labels for middle buckets
      if (width < 340 && i > 0 && i < BUCKET_COUNT - 1 && i % 2 === 1) {
        label.setText('');
      } else {
        label.setText(BUCKET_LABELS[i] ?? '');
      }

      if (animateUser && i === userBucket && startH !== targetH) {
        this.tweens.add({
          targets: bar,
          displayHeight: Math.max(targetH, 3),
          duration: TWEEN_MS,
          ease: 'Back.easeOut',
          onUpdate: () => {
            countLabel.setPosition(x, chartBottom - bar.displayHeight - 6);
          },
          onComplete: () => {
            bar.setDisplaySize(barW, Math.max(targetH, count > 0 ? 3 : 0));
            countLabel.setPosition(x, chartBottom - targetH - 6);
            countLabel.setAlpha(1);
            this.placeMarker(x, chartBottom - targetH);
          },
        });
        this.tweens.add({
          targets: countLabel,
          alpha: 1,
          duration: TWEEN_MS,
          delay: 120,
        });
      }
    }

    if (userBucket >= 0) {
      const x = padX + slot * userBucket + slot / 2;
      const count = this.buckets[userBucket] ?? 0;
      const targetH = count <= 0 ? 0 : (count / maxCount) * maxBarHeight;
      if (animateUser) {
        // Place at start height; onComplete moves to final (also runs placeMarker).
        const prevCount = Math.max(0, count - 1);
        const startH =
          prevCount <= 0 ? 0 : (prevCount / maxCount) * maxBarHeight;
        this.placeMarker(x, chartBottom - startH);
        if (this.marker) {
          this.tweens.add({
            targets: [this.marker, this.markerGlow].filter(Boolean),
            y: chartBottom - targetH - 14,
            duration: TWEEN_MS,
            ease: 'Back.easeOut',
          });
        }
      } else {
        this.placeMarker(x, chartBottom - targetH);
      }
    }
  }

  private placeMarker(barX: number, barTopY: number): void {
    if (!this.marker) {
      return;
    }
    const y = barTopY - 14;
    this.marker.setPosition(barX, y);
    if (this.markerGlow) {
      this.markerGlow.setPosition(barX, y);
    }
  }
}
