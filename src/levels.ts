import * as THREE from 'three';
import type { AABB, EnemySpawnDef, LevelConfig, PickupDef } from './types';
import { cloneCharacter, cloneProp, type LoadedAssets } from './models';

function createSkyDome(zenithHex: string, horizonHex: string, groundHex: string): THREE.Mesh {
  const geo = new THREE.SphereGeometry(180, 24, 16);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uZenith: { value: new THREE.Color(zenithHex) },
      uHorizon: { value: new THREE.Color(horizonHex) },
      uGround: { value: new THREE.Color(groundHex) },
    },
    vertexShader: `
      varying vec3 vWorldDir;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldDir = normalize(mat3(modelMatrix) * position);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform vec3 uZenith;
      uniform vec3 uHorizon;
      uniform vec3 uGround;
      varying vec3 vWorldDir;
      void main() {
        float h = clamp(vWorldDir.y, -1.0, 1.0);
        vec3 col = h >= 0.0
          ? mix(uHorizon, uZenith, pow(max(h, 1e-4), 0.55))
          : mix(uHorizon, uGround, pow(max(-h, 1e-4), 0.45));
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  return new THREE.Mesh(geo, mat);
}

function createWaterMaterial(): { mat: THREE.ShaderMaterial; uTime: { value: number } } {
  const uTime = { value: 0 };
  const mat = new THREE.ShaderMaterial({
    transparent: false,
    uniforms: {
      uTime,
      uDeep: { value: new THREE.Color('#133a3d') },
      uShallow: { value: new THREE.Color('#27726a') },
      uFoam: { value: new THREE.Color('#7de8cf') },
    },
    vertexShader: `
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec3 p = position;
        p.z += sin(p.x * 1.4 + uTime * 2.2) * 0.04 + cos(p.y * 0.6 - uTime * 1.8) * 0.04;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform vec3 uDeep;
      uniform vec3 uShallow;
      uniform vec3 uFoam;
      varying vec2 vUv;
      void main() {
        float w1 = sin(vUv.x * 18.0 + uTime * 2.0 + sin(vUv.y * 28.0 - uTime * 1.5));
        float w2 = cos(vUv.y * 42.0 - uTime * 3.1 + vUv.x * 8.0);
        float blend = clamp(0.5 + 0.35 * w1 + 0.2 * w2, 0.0, 1.0);
        vec3 col = mix(uDeep, uShallow, blend);
        float foam = smoothstep(0.84, 0.96, blend);
        col = mix(col, uFoam, foam * 0.45);
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
  return { mat, uTime };
}

function addBox(
  parent: THREE.Group,
  colliders: AABB[],
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  mat: THREE.Material,
  opts?: { collide?: boolean; walkable?: boolean; shadow?: boolean }
): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  mesh.position.set(x, y, z);
  mesh.receiveShadow = true;
  mesh.castShadow = opts?.shadow ?? true;
  parent.add(mesh);
  if (opts?.collide !== false) {
    colliders.push({
      minX: x - w / 2,
      maxX: x + w / 2,
      minY: y - h / 2,
      maxY: y + h / 2,
      minZ: z - d / 2,
      maxZ: z + d / 2,
      isWalkable: opts?.walkable ?? true,
    });
  }
  return mesh;
}

