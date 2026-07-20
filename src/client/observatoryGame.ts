import * as Phaser from 'phaser';
import { AUTO, Game } from 'phaser';
import { ObservatoryBoot } from './scenes/ObservatoryBoot';
import { Observatory } from './scenes/Observatory';

export type StartObservatoryOptions = {
  parentId: string;
  /** Called when the user chooses Back inside the scene. */
  onBack?: () => void;
};

let activeGame: Game | null = null;

/**
 * Boot the Observatory night-sky Phaser game into a DOM host.
 * Same mounting pattern as the histogram (Phase 3).
 */
export const startObservatoryGame = (
  options: StartObservatoryOptions
): Game => {
  if (activeGame) {
    activeGame.destroy(true);
    activeGame = null;
  }

  const parent = document.getElementById(options.parentId);
  if (!parent) {
    throw new Error(`Missing observatory parent #${options.parentId}`);
  }

  const width = parent.clientWidth || 360;
  const height = parent.clientHeight || 480;

  const game = new Game({
    type: AUTO,
    parent: options.parentId,
    backgroundColor: '#050814',
    scale: {
      mode: Phaser.Scale.RESIZE,
      autoCenter: Phaser.Scale.CENTER_BOTH,
      width,
      height,
    },
    scene: [ObservatoryBoot, Observatory],
  });

  if (options.onBack) {
    game.events.on('observatory-back', options.onBack);
  }

  activeGame = game;
  return game;
};

export const destroyObservatoryGame = (): void => {
  if (activeGame) {
    activeGame.destroy(true);
    activeGame = null;
  }
};
