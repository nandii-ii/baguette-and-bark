import type { GameScreen, HudSnapshot } from './types';

export interface HudCallbacks {
  onStart: () => void;
  onResume: () => void;
  onRestart: () => void;
  onNextLevel: () => void;
  onPauseToggle: () => void;
  onMuteToggle: () => void;
  onCraftClick: () => void;
}

export class HudController {
  private uiLayer = document.getElementById('ui-layer')!;
  private hpFill = document.getElementById('hp-fill')!;
  private hpText = document.getElementById('hp-text')!;
  private flourBadge = document.getElementById('flour-badge')!;
  private supplyBadge = document.getElementById('supply-badge')!;
  private baguetteBadge = document.getElementById('baguette-badge')!;
  private ctrlBaguette = document.getElementById('ctrl-baguette')!;
  private levelTag = document.getElementById('level-tag')!;
  private objectiveText = document.getElementById('objective-text')!;
  private alertBanner = document.getElementById('alert-banner')!;
  private contextPrompt = document.getElementById('context-prompt')!;
  private btnStart = document.getElementById('btn-start') as HTMLButtonElement;
  private btnMute = document.getElementById('btn-mute') as HTMLButtonElement;
  private btnCraft = document.getElementById('btn-craft') as HTMLButtonElement;

  private overlays: Record<Exclude<GameScreen, 'playing'>, HTMLElement> = {
    title: document.getElementById('overlay-title')!,
    paused: document.getElementById('overlay-pause')!,
    transition: document.getElementById('overlay-transition')!,
    gameover: document.getElementById('overlay-gameover')!,
    victory: document.getElementById('overlay-victory')!,
  };

  private goScore = document.getElementById('go-score')!;
  private goLevel = document.getElementById('go-level')!;
  private vicScore = document.getElementById('vic-score')!;
  private vicCroissants = document.getElementById('vic-croissants')!;

  private lastScreen: GameScreen | null = null;

  constructor(callbacks: HudCallbacks) {
    this.btnStart.addEventListener('click', () => {
      if (this.btnStart.getAttribute('data-gate') === 'loading') return;
      callbacks.onStart();
    });
    document.getElementById('btn-resume')!.addEventListener('click', callbacks.onResume);
    document.getElementById('btn-restart-pause')!.addEventListener('click', callbacks.onRestart);
    document.getElementById('btn-next-level')!.addEventListener('click', callbacks.onNextLevel);
    document.getElementById('btn-retry')!.addEventListener('click', callbacks.onRestart);
    document.getElementById('btn-play-again')!.addEventListener('click', callbacks.onRestart);
    document.getElementById('btn-pause')!.addEventListener('click', callbacks.onPauseToggle);
    this.btnMute.addEventListener('click', callbacks.onMuteToggle);
    this.btnCraft.addEventListener('click', callbacks.onCraftClick);
  }

  setReady(): void {
    this.btnStart.textContent = 'Play';
    this.btnStart.setAttribute('data-gate', 'ready');
  }

  update(snap: HudSnapshot): void {
    if (this.lastScreen !== snap.screen) {
      this.lastScreen = snap.screen;
      this.uiLayer.style.display = snap.screen === 'playing' || snap.screen === 'paused' ? 'flex' : 'none';
      for (const [key, el] of Object.entries(this.overlays)) {
        el.classList.toggle('hidden', key !== snap.screen);
      }
      if (snap.screen === 'gameover') {
        this.goScore.textContent = String(snap.score);
        this.goLevel.textContent = String(snap.level);
      } else if (snap.screen === 'victory') {
        this.vicScore.textContent = String(snap.score);
        this.vicCroissants.textContent = String(snap.croissants);
      }
    }

    const hpPct = Math.max(0, Math.min(100, Math.round((snap.hp / snap.maxHp) * 100)));
    this.hpFill.style.width = `${hpPct}%`;
    this.hpText.textContent = String(Math.ceil(snap.hp));
    this.flourBadge.textContent = `Flour: ${snap.flourPacks}`;
    this.supplyBadge.textContent = `Scraps: ${snap.supplies}/2`;
    this.baguetteBadge.style.display = snap.hasBaguette ? 'inline-flex' : 'none';
    this.ctrlBaguette.style.display = snap.hasBaguette ? 'inline' : 'none';
    this.btnCraft.style.display = snap.canCraft ? 'inline-flex' : 'none';

    this.levelTag.textContent = snap.levelName;
    this.objectiveText.textContent = snap.objective;
    this.btnMute.textContent = snap.muted ? 'SFX Off' : 'SFX On';

    if (snap.contextPrompt) {
      this.contextPrompt.textContent = snap.contextPrompt;
      this.contextPrompt.classList.add('visible');
    } else {
      this.contextPrompt.classList.remove('visible');
    }

    if (snap.alertText) {
      this.alertBanner.textContent = snap.alertText;
      this.alertBanner.classList.add('visible');
    } else {
      this.alertBanner.classList.remove('visible');
    }
  }
}
