import type * as THREE from 'three';

export type GameScreen = 'title' | 'playing' | 'paused' | 'transition' | 'gameover' | 'victory';
export type EnemyKind = 'rat' | 'chef' | 'mailman';
export type PickupKind = 'croissant' | 'flour' | 'supply' | 'baguette';

export interface AABB {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  isWalkable?: boolean;
  isHazard?: boolean;
}

export interface PickupDef {
  id: string;
  kind: PickupKind;
  x: number;
  y: number;
  z: number;
  /** True if across a gap/grate and meant to be fetched by Biscuit */
  dogFetchOnly?: boolean;
  fetchHint?: string;
}

export interface EnemySpawnDef {
  kind: EnemyKind;
  x: number;
  y: number;
  z: number;
  patrolRadius: number;
}

export interface LevelConfig {
  levelNumber: 1 | 2;
  name: string;
  objectiveText: string;
  spawn: { x: number; y: number; z: number };
  goal: { x: number; y: number; z: number; radius: number };
  colliders: AABB[];
  hazards: AABB[];
  pickups: PickupDef[];
  enemies: EnemySpawnDef[];
  waterUniforms: Array<{ value: number }>;
  doctorRoot?: THREE.Object3D;
  exitBeacon?: THREE.Object3D;
  root: THREE.Group;
}

export interface HudSnapshot {
  screen: GameScreen;
  level: 1 | 2;
  levelName: string;
  objective: string;
  hp: number;
  maxHp: number;
  flourPacks: number;
  supplies: number;
  hasBaguette: boolean;
  score: number;
  croissants: number;
  contextPrompt: string;
  alertText: string;
  muted: boolean;
  canCraft: boolean;
}

export interface GameStateSnapshot {
  screen: GameScreen;
  level: 1 | 2;
  score: number;
  lives: number;
  hp: number;
  maxHp: number;
  flourPacks: number;
  supplies: number;
  hasBaguette: boolean;
  croissants: number;
  enemiesRemaining: number;
  blindedEnemies: number;
  dogState: string;
  player: { x: number; y: number; z: number };
}

export interface GameHandle {
  state: GameStateSnapshot;
  sim(seconds: number): void;
  pause(): void;
  resume(): void;
  startLevel(level: 1 | 2): void;
  teleportToObjective(): void;
  teleportToBaguette(): void;
}

declare global {
  interface Window {
    game?: GameHandle;
  }
}
