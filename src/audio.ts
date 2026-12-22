import { createAudio } from '@pillowfort/web-kit/audio';

const TRACKS: Record<string, string> = {
  bgm: 'assets/audio/bgm_paris.mp3',
  step: 'assets/audio/sfx_step.wav',
  jump: 'assets/audio/sfx_jump.wav',
  dodge: 'assets/audio/sfx_dodge.wav',
  bark: 'assets/audio/sfx_bark.wav',
  croissant: 'assets/audio/sfx_croissant.wav',
  flour: 'assets/audio/sfx_flour_poof.wav',
  swing: 'assets/audio/sfx_baguette_swing.wav',
  hit: 'assets/audio/sfx_baguette_hit.wav',
  hurt: 'assets/audio/sfx_hurt.wav',
  rat: 'assets/audio/sfx_rat_squeak.wav',
  groan: 'assets/audio/sfx_zombie_groan.wav',
  craft: 'assets/audio/sfx_craft.wav',
  siren: 'assets/audio/sfx_siren.wav',
  levelClear: 'assets/audio/sfx_level_clear.wav',
  victory: 'assets/audio/sfx_victory.wav',
  gameover: 'assets/audio/sfx_gameover.wav',
};

export class GameAudio {
  private mgr = createAudio({
    bgmVolume: 0.34,
    sfxVolume: 0.72,
    muteStorageKey: 'baguette_bark_muted',
    defaultSfxMinGapMs: 45,
  });
  private loaded = false;
  private bgmPlaying = false;

  async preload(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      await this.mgr.load(TRACKS);
    } catch {
      // Safe fallback if audio fails in headless environment
    }
  }

  unlockAndStartBgm(): void {
    try {
      this.mgr.unlock();
      if (!this.bgmPlaying) {
        this.bgmPlaying = true;
        this.mgr.playBgm('bgm', { loop: true, volume: 0.34, fadeMs: 600 });
      }
    } catch {
      // Ignore autoplay errors
    }
  }

  playSfx(
    key: keyof typeof TRACKS,
    opts?: { volume?: number; rate?: number; jitter?: number; minGapMs?: number }
  ): void {
    try {
      this.mgr.playSfx(key, opts);
    } catch {
      // Ignore audio errors
    }
  }

  toggleMute(): boolean {
    this.mgr.toggleMute();
    return this.mgr.isMuted();
  }

  isMuted(): boolean {
    return this.mgr.isMuted();
  }

  dispose(): void {
    this.mgr.dispose();
  }
}
