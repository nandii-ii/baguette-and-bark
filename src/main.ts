import * as THREE from 'three';
import { setTouchControls } from '@pillowfort/web-kit/platform';
import { GameAudio } from './audio';
import {
  createPickupInstance,
  DogEntity,
  EnemyEntity,
  PlayerEntity,
  VfxSystem,
  type FlourProjectile,
  type PickupInstance,
} from './entities';
import { HudController } from './hud';
import { buildLevel1, buildLevel2 } from './levels';
import { cloneProp, loadAllAssets, type LoadedAssets } from './models';
import { warmupShaders } from './shaderWarmup';
import type { GameScreen, GameStateSnapshot, LevelConfig, PickupKind } from './types';

class BaguetteAndBarkGame {
  private canvas: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;

  private sunLight: THREE.DirectionalLight;
  private rimLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private fog = new THREE.FogExp2('#1d3238', 0.017);

  private assets!: LoadedAssets;
  private audio = new GameAudio();
  private hud: HudController;
  private vfx = new VfxSystem();

  private player!: PlayerEntity;
  private dog!: DogEntity;
  private level!: LevelConfig;
  private enemies: EnemyEntity[] = [];
  private pickups: PickupInstance[] = [];
  private projectiles: FlourProjectile[] = [];
  private dynamicGroup = new THREE.Group();

  private screen: GameScreen = 'title';
  private currentLevelNum: 1 | 2 = 1;
  private score = 0;
  private flourPacks = 2;
  private supplies = 0;
  private croissantsCollected = 0;
  private alertText = '';
  private alertTimer = 0;
  private hitStopTimer = 0;
  private shakeTimer = 0;
  private shakeMag = 0;
  private sirenTriggered = false;
  private elapsedInLevel = 0;
  private simTime = 0;
  private accumulator = 0;
  private lastRafTime = 0;
  private disposed = false;

  private keys = new Set<string>();
  private jumpQueued = false;
  private dodgeQueued = false;
  private fetchQueued = false;
  private flourQueued = false;
  private swingQueued = false;
  private craftQueued = false;

  private camPos = new THREE.Vector3(0, 6.2, 9.5);
  private camLook = new THREE.Vector3(0, 1.5, -6);

  constructor() {
    this.canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.AgXToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.camera = new THREE.PerspectiveCamera(56, window.innerWidth / window.innerHeight, 0.2, 260);
    this.scene.fog = this.fog;

    // Constant 3-point world light rig (never added/removed mid-gameplay to prevent shader recompiles)
    this.hemiLight = new THREE.HemisphereLight(0xbbe0f5, 0x3b4846, 1.25);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xffe1b5, 2.35);
    this.sunLight.position.set(14, 24, 14);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(1024, 1024);
    this.sunLight.shadow.camera.near = 2;
    this.sunLight.shadow.camera.far = 70;
    const s = 22;
    this.sunLight.shadow.camera.left = -s;
    this.sunLight.shadow.camera.right = s;
    this.sunLight.shadow.camera.top = s;
    this.sunLight.shadow.camera.bottom = -s;
    this.sunLight.shadow.bias = -0.0005;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    this.rimLight = new THREE.DirectionalLight(0x6bd4ff, 0.72);
    this.rimLight.position.set(-14, 12, -16);
    this.scene.add(this.rimLight);

    this.scene.add(this.dynamicGroup);
    this.scene.add(this.vfx.group);

    this.hud = new HudController({
      onStart: () => this.startGame(),
      onResume: () => this.resumeGame(),
      onRestart: () => this.restartGame(),
      onNextLevel: () => this.enterLevel2(),
      onPauseToggle: () => this.togglePause(),
      onMuteToggle: () => {
        this.audio.toggleMute();
        this.syncHud();
      },
      onCraftClick: () => {
        this.craftQueued = true;
      },
    });