function buildParisTowerSilhouette(): THREE.Group {
  const g = new THREE.Group();
  const ironMat = new THREE.MeshStandardMaterial({
    color: 0x3b2c3b,
    roughness: 0.7,
    metalness: 0.4,
    emissive: 0x261420,
    emissiveIntensity: 0.35,
  });
  // Four tapered legs meeting at deck 1 & 2, rising to spire
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(2.2, 24, 2.2), ironMat);
      leg.position.set(sx * 7.5, 11, sz * 7.5);
      leg.rotation.z = sx * 0.24;
      leg.rotation.x = -sz * 0.24;
      g.add(leg);
    }
  }
  const deck1 = new THREE.Mesh(new THREE.BoxGeometry(13, 1.8, 13), ironMat);
  deck1.position.set(0, 21, 0);
  g.add(deck1);

  const mid = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 5.2, 22, 4), ironMat);
  mid.rotation.y = Math.PI / 4;
  mid.position.set(0, 32, 0);
  g.add(mid);

  const deck2 = new THREE.Mesh(new THREE.BoxGeometry(6.8, 1.4, 6.8), ironMat);
  deck2.position.set(0, 42, 0);
  g.add(deck2);

  const spire = new THREE.Mesh(new THREE.ConeGeometry(2.4, 28, 4), ironMat);
  spire.rotation.y = Math.PI / 4;
  spire.position.set(0, 56, 0);
  g.add(spire);

  const beacon = new THREE.Mesh(
    new THREE.SphereGeometry(0.9, 10, 10),
    new THREE.MeshStandardMaterial({
      color: 0xffd27d,
      emissive: 0xffb84a,
      emissiveIntensity: 2.0,
    })
  );
  beacon.position.set(0, 70.5, 0);
  g.add(beacon);
  return g;
}

