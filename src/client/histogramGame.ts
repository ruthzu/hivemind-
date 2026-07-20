import * as Phaser from 'phaser';
import { AUTO, Game } from 'phaser';
import { Boot } from './scenes/Boot';
import { Preloader } from './scenes/Preloader';
import { Game as HistogramScene } from './scenes/Game';

export type StartHistogramOptions = {
  parentId: string;
  userValue: number | null;
  /** True only right after this user's successful submit (one-shot bar grow). */
  animateUserBucket: boolean;
};

let activeGame: Game | null = null;

/**
 * Boot the Phaser histogram into a DOM host (Boot → Preloader → Game).
 * Follows the template scene chain; registry carries launch options into Game.
 */
export const startHistogramGame = (options: StartHistogramOptions): Game => {
  if (activeGame) {
    activeGame.destroy(true);
    activeGame = null;
  }

  const parent = document.getElementById(options.parentId);
  if (!parent) {
    throw new Error(`Missing histogram parent #${options.parentId}`);
  }

  const width = parent.clientWidth || 360;
  const height = parent.clientHeight || 280;

  const game = new Game({
    type: AUTO,
    parent: options.parentId,
    backgroundColor: '#0b0f1a',
    scale: {
      mode: Phaser.Scale.RESIZE,
      autoCenter: Phaser.Scale.CENTER_BOTH,
      width,
      height,
    },
    scene: [Boot, Preloader, HistogramScene],
  });

  game.registry.set('userValue', options.userValue);
  game.registry.set('animateUserBucket', options.animateUserBucket);

  activeGame = game;
  return game;
};

export const destroyHistogramGame = (): void => {
  if (activeGame) {
    activeGame.destroy(true);
    activeGame = null;
  }
};
