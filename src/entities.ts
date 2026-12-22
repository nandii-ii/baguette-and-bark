import * as THREE from 'three';
import type { AABB, EnemyKind, EnemySpawnDef, PickupDef, PickupKind } from './types';
import { cloneCharacter, cloneProp, type LoadedAssets } from './models';

// Shared contact-shadow material (grounded blob AO under every moving character)
const contactShadowGeo = new THREE.PlaneGeometry(1.3, 1.3);
contactShadowGeo.rotateX(-Math.PI / 2);
const contactShadowMat = new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: false,
  polygonOffset: true,
  polygonOffsetFactor: -1,
  uniforms: { uOpacity: { value: 0.45 } },
  vertexShader: `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: `
    uniform float uOpacity;
    varying vec2 vUv;
    void main() {
      float d = length(vUv - 0.5) * 2.0;
      float alpha = (1.0 - smoothstep(0.15, 1.0, d)) * uOpacity;
      gl_FragColor = vec4(0.03, 0.04, 0.08, alpha);
    }
  `,
});

export function makeContactShadow(scale = 1.0): THREE.Mesh {
  const m = new THREE.Mesh(contactShadowGeo, contactShadowMat);
  m.scale.setScalar(scale);
  m.position.y = 0.025;
  return m;
}

// ============================================================================
// VFX SYSTEM (Flour smoke clouds, baguette wooden-snap crumbs, sparkles)
// ============================================================================
interface Particle {
  mesh: THREE.Mesh;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
  grow: number;
  gravity: number;
}

export class VfxSystem {
  readonly group = new THREE.Group();
  private particles: Particle[] = [];
  private flourGeo = new THREE.SphereGeometry(0.45, 8, 8);
  private crumbGeo = new THREE.BoxGeometry(0.12, 0.08, 0.12);
  private flourMat = new THREE.MeshStandardMaterial({
    color: 0xfbf8f0,
    roughness: 0.95,
    transparent: true,
    opacity: 0.88,
  });
  private crumbMat = new THREE.MeshStandardMaterial({
    color: 0xe3a84a,
    roughness: 0.65,
  });
  private healMat = new THREE.MeshStandardMaterial({
    color: 0x5cf2c8,
    emissive: 0x2ee6c5,
    emissiveIntensity: 1.8,
  });

  spawnFlourBurst(x: number, y: number, z: number): void {
    for (let i = 0; i < 16; i++) {
      const ang = (i / 16) * Math.PI * 2 + Math.random() * 0.4;
      const spd = 2.0 + Math.random() * 3.8;
      const mesh = new THREE.Mesh(this.flourGeo, this.flourMat);
      mesh.position.set(x, y + 0.5, z);
      mesh.scale.setScalar(0.6 + Math.random() * 0.7);
      this.group.add(mesh);
      this.particles.push({
        mesh,
        vx: Math.cos(ang) * spd,
        vy: 1.2 + Math.random() * 2.4,
        vz: Math.sin(ang) * spd,
        life: 0,
        maxLife: 1.1 + Math.random() * 0.7,
        grow: 2.2,
        gravity: -1.2,
      });
    }
  }

  spawnBaguetteImpact(x: number, y: number, z: number): void {
    for (let i = 0; i < 12; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 3.0 + Math.random() * 4.5;
      const mesh = new THREE.Mesh(this.crumbGeo, this.crumbMat);
      mesh.position.set(x, y + 0.9, z);
      this.group.add(mesh);
      this.particles.push({
        mesh,
        vx: Math.cos(ang) * spd,
        vy: 2.5 + Math.random() * 3.0,
        vz: Math.sin(ang) * spd,
        life: 0,
        maxLife: 0.48 + Math.random() * 0.25,
        grow: -0.6,
        gravity: -14.0,
      });
    }
  }

  spawnHealSparkle(x: number, y: number, z: number): void {
    for (let i = 0; i < 10; i++) {
      const ang = (i / 10) * Math.PI * 2;
      const mesh = new THREE.Mesh(this.crumbGeo, this.healMat);
      mesh.position.set(x + Math.cos(ang) * 0.4, y + 0.6, z + Math.sin(ang) * 0.4);
      this.group.add(mesh);
      this.particles.push({
        mesh,
        vx: Math.cos(ang) * 1.1,
        vy: 2.6 + Math.random() * 1.5,
        vz: Math.sin(ang) * 1.1,
        life: 0,
        maxLife: 0.6,
        grow: -0.5,
        gravity: -1.0,
      });
    }
  }

  update(dt: number): void {
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life += dt;
      if (p.life >= p.maxLife) {
        this.group.remove(p.mesh);
        this.particles.splice(i, 1);
        continue;
      }
      p.vy += p.gravity * dt;
      p.mesh.position.x += p.vx * dt;
      p.mesh.position.y += p.vy * dt;
      p.mesh.position.z += p.vz * dt;
      p.vx *= 1 - Math.min(0.9, dt * 2.5);
      p.vz *= 1 - Math.min(0.9, dt * 2.5);
      p.mesh.rotation.x += dt * 4;
      p.mesh.rotation.y += dt * 5;
      const t = p.life / p.maxLife;
      const s = Math.max(0.05, 1.0 + p.grow * t * (1.0 - t * 0.4));
      p.mesh.scale.setScalar(s * (1.0 - t * 0.65));
    }
  }

  clear(): void {
    for (const p of this.particles) {
      this.group.remove(p.mesh);
    }
    this.particles.length = 0;
  }
}

// ============================================================================
// FLOUR PROJECTILE
// ============================================================================
export interface FlourProjectile {
  mesh: THREE.Object3D;
  vx: number;
  vy: number;
  vz: number;
  life: number;
}

// ============================================================================
// PICKUP ENTITY
// ============================================================================
export interface PickupInstance {
  def: PickupDef;
  root: THREE.Group;
  collected: boolean;
  beingFetched: boolean;
  ring: THREE.Mesh;
}

export function createPickupInstance(assets: LoadedAssets, def: PickupDef): PickupInstance {
  const root = new THREE.Group();
  root.position.set(def.x, def.y, def.z);

  let propName = 'Croissant';
  let ringColor = 0xffbd4a;
  if (def.kind === 'flour') {
    propName = 'FlourPack';
    ringColor = 0xf5ebd6;
  } else if (def.kind === 'supply') {
    propName = 'FlourPack';
    ringColor = 0x7dd3fc;
  } else if (def.kind === 'baguette') {
    propName = 'StaleBaguette';
    ringColor = 0xff9f38;
  }

  const mesh = cloneProp(assets, propName);
  if (def.kind === 'supply') {
    mesh.scale.setScalar(0.75);
  } else if (def.kind === 'croissant') {
    mesh.scale.setScalar(1.35);
  } else if (def.kind === 'baguette') {
    mesh.scale.setScalar(1.25);
    mesh.rotation.z = 0.65;
  }
  root.add(mesh);

  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(def.kind === 'baguette' ? 0.72 : 0.48, 0.05, 8, 22),
    new THREE.MeshStandardMaterial({
      color: ringColor,
      emissive: ringColor,
      emissiveIntensity: 1.5,
    })
  );
  ring.rotation.x = Math.PI / 2;
  ring.position.y = -0.15;
  root.add(ring);

  return { def, root, collected: false, beingFetched: false, ring };
}

// ============================================================================
// PLAYER ENTITY (Stylized Courier)
// ============================================================================
export class PlayerEntity {
  readonly root = new THREE.Group();
  readonly model: THREE.Group;
  readonly shadow: THREE.Mesh;
  private torso: THREE.Object3D | null;
  private head: THREE.Object3D | null;
  private armL: THREE.Object3D | null;
  private armR: THREE.Object3D | null;
  private legL: THREE.Object3D | null;
  private legR: THREE.Object3D | null;
  private baguetteMesh: THREE.Object3D;

  x = 0;
  y = 0;
  z = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  yaw = 0; // 0 = facing -Z
  grounded = true;
  coyoteTimer = 0;

  hp = 100;
  maxHp = 100;
  invulnTimer = 0;
  dodgeTimer = 0;
  dodgeCooldown = 0;
  swingTimer = 0;
  swingCooldown = 0;
  swingHitApplied = false;
  hasBaguette = false;
  walkPhase = 0;
  stepTimer = 0;

  constructor(assets: LoadedAssets) {
    this.model = cloneCharacter(assets.courier, true);
    this.root.add(this.model);
    this.shadow = makeContactShadow(1.1);
    this.root.add(this.shadow);

    this.torso = this.model.getObjectByName('Torso') ?? null;
    this.head = this.model.getObjectByName('Head') ?? null;
    this.armL = this.model.getObjectByName('ArmL') ?? null;
    this.armR = this.model.getObjectByName('ArmR') ?? null;
    this.legL = this.model.getObjectByName('LegL') ?? null;
    this.legR = this.model.getObjectByName('LegR') ?? null;

    this.baguetteMesh = cloneProp(assets, 'StaleBaguette');
    this.baguetteMesh.scale.setScalar(1.05);
    this.baguetteMesh.rotation.set(-Math.PI / 2, 0, 0);
    this.baguetteMesh.visible = false;

    const socket = this.model.getObjectByName('BaguetteSocket') ?? this.armR;
    if (socket) {
      socket.add(this.baguetteMesh);
    }
  }

  reset(x: number, y: number, z: number, keepBaguette: boolean): void {
    this.x = x;
    this.y = y;
    this.z = z;
    this.vx = 0;
    this.vy = 0;
    this.vz = 0;
    this.yaw = 0;
    this.grounded = true;
    this.dodgeTimer = 0;
    this.dodgeCooldown = 0;
    this.swingTimer = 0;
    this.swingCooldown = 0;
    this.invulnTimer = 0;
    this.hasBaguette = keepBaguette;
    this.baguetteMesh.visible = keepBaguette;
    this.root.position.set(x, y, z);
    this.model.rotation.set(0, 0, 0);
  }

  equipBaguette(): void {
    this.hasBaguette = true;
    this.baguetteMesh.visible = true;
  }

  triggerSwing(): boolean {
    if (!this.hasBaguette || this.swingCooldown > 0) return false;
    this.swingTimer = 0.28;
    this.swingCooldown = 0.42;
    this.swingHitApplied = false;
    return true;
  }

  triggerDodge(dirX: number, dirZ: number): boolean {
    if (this.dodgeCooldown > 0) return false;
    this.dodgeTimer = 0.30;
    this.dodgeCooldown = 0.85;
    this.invulnTimer = Math.max(this.invulnTimer, 0.36);
    const len = Math.hypot(dirX, dirZ);
    const fx = len > 0.1 ? dirX / len : -Math.sin(this.yaw);
    const fz = len > 0.1 ? dirZ / len : -Math.cos(this.yaw);
    this.vx = fx * 13.5;
    this.vz = fz * 13.5;
    this.yaw = Math.atan2(-fx, -fz);
    return true;
  }

  updatePhysics(
    dt: number,
    moveX: number,
    moveZ: number,
    jumpPressed: boolean,
    colliders: AABB[],
    onStep: () => void,
    onJump: () => void
  ): void {
    this.invulnTimer = Math.max(0, this.invulnTimer - dt);
    this.dodgeCooldown = Math.max(0, this.dodgeCooldown - dt);
    this.swingCooldown = Math.max(0, this.swingCooldown - dt);
    if (this.swingTimer > 0) this.swingTimer = Math.max(0, this.swingTimer - dt);

    const speed = 7.4;
    if (this.dodgeTimer > 0) {
      this.dodgeTimer = Math.max(0, this.dodgeTimer - dt);
    } else {
      const len = Math.hypot(moveX, moveZ);
      const tx = len > 0.05 ? (moveX / len) * speed : 0;
      const tz = len > 0.05 ? (moveZ / len) * speed : 0;
      const accel = this.grounded ? 16 : 9;
      this.vx += (tx - this.vx) * Math.min(1, dt * accel);
      this.vz += (tz - this.vz) * Math.min(1, dt * accel);
      if (len > 0.1) {
        const targetYaw = Math.atan2(-tx, -tz);
        let diff = targetYaw - this.yaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        this.yaw += diff * Math.min(1, dt * 14);
      }
    }

    if (this.grounded) {
      this.coyoteTimer = 0.12;
    } else {
      this.coyoteTimer = Math.max(0, this.coyoteTimer - dt);
    }

    if (jumpPressed && this.coyoteTimer > 0) {
      this.vy = 9.2;
      this.grounded = false;
      this.coyoteTimer = 0;
      onJump();
    }

    this.vy -= 24.0 * dt;

    // Move & resolve AABB collisions
    const r = 0.42;
    const h = 1.75;

    this.x += this.vx * dt;
    for (const c of colliders) {
      if (this.y + 0.15 < c.maxY && this.y + h > c.minY && this.z + r > c.minZ && this.z - r < c.maxZ) {
        if (this.x + r > c.minX && this.x - r < c.maxX) {
          if (this.vx > 0) this.x = c.minX - r;
          else if (this.vx < 0) this.x = c.maxX + r;
          this.vx = 0;
        }
      }
    }

    this.z += this.vz * dt;
    for (const c of colliders) {
      if (this.y + 0.15 < c.maxY && this.y + h > c.minY && this.x + r > c.minX && this.x - r < c.maxX) {
        if (this.z + r > c.minZ && this.z - r < c.maxZ) {
          if (this.vz > 0) this.z = c.minZ - r;
          else if (this.vz < 0) this.z = c.maxZ + r;
          this.vz = 0;
        }
      }
    }

    this.y += this.vy * dt;
    this.grounded = false;
    for (const c of colliders) {
      if (this.x + r > c.minX && this.x - r < c.maxX && this.z + r > c.minZ && this.z - r < c.maxZ) {
        if (this.vy <= 0 && this.y <= c.maxY && this.y >= c.maxY - 0.85) {
          this.y = c.maxY;
          this.vy = 0;
          this.grounded = true;
        }
      }
    }

    // Procedural Pixar-inspired snappy squash-and-stretch animation
    const hSpeed = Math.hypot(this.vx, this.vz);
    if (this.grounded && hSpeed > 0.6 && this.dodgeTimer <= 0) {
      this.walkPhase += dt * hSpeed * 1.65;
      this.stepTimer -= dt;
      if (this.stepTimer <= 0) {
        this.stepTimer = 0.28;
        onStep();
      }
    } else if (this.grounded) {
      this.walkPhase += dt * 2.2;
    }

    const stride = this.grounded ? Math.min(1, hSpeed / 6.5) : 0.25;
    const swing = Math.sin(this.walkPhase) * 0.78 * stride;
    if (this.legL) this.legL.rotation.x = swing;
    if (this.legR) this.legR.rotation.x = -swing;
    if (this.armL) this.armL.rotation.x = -swing * 0.85;

    if (this.armR) {
      if (this.swingTimer > 0) {
        const p = 1.0 - this.swingTimer / 0.28;
        // Energetic horizontal/overhead baguette whack!
        this.armR.rotation.x = -1.6 + Math.sin(p * Math.PI) * 2.2;
        this.armR.rotation.z = -0.35 + Math.cos(p * Math.PI) * 0.9;
      } else {
        this.armR.rotation.x = this.hasBaguette ? -0.45 + swing * 0.45 : swing * 0.85;
        this.armR.rotation.z = 0;
      }
    }

    if (this.torso) {
      this.torso.position.y = 0.85 + Math.abs(Math.sin(this.walkPhase)) * 0.07 * stride;
      this.torso.rotation.x = stride * 0.14;
      this.torso.rotation.y = this.swingTimer > 0 ? Math.sin((1 - this.swingTimer / 0.28) * Math.PI) * 0.55 : 0;
    }
    if (this.head) {
      this.head.rotation.y = Math.sin(this.walkPhase * 0.5) * 0.08;
    }

    // Dodge-roll somersault tilt + squash-stretch
    if (this.dodgeTimer > 0) {
      const dp = 1.0 - this.dodgeTimer / 0.30;
      this.model.rotation.set(-dp * Math.PI * 2, this.yaw, 0);
      this.model.scale.set(1.12, 0.86, 1.12);
    } else {
      this.model.rotation.set(0, this.yaw, 0);
      const jumpStretch = this.grounded ? 1.0 : 1.0 + Math.min(0.14, Math.abs(this.vy) * 0.015);
      this.model.scale.set(1 / Math.sqrt(jumpStretch), jumpStretch, 1 / Math.sqrt(jumpStretch));
    }

    // Brief flash during invulnerability
    const blink = this.invulnTimer > 0 && this.dodgeTimer <= 0 && Math.floor(this.invulnTimer * 18) % 2 === 0;
    this.model.visible = !blink;

    this.root.position.set(this.x, this.y, this.z);
    this.shadow.position.y = Math.max(0.025, -this.y + 0.025);
  }
}

// ============================================================================
// DOG SIDEKICK ("Biscuit")
// ============================================================================
export class DogEntity {
  readonly root = new THREE.Group();
  readonly model: THREE.Group;
  private tail: THREE.Object3D | null;
  private head: THREE.Object3D | null;
  private mouthSocket: THREE.Object3D | null;
  private legs: Array<THREE.Object3D | null>;

  x = 1.4;
  y = 0;
  z = 1.0;
  yaw = 0;
  state: 'follow' | 'fetching' | 'returning' = 'follow';
  targetPickup: PickupInstance | null = null;
  carriedMesh: THREE.Object3D | null = null;
  phase = 0;
  barkHop = 0;

  constructor(private assets: LoadedAssets) {
    this.model = cloneCharacter(assets.dog, false);
    this.root.add(this.model);
    this.root.add(makeContactShadow(0.85));

    this.tail = this.model.getObjectByName('Tail') ?? null;
    this.head = this.model.getObjectByName('Head') ?? null;
    this.mouthSocket = this.model.getObjectByName('MouthSocket') ?? this.head;
    this.legs = [
      this.model.getObjectByName('LegFL') ?? null,
      this.model.getObjectByName('LegFR') ?? null,
      this.model.getObjectByName('LegBL') ?? null,
      this.model.getObjectByName('LegBR') ?? null,
    ];
  }

  reset(x: number, y: number, z: number): void {
    this.x = x;
    this.y = y;
    this.z = z;
    this.yaw = 0;
    this.state = 'follow';
    this.targetPickup = null;
    this.clearCarried();
    this.root.position.set(x, y, z);
  }

  private clearCarried(): void {
    if (this.carriedMesh && this.carriedMesh.parent) {
      this.carriedMesh.parent.remove(this.carriedMesh);
    }
    this.carriedMesh = null;
  }

  sendToFetch(pickup: PickupInstance): void {
    this.state = 'fetching';
    this.targetPickup = pickup;
    pickup.beingFetched = true;
    this.barkHop = 0.25;
  }

  update(
    dt: number,
    playerX: number,
    playerY: number,
    playerZ: number,
    onDeliver: (kind: PickupKind) => void
  ): void {
    this.phase += dt * 11;
    if (this.barkHop > 0) this.barkHop = Math.max(0, this.barkHop - dt);

    let tx = playerX + 1.5;
    let ty = playerY;
    let tz = playerZ + 1.2;
    let moveSpeed = 7.6;

    if (this.state === 'fetching' && this.targetPickup) {
      tx = this.targetPickup.def.x;
      ty = Math.max(0, this.targetPickup.def.y - 0.25);
      tz = this.targetPickup.def.z;
      moveSpeed = 10.5;
    } else if (this.state === 'returning') {
      tx = playerX;
      ty = playerY;
      tz = playerZ;
      moveSpeed = 10.5;
    }

    const dx = tx - this.x;
    const dz = tz - this.z;
    const dist = Math.hypot(dx, dz);

    let moving = false;
    const stopDist = this.state === 'follow' ? 1.3 : 0.75;
    if (dist > stopDist) {
      moving = true;
      const step = Math.min(dist, moveSpeed * dt);
      this.x += (dx / dist) * step;
      this.z += (dz / dist) * step;
      this.yaw = Math.atan2(-dx, -dz);
    }

    // Arc jump when crossing water or barricades during fetch/return!
    const jumpArc = this.state !== 'follow' ? Math.sin(Math.min(1, dist / 6) * Math.PI) * 1.15 : 0;
    const hop = this.barkHop > 0 ? Math.sin((this.barkHop / 0.25) * Math.PI) * 0.45 : 0;
    this.y += (ty + jumpArc + hop - this.y) * Math.min(1, dt * 12);

    if (this.state === 'fetching' && this.targetPickup && dist <= 0.85) {
      // Grab the pickup in Biscuit's mouth!
      this.targetPickup.collected = true;
      this.targetPickup.root.visible = false;
      this.clearCarried();
      const propName = this.targetPickup.def.kind === 'croissant' ? 'Croissant' : 'FlourPack';
      this.carriedMesh = cloneProp(this.assets, propName);
      this.carriedMesh.scale.setScalar(0.65);
      if (this.mouthSocket) {
        this.mouthSocket.add(this.carriedMesh);
      }
      this.state = 'returning';
    } else if (this.state === 'returning' && dist <= 1.35) {
      const kind = this.targetPickup?.def.kind ?? 'croissant';
      this.clearCarried();
      this.targetPickup = null;
      this.state = 'follow';
      this.barkHop = 0.25;
      onDeliver(kind);
    }

    // Animate wagging tail & bouncy legs
    if (this.tail) {
      this.tail.rotation.z = Math.sin(this.phase * 1.8) * 0.55;
    }
    const legAmp = moving ? 0.65 : 0.05;
    if (this.legs[0]) this.legs[0].rotation.x = Math.sin(this.phase) * legAmp;
    if (this.legs[1]) this.legs[1].rotation.x = -Math.sin(this.phase) * legAmp;
    if (this.legs[2]) this.legs[2].rotation.x = -Math.sin(this.phase) * legAmp;
    if (this.legs[3]) this.legs[3].rotation.x = Math.sin(this.phase) * legAmp;

    this.model.rotation.y = this.yaw;
    this.root.position.set(this.x, this.y, this.z);
  }
}

// ============================================================================
// ENEMY ENTITY (Mutant Rat, Zombie Chef, Zombie Mailman)
// ============================================================================
export class EnemyEntity {
  readonly root = new THREE.Group();
  readonly model: THREE.Group;
  readonly kind: EnemyKind;
  private spawnX: number;
  private spawnZ: number;
  private patrolRadius: number;
  private mats: THREE.MeshStandardMaterial[] = [];
  private origEmissive: THREE.Color[] = [];
  private origEmissiveInt: number[] = [];

  private legL: THREE.Object3D | null;
  private legR: THREE.Object3D | null;
  private armL: THREE.Object3D | null;
  private armR: THREE.Object3D | null;
  private tail: THREE.Object3D | null;

  x: number;
  y: number;
  z: number;
  vx = 0;
  vz = 0;
  yaw = 0;
  hp: number;
  maxHp: number;
  alive = true;
  blindTimer = 0;
  hitFlash = 0;
  attackCooldown = 0;
  phase = Math.random() * Math.PI * 2;
  patrolAngle = Math.random() * Math.PI * 2;
  defeatTimer = 0;

  constructor(assets: LoadedAssets, def: EnemySpawnDef) {
    this.kind = def.kind;
    this.x = def.x;
    this.y = def.y;
    this.z = def.z;
    this.spawnX = def.x;
    this.spawnZ = def.z;
    this.patrolRadius = def.patrolRadius;

    const proto =
      def.kind === 'rat' ? assets.rat : def.kind === 'chef' ? assets.chef : assets.mailman;
    this.model = cloneCharacter(proto, true);
    this.root.add(this.model);
    this.root.add(makeContactShadow(def.kind === 'rat' ? 0.75 : 1.05));

    this.model.traverse((obj) => {
      if (obj instanceof THREE.Mesh && obj.material instanceof THREE.MeshStandardMaterial) {
        this.mats.push(obj.material);
        this.origEmissive.push(obj.material.emissive.clone());
        this.origEmissiveInt.push(obj.material.emissiveIntensity);
      }
    });

    this.legL = this.model.getObjectByName('LegL') ?? null;
    this.legR = this.model.getObjectByName('LegR') ?? null;
    this.armL = this.model.getObjectByName('ArmL') ?? null;
    this.armR = this.model.getObjectByName('ArmR') ?? null;
    this.tail = this.model.getObjectByName('Tail') ?? null;

    this.maxHp = def.kind === 'rat' ? 25 : def.kind === 'chef' ? 50 : 40;
    this.hp = this.maxHp;
    this.root.position.set(this.x, this.y, this.z);
  }

  applyBlind(duration = 5.0): void {
    if (!this.alive) return;
    this.blindTimer = Math.max(this.blindTimer, duration);
  }

  takeDamage(amount: number, knockX: number, knockZ: number): boolean {
    if (!this.alive) return false;
    this.hp -= amount;
    this.hitFlash = 0.22;
    this.vx = knockX;
    this.vz = knockZ;
    if (this.hp <= 0) {
      this.alive = false;
      this.defeatTimer = 0.55;
      return true;
    }
    return false;
  }

  update(
    dt: number,
    playerX: number,
    playerZ: number,
    colliders: AABB[],
    onHitPlayer: (dmg: number) => void
  ): void {
    if (!this.alive) {
      if (this.defeatTimer > 0) {
        this.defeatTimer = Math.max(0, this.defeatTimer - dt);
        this.x += this.vx * dt;
        this.z += this.vz * dt;
        this.model.rotation.x = Math.min(Math.PI / 2, (1 - this.defeatTimer / 0.55) * (Math.PI / 2));
        this.model.scale.setScalar(Math.max(0.01, this.defeatTimer / 0.55));
        this.root.position.set(this.x, this.y, this.z);
      } else {
        this.root.visible = false;
      }
      return;
    }

    this.attackCooldown = Math.max(0, this.attackCooldown - dt);
    this.hitFlash = Math.max(0, this.hitFlash - dt);
    if (this.blindTimer > 0) this.blindTimer = Math.max(0, this.blindTimer - dt);

    // Update flour-covered white emissive tint or hit flash (uniform/property only, no shader recompile!)
    for (let i = 0; i < this.mats.length; i++) {
      const m = this.mats[i];
      if (this.hitFlash > 0) {
        m.emissive.setHex(0xff5232);
        m.emissiveIntensity = 0.9;
      } else if (this.blindTimer > 0) {
        m.emissive.setHex(0xf6f3ea);
        m.emissiveIntensity = 0.65;
      } else {
        m.emissive.copy(this.origEmissive[i]);
        m.emissiveIntensity = this.origEmissiveInt[i];
      }
    }

    const dx = playerX - this.x;
    const dz = playerZ - this.z;
    const distToPlayer = Math.hypot(dx, dz);

    const chaseSpeed = this.kind === 'rat' ? 5.2 : this.kind === 'chef' ? 3.5 : 4.0;
    const detectRange = this.kind === 'rat' ? 14.5 : 13.0;
    const attackRange = this.kind === 'rat' ? 1.15 : 1.45;
    const damage = this.kind === 'rat' ? 10 : this.kind === 'chef' ? 18 : 14;

    if (this.blindTimer > 0) {
      // Blinded by flour! Wobble in place coughing
      this.phase += dt * 10;
      this.vx *= 1 - Math.min(1, dt * 6);
      this.vz *= 1 - Math.min(1, dt * 6);
      this.model.rotation.z = Math.sin(this.phase) * 0.24;
      this.yaw += dt * 2.2;
    } else {
      this.model.rotation.z = 0;
      let tx = 0;
      let tz = 0;
      if (distToPlayer < detectRange) {
        if (distToPlayer > attackRange * 0.8) {
          tx = (dx / distToPlayer) * chaseSpeed;
          tz = (dz / distToPlayer) * chaseSpeed;
        }
        this.yaw = Math.atan2(-dx, -dz);
        if (distToPlayer <= attackRange && this.attackCooldown <= 0) {
          this.attackCooldown = 1.15;
          onHitPlayer(damage);
        }
      } else {
        // Gentle patrol around spawn
        this.patrolAngle += dt * 0.7;
        const px = this.spawnX + Math.cos(this.patrolAngle) * this.patrolRadius * 0.5;
        const pz = this.spawnZ + Math.sin(this.patrolAngle) * this.patrolRadius * 0.5;
        const pdx = px - this.x;
        const pdz = pz - this.z;
        const pdist = Math.hypot(pdx, pdz);
        if (pdist > 0.3) {
          tx = (pdx / pdist) * (chaseSpeed * 0.45);
          tz = (pdz / pdist) * (chaseSpeed * 0.45);
          this.yaw = Math.atan2(-pdx, -pdz);
        }
      }
      this.vx += (tx - this.vx) * Math.min(1, dt * 7);
      this.vz += (tz - this.vz) * Math.min(1, dt * 7);
    }

    // Move with simple wall clamping
    const r = this.kind === 'rat' ? 0.36 : 0.48;
    const nextX = this.x + this.vx * dt;
    const nextZ = this.z + this.vz * dt;
    let blockedX = false;
    let blockedZ = false;
    for (const c of colliders) {
      if (c.isWalkable && c.maxY <= 0.1) continue;
      if (this.y + 0.15 < c.maxY && this.y + 1.5 > c.minY) {
        if (nextX + r > c.minX && nextX - r < c.maxX && this.z + r > c.minZ && this.z - r < c.maxZ) {
          blockedX = true;
        }
        if (this.x + r > c.minX && this.x - r < c.maxX && nextZ + r > c.minZ && nextZ - r < c.maxZ) {
          blockedZ = true;
        }
      }
    }
    if (!blockedX) this.x = nextX;
    if (!blockedZ) this.z = nextZ;

    // Animate shambling / scurrying
    const spd = Math.hypot(this.vx, this.vz);
    this.phase += dt * (3.5 + spd * 1.6);
    const sw = Math.sin(this.phase) * Math.min(0.85, spd * 0.22);
    if (this.legL) this.legL.rotation.x = sw;
    if (this.legR) this.legR.rotation.x = -sw;
    if (this.armL) this.armL.rotation.x = Math.sin(this.phase) * 0.28;
    if (this.armR) this.armR.rotation.x = -Math.sin(this.phase) * 0.28;
    if (this.tail) this.tail.rotation.z = Math.sin(this.phase * 1.4) * 0.45;

    this.model.rotation.y = this.yaw;
    this.root.position.set(this.x, this.y, this.z);
  }
}