// ============================================================================
// LEVEL 1: PARIS SEWERS
// ============================================================================
export function buildLevel1(assets: LoadedAssets): LevelConfig {
  const root = new THREE.Group();
  root.name = 'Level1_ParisSewers';
  const colliders: AABB[] = [];
  const hazards: AABB[] = [];
  const waterUniforms: Array<{ value: number }> = [];

  const stoneTex = assets.textures.sewerStone.clone();
  stoneTex.needsUpdate = true;
  stoneTex.repeat.set(3, 28);

  const wallTex = assets.textures.sewerStone.clone();
  wallTex.needsUpdate = true;
  wallTex.repeat.set(22, 3);

  const walkwayMat = new THREE.MeshStandardMaterial({
    map: stoneTex,
    color: 0x9aa49a,
    roughness: 0.78,
    metalness: 0.05,
  });
  const wallMat = new THREE.MeshStandardMaterial({
    map: wallTex,
    color: 0x6f7c78,
    roughness: 0.85,
  });
  const archMat = new THREE.MeshStandardMaterial({
    color: 0x4c585a,
    roughness: 0.82,
  });
  const bridgeMat = new THREE.MeshStandardMaterial({
    color: 0x7b5638,
    roughness: 0.72,
  });
  const ironMat = new THREE.MeshStandardMaterial({
    color: 0x2a3138,
    roughness: 0.45,
    metalness: 0.7,
  });

  // Underground moody vault sky dome
  root.add(createSkyDome('#162632', '#263f44', '#10181f'));

  // Main walkable left & right sewer stone ledges (z: +8 to -118)
  // Left walkway: x from -7.5 to -2.2
  addBox(root, colliders, 5.3, 1.4, 126, -4.85, -0.7, -55, walkwayMat, { walkable: true, shadow: false });
  // Right walkway: x from +2.2 to +7.5
  addBox(root, colliders, 5.3, 1.4, 126, 4.85, -0.7, -55, walkwayMat, { walkable: true, shadow: false });

  // Central sewer water channel (x from -2.2 to +2.2, below walkways)
  const { mat: waterMat, uTime } = createWaterMaterial();
  waterUniforms.push(uTime);
  const waterPlane = new THREE.Mesh(new THREE.PlaneGeometry(4.6, 128, 12, 64), waterMat);
  waterPlane.rotation.x = -Math.PI / 2;
  waterPlane.position.set(0, -0.75, -55);
  root.add(waterPlane);

  // Starting stone platform bridging both sides (z: +8 to -8)
  addBox(root, colliders, 15.0, 1.4, 16, 0, -0.7, 0, walkwayMat, { walkable: true, shadow: false });

  // Intact stone crossings across the sewer canal
  addBox(root, colliders, 5.2, 0.5, 4.4, 0, -0.25, -24, bridgeMat, { walkable: true });
  addBox(root, colliders, 5.2, 0.5, 4.4, 0, -0.25, -58, bridgeMat, { walkable: true });
  addBox(root, colliders, 5.2, 0.5, 4.4, 0, -0.25, -88, bridgeMat, { walkable: true });

  // Broken bridge gap at z = -42 (left stub & right stub with an isolated treasure pedestal across water for Biscuit!)
  addBox(root, colliders, 1.6, 0.4, 3.0, -1.6, -0.2, -42, bridgeMat, { walkable: true });
  addBox(root, colliders, 1.6, 0.4, 3.0, 1.6, -0.2, -42, bridgeMat, { walkable: true });
  // Isolated island pedestal in the water at z = -42 (Biscuit leaps here to fetch!)
  addBox(root, colliders, 2.2, 1.4, 2.2, 0, -0.5, -36, archMat, { collide: false });

  // Goal platform at far end (z: -102 to -118)
  addBox(root, colliders, 15.0, 1.4, 16, 0, -0.7, -110, walkwayMat, { walkable: true, shadow: false });

  // Side walls (left x=-8.2, right x=+8.2) & back/front walls (back wall far behind camera at z=+18)
  addBox(root, colliders, 1.4, 9.0, 140, -8.2, 3.8, -50, wallMat, { walkable: false });
  addBox(root, colliders, 1.4, 9.0, 140, 8.2, 3.8, -50, wallMat, { walkable: false });
  addBox(root, colliders, 18.0, 9.0, 1.6, 0, 3.8, 18.5, wallMat, { walkable: false });
  addBox(root, colliders, 18.0, 9.0, 1.6, 0, 3.8, -118.5, wallMat, { walkable: false });
  // Invisible player rear boundary so player stays in front of spawn while camera has clear sightline
  colliders.push({ minX: -9, maxX: 9, minY: -2, maxY: 6, minZ: 7.0, maxZ: 8.5, isWalkable: false });

  // Tight Iron Grate Alcove on the right wall at z = -74 (Biscuit squeezes under the grate to fetch!)
  const grateGroup = new THREE.Group();
  grateGroup.position.set(7.35, 0, -74);
  for (let i = -3; i <= 3; i++) {
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 2.4, 8), ironMat);
    bar.position.set(0, 1.45, i * 0.32);
    grateGroup.add(bar);
  }
  const grateTop = new THREE.Mesh(new THREE.BoxGeometry(0.25, 0.22, 2.4), ironMat);
  grateTop.position.set(0, 2.6, 0);
  grateGroup.add(grateTop);
  root.add(grateGroup);

  // Vaulted stone arches + warm wall lanterns every 14 units
  const archGeo = new THREE.TorusGeometry(8.1, 0.65, 8, 22, Math.PI);
  for (let z = -4; z >= -112; z -= 14) {
    const arch = new THREE.Mesh(archGeo, archMat);
    arch.position.set(0, 2.8, z);
    arch.receiveShadow = true;
    root.add(arch);

    // Wall lanterns alternating sides
    const lampL = cloneProp(assets, 'SewerLamp');
    lampL.position.set(-7.4, 2.6, z);
    lampL.rotation.y = Math.PI / 2;
    root.add(lampL);

    const lampR = cloneProp(assets, 'SewerLamp');
    lampR.position.set(7.4, 2.6, z);
    lampR.rotation.y = -Math.PI / 2;
    root.add(lampR);
  }

  // Crates & sewer cover obstacles along walkways
  const cratePositions: Array<[number, number]> = [
    [-5.8, -15],
    [5.6, -29],
    [-5.5, -51],
    [5.4, -67],
    [-5.6, -82],
    [5.2, -96],
  ];
  for (const [cx, cz] of cratePositions) {
    const crate = cloneProp(assets, 'Crate');
    crate.position.set(cx, 0, cz);
    root.add(crate);
    colliders.push({
      minX: cx - 0.5,
      maxX: cx + 0.5,
      minY: 0,
      maxY: 0.9,
      minZ: cz - 0.5,
      maxZ: cz + 0.5,
      isWalkable: true,
    });
  }

  // Exit Cafe Pipe + Iron Ladder at z = -111
  const exitGroup = new THREE.Group();
  exitGroup.position.set(0, 0, -111);
  const pipe = new THREE.Mesh(
    new THREE.CylinderGeometry(2.1, 2.1, 4.6, 18, 1, true),
    new THREE.MeshStandardMaterial({ color: 0x3b494f, roughness: 0.5, metalness: 0.6, side: THREE.DoubleSide })
  );
  pipe.position.set(0, 4.8, 0);
  exitGroup.add(pipe);

  const glowRing = new THREE.Mesh(
    new THREE.TorusGeometry(2.0, 0.14, 10, 28),
    new THREE.MeshStandardMaterial({
      color: 0x5cf2c8,
      emissive: 0x2ee6c5,
      emissiveIntensity: 2.0,
    })
  );
  glowRing.rotation.x = Math.PI / 2;
  glowRing.position.set(0, 0.12, 0);
  exitGroup.add(glowRing);

  // Iron ladder leading up into the cafe pipe
  for (const sx of [-0.45, 0.45]) {
    const rail = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 5.4, 8), ironMat);
    rail.position.set(sx, 2.7, -0.8);
    exitGroup.add(rail);
  }
  for (let ry = 0.5; ry <= 5.0; ry += 0.55) {
    const rung = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.9, 8), ironMat);
    rung.rotation.z = Math.PI / 2;
    rung.position.set(0, ry, -0.8);
    exitGroup.add(rung);
  }
  root.add(exitGroup);

  // Water hazard AABB (falling into sewer water pushes you back to nearest ledge with minor damage)
  hazards.push({
    minX: -2.15,
    maxX: 2.15,
    minY: -2.0,
    maxY: -0.35,
    minZ: -102,
    maxZ: -8,
    isHazard: true,
  });

  const pickups: PickupDef[] = [
    { id: 'l1_flour_1', kind: 'flour', x: -4.2, y: 0.35, z: -12 },
    { id: 'l1_supply_1', kind: 'supply', x: 4.5, y: 0.35, z: -18 },
    { id: 'l1_croissant_1', kind: 'croissant', x: -4.8, y: 0.35, z: -30 },
    // Across the water on the isolated stone island — Biscuit leaps across to fetch!
    {
      id: 'l1_dog_croissant',
      kind: 'croissant',
      x: 0,
      y: 0.55,
      z: -36,
      dogFetchOnly: true,
      fetchHint: 'Press [E] — Send Biscuit across the water gap!',
    },
    { id: 'l1_supply_2', kind: 'supply', x: 4.6, y: 0.35, z: -48 },
    { id: 'l1_flour_2', kind: 'flour', x: -4.6, y: 0.35, z: -64 },
    // Behind the tight iron grate — Biscuit squeezes through to fetch!
    {
      id: 'l1_dog_flour',
      kind: 'flour',
      x: 7.05,
      y: 0.35,
      z: -74,
      dogFetchOnly: true,
      fetchHint: 'Press [E] — Send Biscuit into the sewer grate!',
    },
    { id: 'l1_croissant_2', kind: 'croissant', x: 4.4, y: 0.35, z: -84 },
    { id: 'l1_supply_3', kind: 'supply', x: -4.5, y: 0.35, z: -95 },
  ];

  const enemies: EnemySpawnDef[] = [
    { kind: 'rat', x: -4.4, y: 0, z: -20, patrolRadius: 3.5 },
    { kind: 'rat', x: 4.4, y: 0, z: -28, patrolRadius: 3.5 },
    { kind: 'chef', x: -4.6, y: 0, z: -46, patrolRadius: 3.0 },
    { kind: 'mailman', x: 4.6, y: 0, z: -56, patrolRadius: 3.5 },
    { kind: 'rat', x: -4.2, y: 0, z: -70, patrolRadius: 4.0 },
    { kind: 'chef', x: 4.6, y: 0, z: -78, patrolRadius: 3.2 },
    { kind: 'mailman', x: -4.5, y: 0, z: -92, patrolRadius: 3.5 },
    { kind: 'rat', x: 3.5, y: 0, z: -103, patrolRadius: 3.5 },
  ];

  return {
    levelNumber: 1,
    name: 'LVL 1: PARIS SEWERS',
    objectiveText: 'Reach the cafe pipe ladder',
    spawn: { x: 0, y: 0.1, z: 2.5 },
    goal: { x: 0, y: 0, z: -111, radius: 3.0 },
    colliders,
    hazards,
    pickups,
    enemies,
    waterUniforms,
    exitBeacon: glowRing,
    root,
  };
}

