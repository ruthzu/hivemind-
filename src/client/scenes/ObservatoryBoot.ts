import { Scene } from 'phaser';

/**
 * Minimal boot for the Observatory Phaser instance (no bright template assets).
 * Mirrors histogram Boot → next scene chain without loading bg/logo.
 */
export class ObservatoryBoot extends Scene {
  constructor() {
    super('ObservatoryBoot');
  }

  create(): void {
    this.scene.start('Observatory');
  }
}
