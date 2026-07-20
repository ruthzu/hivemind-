import { Scene } from 'phaser';

export class Preloader extends Scene {
  constructor() {
    super('Preloader');
  }

  init() {
    // Background loaded in Boot — show while remaining assets load (template pattern).
    this.add.image(512, 384, 'background');

    this.add.rectangle(512, 384, 468, 32).setStrokeStyle(1, 0xffffff);
    const bar = this.add.rectangle(512 - 230, 384, 4, 28, 0xffffff);

    this.load.on('progress', (progress: number) => {
      bar.width = 4 + 460 * progress;
    });
  }

  preload() {
    this.load.setPath('../assets');
    this.load.image('logo', 'logo.png');
  }

  create() {
    // Skip MainMenu demo — histogram is the gameplay scene for this phase.
    const userValue = this.registry.get('userValue');
    const animateUserBucket = this.registry.get('animateUserBucket') === true;

    this.scene.start('Game', {
      userValue: typeof userValue === 'number' ? userValue : null,
      animateUserBucket,
    });
  }
}