// ============================================================================
// LEVEL 2: CAFE PIPES & ALLEY
// ============================================================================
export function buildLevel2(assets: LoadedAssets): LevelConfig {
  const root = new THREE.Group();
  root.name = 'Level2_CafeAlley';
  const colliders: AABB[] = [];
  const hazards: AABB[] = [];
  const waterUniforms: Array<{ value: number }> = [];

  const cobbleTex = assets.textures.parisCobble.clone();
  cobbleTex.needsUpdate = true;
  cobbleTex.repeat.set(6, 28);

  const plasterTex = assets.textures.cafePlaster.clone();
  plasterTex.needsUpdate = true;
  plasterTex.repeat.set(14, 2);

  const groundMat = new THREE.MeshStandardMaterial({
    map: cobbleTex,
    color: 0xd8c8b6,
    roughness: 0.82,
  });
  const facadeMat = new THREE.MeshStandardMaterial({
    map: plasterTex,
    color: 0xe6cdb0,
    roughness: 0.78,
  });
  const awningRed = new THREE.MeshStandardMaterial({ color: 0xb92b27, roughness: 0.65 });
  const ironMat = new THREE.MeshStandardMaterial({ color: 0x282d38, roughness: 0.45, metalness: 0.72 });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x384359, roughness: 0.7 });

  // Warm Parisian sunset / golden-hour dusk sky dome!
  root.add(createSkyDome('#23325c', '#e68c57', '#2b2434'));

  // Distant Eiffel-inspired Parisian iron tower silhouette rising above the skyline!
  const tower = buildParisTowerSilhouette();
  tower.position.set(16, -2, -162);
  root.add(tower);

  // Main cobblestone cafe courtyard & Parisian alley (x: -10 to +10, z: +18 to -118)
  addBox(root, colliders, 20, 1.4, 136, 0, -0.7, -50, groundMat, { walkable: true, shadow: false });

  // Giant sewer emergence pipe on left side of spawn courtyard (z = +2.5, x = -6.5) so camera view is 100% clear
  const entryPipe = new THREE.Mesh(
    new THREE.CylinderGeometry(2.0, 2.0, 4.0, 18, 1, true),
    ironMat
  );
  entryPipe.rotation.z = Math.PI / 2;
  entryPipe.position.set(-8.2, 1.9, 1.8);
  root.add(entryPipe);

  // Parisian Bistro Facades lining left (x = -10.8) and right (x = +10.8), back wall far behind camera at z=+20
  addBox(root, colliders, 1.8, 10.5, 140, -10.8, 4.8, -50, facadeMat, { walkable: false });
  addBox(root, colliders, 1.8, 10.5, 140, 10.8, 4.8, -50, facadeMat, { walkable: false });
  addBox(root, colliders, 23, 8.0, 1.6, 0, 3.6, 20.0, facadeMat, { walkable: false });
  addBox(root, colliders, 23, 8.0, 1.6, 0, 3.6, -118.5, facadeMat, { walkable: false });
  // Invisible rear boundary at z=+6.5
  colliders.push({ minX: -11, maxX: 11, minY: -2, maxY: 6, minZ: 6.5, maxZ: 8.0, isWalkable: false });

  // Mansard roofs & red cafe awnings along the street
  for (let z = -6; z >= -98; z -= 18) {
    const awningL = new THREE.Mesh(new THREE.BoxGeometry(2.8, 0.24, 6.8), awningRed);
    awningL.position.set(-8.6, 3.5, z);
    awningL.rotation.z = -0.26;
    awningL.castShadow = true;
    root.add(awningL);

    const awningR = new THREE.Mesh(new THREE.BoxGeometry(2.8, 0.24, 6.8), awningRed);
    awningR.position.set(8.6, 3.5, z - 6);
    awningR.rotation.z = 0.26;
    awningR.castShadow = true;
    root.add(awningR);

    // Warm streetlamp
    const lamp = cloneProp(assets, 'SewerLamp');
    lamp.position.set(-9.7, 4.2, z + 5);
    lamp.rotation.y = Math.PI / 2;
    root.add(lamp);

    const mansardL = new THREE.Mesh(new THREE.BoxGeometry(2.4, 2.4, 16), roofMat);
    mansardL.position.set(-10.8, 10.8, z);
    root.add(mansardL);
    const mansardR = new THREE.Mesh(new THREE.BoxGeometry(2.4, 2.4, 16), roofMat);
    mansardR.position.set(10.8, 10.8, z);
    root.add(mansardR);
  }

  // Bistro counter near spawn (z = -10) holding the gleaming Stale Baguette!
  const counterTable = cloneProp(assets, 'CafeTable');
  counterTable.position.set(0, 0, -10);
  root.add(counterTable);

  // Scattered cafe tables & crates for cover/combat weaving
  const tableCoords: Array<[number, number]> = [
    [-5.6, -18],
    [5.8, -24],
    [-4.8, -38],
    [5.2, -52],
    [-5.8, -68],
    [5.6, -80],
    [-4.6, -92],
  ];
  for (const [tx, tz] of tableCoords) {
    const tbl = cloneProp(assets, 'CafeTable');
    tbl.position.set(tx, 0, tz);
    root.add(tbl);
    colliders.push({
      minX: tx - 0.65,
      maxX: tx + 0.65,
      minY: 0,
      maxY: 0.85,
      minZ: tz - 0.65,
      maxZ: tz + 0.65,
      isWalkable: true,
    });
  }

  // Collapsed street fissure / flooded cafe drain at z = -48 (x: +2.8 to +9.5) with isolated croissant for Biscuit!
  const { mat: puddleMat, uTime } = createWaterMaterial();
  waterUniforms.push(uTime);
  const puddle = new THREE.Mesh(new THREE.PlaneGeometry(5.5, 6.0, 8, 8), puddleMat);
  puddle.rotation.x = -Math.PI / 2;
  puddle.position.set(6.5, 0.03, -46);
  root.add(puddle);

  // Fence barricade blocking player from directly walking into the cafe alley nook at x=+8.2, z=-46
  const nookBarricade = cloneProp(assets, 'Barricade');
  nookBarricade.position.set(5.4, 0, -46);
  nookBarricade.rotation.y = Math.PI / 2;
  root.add(nookBarricade);
  colliders.push({
    minX: 4.9,
    maxX: 5.9,
    minY: 0,
    maxY: 1.4,
    minZ: -47.2,
    maxZ: -44.8,
    isWalkable: false,
  });

  // Survivor Camp Barricades & Medical Tent at the end of Level 2 (z = -108)
  const campGroup = new THREE.Group();
  campGroup.position.set(0, 0, -108);

  for (const bx of [-6.5, -4.0, 4.0, 6.5]) {
    const bar = cloneProp(assets, 'Barricade');
    bar.position.set(bx, 0, 4.0);
    campGroup.add(bar);
    colliders.push({
      minX: bx - 1.1,
      maxX: bx + 1.1,
      minY: 0,
      maxY: 1.4,
      minZ: -104.5,
      maxZ: -103.4,
      isWalkable: false,
    });
  }

  // Medical Camp Beacon Ring & Banner
  const campRing = new THREE.Mesh(
    new THREE.TorusGeometry(2.6, 0.14, 10, 32),
    new THREE.MeshStandardMaterial({
      color: 0x5cf2c8,
      emissive: 0x2ee6c5,
      emissiveIntensity: 2.0,
    })
  );
  campRing.rotation.x = Math.PI / 2;
  campRing.position.set(0, 0.1, 0);
  campGroup.add(campRing);

  // Medical Cross Sign above the camp
  const signBack = new THREE.Mesh(
    new THREE.BoxGeometry(3.2, 2.2, 0.22),
    new THREE.MeshStandardMaterial({ color: 0xf6f3eb, roughness: 0.45 })
  );
  signBack.position.set(0, 4.4, -3.5);
  campGroup.add(signBack);

  const crossMat = new THREE.MeshStandardMaterial({
    color: 0xe63946,
    emissive: 0xd62828,
    emissiveIntensity: 0.7,
  });
  const crossV = new THREE.Mesh(new THREE.BoxGeometry(0.46, 1.4, 0.28), crossMat);
  crossV.position.set(0, 4.4, -3.45);
  const crossH = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.46, 0.28), crossMat);
  crossH.position.set(0, 4.4, -3.45);
  campGroup.add(crossV, crossH);

  // Doctor NPC waving at the survivor camp!
  const doctor = cloneCharacter(assets.doctor, false);
  doctor.position.set(0, 0, -1.2);
  doctor.rotation.y = Math.PI; // face toward incoming player (+Z)
  campGroup.add(doctor);

  root.add(campGroup);

  const pickups: PickupDef[] = [
    // Iconic Stale Baguette right near the start on the cafe bistro table!
    { id: 'l2_baguette', kind: 'baguette', x: 0, y: 1.0, z: -10 },
    { id: 'l2_flour_1', kind: 'flour', x: -5.5, y: 0.35, z: -22 },
    { id: 'l2_croissant_1', kind: 'croissant', x: 5.5, y: 0.35, z: -32 },
    { id: 'l2_supply_1', kind: 'supply', x: -4.0, y: 0.35, z: -42 },
    // Behind the flooded cafe barricade — Biscuit leaps over to fetch!
    {
      id: 'l2_dog_croissant',
      kind: 'croissant',
      x: 8.2,
      y: 0.35,
      z: -46,
      dogFetchOnly: true,
      fetchHint: 'Press [E] — Send Biscuit over the barricade!',
    },
    { id: 'l2_supply_2', kind: 'supply', x: -6.2, y: 0.35, z: -60 },
    { id: 'l2_flour_2', kind: 'flour', x: 5.0, y: 0.35, z: -72 },
    { id: 'l2_croissant_2', kind: 'croissant', x: -5.2, y: 0.35, z: -86 },
  ];

  const enemies: EnemySpawnDef[] = [
    { kind: 'chef', x: -3.2, y: 0, z: -24, patrolRadius: 4.0 },
    { kind: 'rat', x: 3.8, y: 0, z: -30, patrolRadius: 4.5 },
    { kind: 'mailman', x: -2.0, y: 0, z: -44, patrolRadius: 4.2 },
    { kind: 'chef', x: 3.4, y: 0, z: -56, patrolRadius: 4.0 },
    { kind: 'rat', x: -4.2, y: 0, z: -64, patrolRadius: 4.5 },
    { kind: 'mailman', x: 2.5, y: 0, z: -76, patrolRadius: 4.2 },
    { kind: 'chef', x: -3.0, y: 0, z: -88, patrolRadius: 4.0 },
    { kind: 'mailman', x: 3.2, y: 0, z: -94, patrolRadius: 4.0 },
  ];

  return {
    levelNumber: 2,
    name: 'LVL 2: CAFE PIPES & ALLEY',
    objectiveText: 'Grab the Stale Baguette & reach the Doctor!',
    spawn: { x: 0, y: 0.1, z: 1.5 },
    goal: { x: 0, y: 0, z: -108, radius: 3.8 },
    colliders,
    hazards,
    pickups,
    enemies,
    waterUniforms,
    doctorRoot: doctor,
    exitBeacon: campRing,
    root,
  };
}