    this.bindEvents();
    this.exposeWindowHandle();
    void this.boot();
  }

  private async boot(): Promise<void> {
    const [assets] = await Promise.all([
      loadAllAssets(),
      this.audio.preload(),
      document.fonts?.ready?.catch(() => undefined),
    ]);
    this.assets = assets;

    this.player = new PlayerEntity(assets);
    this.dog = new DogEntity(assets);
    this.dynamicGroup.add(this.player.root);
    this.dynamicGroup.add(this.dog.root);

    this.loadLevel(1, false);
    this.updateCamera(1.0);

    await warmupShaders({
      renderer: this.renderer,
      scene: this.scene,
      camera: this.camera,
      textures: [
        assets.textures.sewerStone,
        assets.textures.parisCobble,
        assets.textures.cafePlaster,
      ],
    });

    this.hud.setReady();
    this.syncHud();
    this.lastRafTime = performance.now();
    requestAnimationFrame((t) => this.loop(t));
  }

  private bindEvents(): void {
    window.addEventListener('resize', () => {
      if (this.disposed) return;
      const w = window.innerWidth;
      const h = window.innerHeight;
      this.camera.aspect = w / Math.max(1, h);
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h, false);
    });

    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
    });

    window.addEventListener('keydown', (e) => {
      const code = e.code;
      this.keys.add(code);
      if (code === 'KeyP' || code === 'Escape') {
        if (this.screen === 'playing') this.pauseGame();
        else if (this.screen === 'paused') this.resumeGame();
        return;
      }
      if (this.screen !== 'playing') return;
      if (code === 'Space') {
        e.preventDefault();
        this.jumpQueued = true;
      } else if (code === 'ShiftLeft' || code === 'ShiftRight') {
        this.dodgeQueued = true;
      } else if (code === 'KeyE') {
        this.fetchQueued = true;
      } else if (code === 'KeyQ' || code === 'KeyF') {
        this.flourQueued = true;
      } else if (code === 'KeyJ') {
        this.swingQueued = true;
      } else if (code === 'KeyC') {
        this.craftQueued = true;
      }
    });

    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.code);
    });

    this.canvas.addEventListener('pointerdown', (e) => {
      this.audio.unlockAndStartBgm();
      if (this.screen === 'playing' && e.button === 0) {
        if (this.player?.hasBaguette) {
          this.swingQueued = true;
        }
      }
    });
  }

  private updateTouchControls(): void {
    if (this.screen === 'playing') {
      setTouchControls({
        dpad: 'wasd',
        a: { label: 'Jump', key: 'Space' },
        b: { label: 'Dodge', key: 'ShiftLeft' },
        x: { label: 'Fetch', key: 'KeyE' },
        y: this.player?.hasBaguette
          ? { label: 'Whack', key: 'KeyJ' }
          : { label: 'Flour', key: 'KeyQ' },
      });
    } else {
      setTouchControls(null);
    }
  }

  private showAlert(msg: string, duration = 4.0): void {
    this.alertText = msg;
    this.alertTimer = duration;
  }

  private loadLevel(num: 1 | 2, keepBaguette: boolean): void {
    if (this.level) {
      this.scene.remove(this.level.root);
    }
    for (const e of this.enemies) this.dynamicGroup.remove(e.root);
    for (const p of this.pickups) this.dynamicGroup.remove(p.root);
    for (const pr of this.projectiles) this.dynamicGroup.remove(pr.mesh);
    this.enemies = [];
    this.pickups = [];
    this.projectiles = [];
    this.vfx.clear();

    this.currentLevelNum = num;
    this.level = num === 1 ? buildLevel1(this.assets) : buildLevel2(this.assets);
    this.scene.add(this.level.root);

    // Adjust lighting palette & fog per level (keeping constant light count!)
    if (num === 1) {
      this.hemiLight.color.setHex(0xc2e6f5);
      this.hemiLight.groundColor.setHex(0x415e59);
      this.hemiLight.intensity = 1.65;
      this.sunLight.color.setHex(0xffda9e);
      this.sunLight.intensity = 2.65;
      this.rimLight.color.setHex(0x5ef2d2);
      this.rimLight.intensity = 0.95;
      this.fog.color.setHex(0x213b42);
      this.fog.density = 0.0125;
    } else {
      this.hemiLight.color.setHex(0xffe2be);
      this.hemiLight.groundColor.setHex(0x5a4654);
      this.hemiLight.intensity = 1.55;
      this.sunLight.color.setHex(0xffba75);
      this.sunLight.intensity = 2.75;
      this.rimLight.color.setHex(0x88b4ff);
      this.rimLight.intensity = 0.85;
      this.fog.color.setHex(0x5c3f48);
      this.fog.density = 0.008;
    }

    this.player.reset(this.level.spawn.x, this.level.spawn.y, this.level.spawn.z, keepBaguette);
    this.dog.reset(this.level.spawn.x + 1.4, this.level.spawn.y, this.level.spawn.z + 1.0);

    for (const def of this.level.pickups) {
      const inst = createPickupInstance(this.assets, def);
      this.pickups.push(inst);
      this.dynamicGroup.add(inst.root);
    }

    for (const edef of this.level.enemies) {
      const en = new EnemyEntity(this.assets, edef);
      this.enemies.push(en);
      this.dynamicGroup.add(en.root);
    }

    this.elapsedInLevel = 0;
    this.sirenTriggered = false;
    this.camPos.set(this.player.x, this.player.y + 5.8, this.player.z + 8.5);
    this.camLook.set(this.player.x, this.player.y + 1.4, this.player.z - 6.0);
    this.updateTouchControls();
  }

  private startGame(): void {
    this.audio.unlockAndStartBgm();
    this.score = 0;
    this.flourPacks = 2;
    this.supplies = 0;
    this.croissantsCollected = 0;
    this.player.hp = this.player.maxHp;
    this.loadLevel(1, false);
    this.screen = 'playing';
    this.updateTouchControls();
    this.showAlert('SIREN ALERT: Horde surging — race to the cafe pipes!', 4.2);
    this.audio.playSfx('siren', { volume: 0.65 });
    this.sirenTriggered = true;
    this.syncHud();
  }

  private restartGame(): void {
    this.startGame();
  }

  private enterLevel2(): void {
    this.audio.unlockAndStartBgm();
    this.player.hp = Math.min(this.player.maxHp, this.player.hp + 25);
    this.loadLevel(2, false);
    this.screen = 'playing';
    this.updateTouchControls();
    this.showAlert('Grab the Stale Baguette ahead & reach the Doctor!', 4.0);
    this.syncHud();
  }

  private pauseGame(): void {
    if (this.screen !== 'playing') return;
    this.screen = 'paused';
    this.updateTouchControls();
    this.syncHud();
  }

  private resumeGame(): void {
    if (this.screen !== 'paused') return;
    this.screen = 'playing';
    this.updateTouchControls();
    this.syncHud();
  }

  private togglePause(): void {
    if (this.screen === 'playing') this.pauseGame();
    else if (this.screen === 'paused') this.resumeGame();
  }

  private getMovementInput(): { mx: number; mz: number } {
    let mx = 0;
    let mz = 0;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) mz -= 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) mz += 1;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) mx -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) mx += 1;

    // Hardware gamepad support
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    const pad = pads?.[0];
    if (pad) {
      if (Math.abs(pad.axes[0]) > 0.2) mx += pad.axes[0];
      if (Math.abs(pad.axes[1]) > 0.2) mz += pad.axes[1];
      if (pad.buttons[0]?.pressed) this.jumpQueued = true;
      if (pad.buttons[1]?.pressed) this.dodgeQueued = true;
      if (pad.buttons[2]?.pressed) this.fetchQueued = true;
      if (pad.buttons[3]?.pressed) this.flourQueued = true;
      if (pad.buttons[5]?.pressed || pad.buttons[7]?.pressed) this.swingQueued = true;
    }
    return { mx, mz };
  }

  private findNearestFetchablePickup(): PickupInstance | null {
    if (this.dog.state !== 'follow') return null;
    let best: PickupInstance | null = null;
    let bestDist = 11.5;
    for (const p of this.pickups) {
      if (p.collected || p.beingFetched || !p.def.dogFetchOnly) continue;
      const d = Math.hypot(p.def.x - this.player.x, p.def.z - this.player.z);
      if (d < bestDist) {
        bestDist = d;
        best = p;
      }
    }
    return best;
  }

  private applyPickupReward(kind: PickupKind): void {
    if (kind === 'croissant') {
      this.player.hp = Math.min(this.player.maxHp, this.player.hp + 25);
      this.croissantsCollected++;
      this.score += 100;
      this.audio.playSfx('croissant', { volume: 0.8 });
      this.vfx.spawnHealSparkle(this.player.x, this.player.y, this.player.z);
      this.showAlert('+25 HP — Fresh Parisian Croissant!', 2.2);
    } else if (kind === 'flour') {
      this.flourPacks++;
      this.score += 75;
      this.audio.playSfx('craft', { volume: 0.7 });
      this.showAlert('+1 Flour Pack — Press Q/F to blind enemies!', 2.5);
    } else if (kind === 'supply') {
      this.supplies++;
      this.score += 50;
      this.audio.playSfx('craft', { volume: 0.65, rate: 1.15 });
      if (this.supplies >= 2) {
        this.showAlert('2/2 Scraps ready — Press C to craft a Flour Pack!', 2.8);
      }
    } else if (kind === 'baguette') {
      this.player.equipBaguette();
      this.score += 250;
      this.audio.playSfx('levelClear', { volume: 0.75 });
      this.vfx.spawnHealSparkle(this.player.x, this.player.y, this.player.z);
      this.showAlert('STALE BAGUETTE EQUIPPED! Left-Click or J to whack!', 3.8);
      this.updateTouchControls();
    }
  }

  private tryCraftFlour(): void {
    if (this.supplies < 2) return;
    this.supplies -= 2;
    this.flourPacks++;
    this.score += 80;
    this.audio.playSfx('craft', { volume: 0.8 });
    this.vfx.spawnHealSparkle(this.player.x, this.player.y + 0.3, this.player.z);
    this.showAlert('Crafted +1 Flour Pack!', 2.0);
  }

  private throwFlourPack(): void {
    if (this.flourPacks <= 0) {
      this.showAlert('Out of Flour Packs! Scavenge scraps & press C to craft.', 2.0);
      return;
    }
    this.flourPacks--;
    this.audio.playSfx('dodge', { volume: 0.6, rate: 1.3 });
    const fx = -Math.sin(this.player.yaw);
    const fz = -Math.cos(this.player.yaw);
    const mesh = cloneProp(this.assets, 'FlourPack');
    mesh.scale.setScalar(0.8);
    mesh.position.set(this.player.x + fx * 0.6, this.player.y + 1.25, this.player.z + fz * 0.6);
    this.dynamicGroup.add(mesh);
    this.projectiles.push({
      mesh,
      vx: fx * 11.5,
      vy: 4.5,
      vz: fz * 11.5,
      life: 0,
    });
  }

  private detonateFlour(x: number, y: number, z: number): void {
    this.audio.playSfx('flour', { volume: 0.9 });
    this.vfx.spawnFlourBurst(x, y, z);
    let blindedCount = 0;
    for (const en of this.enemies) {
      if (!en.alive) continue;
      const d = Math.hypot(en.x - x, en.z - z);
      if (d <= 5.4) {
        en.applyBlind(5.2);
        blindedCount++;
      }
    }
    if (blindedCount > 0) {
      this.score += blindedCount * 60;
      this.showAlert(`Blinded ${blindedCount} infected with Flour Smoke!`, 2.2);
    }
  }

  private resolveBaguetteHit(): void {
    const fx = -Math.sin(this.player.yaw);
    const fz = -Math.cos(this.player.yaw);
    let hits = 0;
    for (const en of this.enemies) {
      if (!en.alive) continue;
      const dx = en.x - this.player.x;
      const dz = en.z - this.player.z;
      const dist = Math.hypot(dx, dz);
      if (dist <= 2.9) {
        const dot = (dx * fx + dz * fz) / Math.max(dist, 0.001);
        if (dot > -0.15) {
          const kx = (dx / Math.max(dist, 0.1)) * 9.5;
          const kz = (dz / Math.max(dist, 0.1)) * 9.5;
          const defeated = en.takeDamage(28, kx, kz);
          this.vfx.spawnBaguetteImpact(en.x, en.y, en.z);
          hits++;
          if (defeated) {
            this.score += 150;
            this.audio.playSfx(en.kind === 'rat' ? 'rat' : 'groan', { volume: 0.75 });
          }
        }
      }
    }
    if (hits > 0) {
      // Crunchy wooden-snap impact + hit-stop + camera shake juice!
      this.audio.playSfx('hit', { volume: 0.95, jitter: 0.08 });
      this.hitStopTimer = 0.055;
      this.shakeTimer = 0.2;
      this.shakeMag = 0.28;
      navigator.vibrate?.(20);
    }
  }

  private damagePlayer(dmg: number): void {
    if (this.player.invulnTimer > 0 || this.screen !== 'playing') return;
    this.player.hp = Math.max(0, this.player.hp - dmg);
    this.player.invulnTimer = 0.95;
    this.shakeTimer = 0.22;
    this.shakeMag = 0.32;
    this.audio.playSfx('hurt', { volume: 0.85 });
    navigator.vibrate?.(25);
    if (this.player.hp <= 0) {
      this.screen = 'gameover';
      this.audio.playSfx('gameover', { volume: 0.8 });
      this.updateTouchControls();
      this.syncHud();
    }
  }

  private stepSimulation(dt: number): void {
    this.simTime += dt;
    for (const u of this.level.waterUniforms) {
      u.value = this.simTime;
    }
    if (this.level.exitBeacon) {
      this.level.exitBeacon.scale.setScalar(1.0 + Math.sin(this.simTime * 3.5) * 0.07);
    }
    if (this.level.doctorRoot) {
      const armR = this.level.doctorRoot.getObjectByName('ArmR');
      if (armR) armR.rotation.z = Math.sin(this.simTime * 6.0) * 0.35;
    }

    // Bob pickups gently even on title screen
    for (const p of this.pickups) {
      if (p.collected) continue;
      p.root.rotation.y += dt * 1.8;
      p.root.position.y = p.def.y + Math.sin(this.simTime * 3.2 + p.def.z) * 0.12;
    }

    if (this.screen !== 'playing') {
      this.vfx.update(dt);
      return;
    }

    if (this.hitStopTimer > 0) {
      this.hitStopTimer = Math.max(0, this.hitStopTimer - dt);
      return;
    }

    this.elapsedInLevel += dt;
    if (this.alertTimer > 0) {
      this.alertTimer = Math.max(0, this.alertTimer - dt);
      if (this.alertTimer === 0) this.alertText = '';
    }
    if (this.shakeTimer > 0) {
      this.shakeTimer = Math.max(0, this.shakeTimer - dt);
    }

    const { mx, mz } = this.getMovementInput();

    if (this.dodgeQueued) {
      this.dodgeQueued = false;
      if (this.player.triggerDodge(mx, mz)) {
        this.audio.playSfx('dodge', { volume: 0.75 });
      }
    }
    if (this.craftQueued) {
      this.craftQueued = false;
      this.tryCraftFlour();
    }
    if (this.flourQueued) {
      this.flourQueued = false;
      this.throwFlourPack();
    }
    if (this.swingQueued) {
      this.swingQueued = false;
      if (this.player.triggerSwing()) {
        this.audio.playSfx('swing', { volume: 0.75, jitter: 0.08 });
      }
    }
    if (this.fetchQueued) {
      this.fetchQueued = false;
      const target = this.findNearestFetchablePickup();
      if (target) {
        this.dog.sendToFetch(target);
        this.audio.playSfx('bark', { volume: 0.85 });
        this.showAlert('Biscuit is on it! Good boy!', 1.8);
      } else {
        // Happy companion bark even when no fetch item is nearby
        this.dog.barkHop = 0.22;
        this.audio.playSfx('bark', { volume: 0.7, rate: 1.08 });
      }
    }

    const jumpNow = this.jumpQueued;
    this.jumpQueued = false;

    this.player.updatePhysics(
      dt,
      mx,
      mz,
      jumpNow,
      this.level.colliders,
      () => this.audio.playSfx('step', { volume: 0.32, jitter: 0.12, minGapMs: 180 }),
      () => this.audio.playSfx('jump', { volume: 0.65 })
    );

    // Trigger melee hit detection mid-swing
    if (this.player.swingTimer > 0 && this.player.swingTimer < 0.18 && !this.player.swingHitApplied) {
      this.player.swingHitApplied = true;
      this.resolveBaguetteHit();
    }

    // Sewer water hazard rescue (nudge back to nearest walkway)
    for (const h of this.level.hazards) {
      if (
        this.player.x > h.minX &&
        this.player.x < h.maxX &&
        this.player.y < h.maxY &&
        this.player.z > h.minZ &&
        this.player.z < h.maxZ
      ) {
        this.player.x = this.player.x < 0 ? -3.4 : 3.4;
        this.player.y = 0.6;
        this.player.vy = 2.0;
        this.damagePlayer(10);
        this.showAlert('Watch the sewer canal! Send Biscuit across gaps!', 2.2);
      }
    }

    // Direct player pickup collection (non-dogFetchOnly items)
    for (const p of this.pickups) {
      if (p.collected || p.def.dogFetchOnly) continue;
      const d = Math.hypot(p.def.x - this.player.x, p.def.z - this.player.z);
      if (d < 1.35 && Math.abs(p.def.y - (this.player.y + 0.5)) < 1.5) {
        p.collected = true;
        p.root.visible = false;
        this.applyPickupReward(p.def.kind);
      }
    }

    // Update Biscuit (Dog sidekick)
    this.dog.update(dt, this.player.x, this.player.y, this.player.z, (kind) => {
      this.audio.playSfx('bark', { volume: 0.75, rate: 1.12 });
      this.applyPickupReward(kind);
    });

    // Update Flour Pack projectiles
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const pr = this.projectiles[i];
      pr.life += dt;
      pr.vy -= 18 * dt;
      pr.mesh.position.x += pr.vx * dt;
      pr.mesh.position.y += pr.vy * dt;
      pr.mesh.position.z += pr.vz * dt;
      pr.mesh.rotation.x += dt * 7;

      let hitEnemy = false;
      for (const en of this.enemies) {
        if (!en.alive) continue;
        if (Math.hypot(en.x - pr.mesh.position.x, en.z - pr.mesh.position.z) < 1.15) {
          hitEnemy = true;
          break;
        }
      }

      if (pr.mesh.position.y <= 0.2 || hitEnemy || pr.life > 1.4) {
        this.detonateFlour(pr.mesh.position.x, Math.max(0.2, pr.mesh.position.y), pr.mesh.position.z);
        this.dynamicGroup.remove(pr.mesh);
        this.projectiles.splice(i, 1);
      }
    }

    // Update Enemies
    for (const en of this.enemies) {
      en.update(dt, this.player.x, this.player.z, this.level.colliders, (dmg) => {
        this.damagePlayer(dmg);
      });
    }

    // Update VFX
    this.vfx.update(dt);

    // Check Level Goal!
    const distGoal = Math.hypot(
      this.player.x - this.level.goal.x,
      this.player.z - this.level.goal.z
    );
    if (distGoal <= this.level.goal.radius) {
      if (this.currentLevelNum === 1) {
        this.score += 500;
        this.screen = 'transition';
        this.audio.playSfx('levelClear', { volume: 0.85 });
        this.updateTouchControls();
        this.syncHud();
      } else {
        this.score += 1000;
        this.screen = 'victory';
        this.audio.playSfx('victory', { volume: 0.9 });
        this.updateTouchControls();
        this.syncHud();
      }
    }
  }

  private updateCamera(dt: number): void {
    const targetPos = new THREE.Vector3();
    const targetLook = new THREE.Vector3();

    if (this.screen === 'title') {
      // Heroic live-scene orbiting showcase of Courier + Biscuit looking down the Paris Sewer
      const a = Math.sin(this.simTime * 0.45) * 0.35;
      targetPos.set(this.player.x + Math.sin(a) * 4.5, this.player.y + 3.4, this.player.z + 6.4);
      targetLook.set(this.player.x, this.player.y + 1.2, this.player.z - 8.0);
    } else {
      targetPos.set(this.player.x * 0.65, this.player.y + 5.6, this.player.z + 8.6);
      targetLook.set(this.player.x * 0.8, this.player.y + 1.35, this.player.z - 4.5);
    }

    const smooth = Math.min(1, dt * 7.5);
    this.camPos.lerp(targetPos, smooth);
    this.camLook.lerp(targetLook, smooth);

    let sx = 0;
    let sy = 0;
    if (this.shakeTimer > 0) {
      sx = (Math.random() - 0.5) * this.shakeMag;
      sy = (Math.random() - 0.5) * this.shakeMag;
    }

    this.camera.position.set(this.camPos.x + sx, this.camPos.y + sy, this.camPos.z);
    this.camera.lookAt(this.camLook);

    // Keep shadow frustum centered around player for crisp shadows everywhere
    this.sunLight.position.set(this.player.x + 14, this.player.y + 24, this.player.z + 12);
    this.sunLight.target.position.set(this.player.x, this.player.y, this.player.z - 4);
    this.sunLight.target.updateMatrixWorld();
  }

  private syncHud(): void {
    let prompt = '';
    if (this.screen === 'playing') {
      const fetchable = this.findNearestFetchablePickup();
      if (fetchable) {
        prompt = fetchable.def.fetchHint ?? 'Press [E] — Send Biscuit to fetch!';
      } else if (this.supplies >= 2) {
        prompt = 'Press [C] — Craft a Flour Pack from Scraps!';
      } else if (this.currentLevelNum === 2 && !this.player.hasBaguette) {
        prompt = 'Walk up to the Bistro Table to grab the Stale Baguette!';
      }
    }

    this.hud.update({
      screen: this.screen,
      level: this.currentLevelNum,
      levelName: this.level?.name ?? 'LVL 1: PARIS SEWERS',
      objective:
        this.currentLevelNum === 2 && this.player?.hasBaguette
          ? 'Deliver the Cure Vial to the Doctor!'
          : this.level?.objectiveText ?? '',
      hp: this.player?.hp ?? 100,
      maxHp: this.player?.maxHp ?? 100,
      flourPacks: this.flourPacks,
      supplies: this.supplies,
      hasBaguette: this.player?.hasBaguette ?? false,
      score: this.score,
      croissants: this.croissantsCollected,
      contextPrompt: prompt,
      alertText: this.alertText,
      muted: this.audio.isMuted(),
      canCraft: this.supplies >= 2,
    });
  }

  private loop(now: number): void {
    if (this.disposed) return;
    requestAnimationFrame((t) => this.loop(t));

    const dt = Math.min(0.05, Math.max(0, (now - this.lastRafTime) / 1000));
    this.lastRafTime = now;

    this.accumulator += dt;
    const fixedDt = 1 / 60;
    while (this.accumulator >= fixedDt) {
      this.stepSimulation(fixedDt);
      this.accumulator -= fixedDt;
    }

    this.updateCamera(dt);
    this.syncHud();
    this.renderer.render(this.scene, this.camera);
  }

  private getStateSnapshot(): GameStateSnapshot {
    const alive = this.enemies.filter((e) => e.alive);
    return {
      screen: this.screen,
      level: this.currentLevelNum,
      score: this.score,
      lives: this.player && this.player.hp > 0 ? 1 : 0,
      hp: Math.round(this.player?.hp ?? 100),
      maxHp: this.player?.maxHp ?? 100,
      flourPacks: this.flourPacks,
      supplies: this.supplies,
      hasBaguette: this.player?.hasBaguette ?? false,
      croissants: this.croissantsCollected,
      enemiesRemaining: alive.length,
      blindedEnemies: alive.filter((e) => e.blindTimer > 0).length,
      dogState: this.dog?.state ?? 'follow',
      player: {
        x: Number((this.player?.x ?? 0).toFixed(2)),
        y: Number((this.player?.y ?? 0).toFixed(2)),
        z: Number((this.player?.z ?? 0).toFixed(2)),
      },
    };
  }

  private exposeWindowHandle(): void {
    window.game = {
      get state() {
        return game.getStateSnapshot();
      },
      sim: (seconds: number) => {
        const steps = Math.max(1, Math.round(seconds * 60));
        const dt = 1 / 60;
        for (let i = 0; i < steps; i++) {
          this.stepSimulation(dt);
        }
        this.updateCamera(0.1);
        this.syncHud();
        this.renderer.render(this.scene, this.camera);
      },
      pause: () => this.pauseGame(),
      resume: () => this.resumeGame(),
      startLevel: (lvl: 1 | 2) => {
        this.screen = 'playing';
        this.loadLevel(lvl, lvl === 2);
        this.syncHud();
      },
      teleportToObjective: () => {
        if (!this.level || !this.player) return;
        this.player.x = this.level.goal.x;
        this.player.y = this.level.goal.y + 0.1;
        this.player.z = this.level.goal.z;
        this.stepSimulation(1 / 60);
        this.syncHud();
      },
      teleportToBaguette: () => {
        if (!this.player) return;
        this.player.x = 0;
        this.player.y = 0.1;
        this.player.z = -10;
        this.stepSimulation(1 / 60);
        this.syncHud();
      },
    };
  }
}

const game = new BaguetteAndBarkGame();
