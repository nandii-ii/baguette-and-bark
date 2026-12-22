// src/main.ts
import * as THREE5 from "three";

// ../opt/pillowfort/web-kit/platform.ts
var HOST_STORAGE_TIMEOUT_MS = 2e3;
var timedOutStorages = /* @__PURE__ */ new WeakSet();
function getPillowfort() {
  return globalThis.pillowfort;
}
function callHostStorage(storage, fn) {
  if (timedOutStorages.has(storage)) {
    return Promise.reject(new Error("Host storage timed out"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timedOutStorages.add(storage);
      console.warn(
        "[web-kit] host storage timed out; falling back to localStorage for this session."
      );
      reject(new Error("Host storage timed out"));
    }, HOST_STORAGE_TIMEOUT_MS);
    Promise.resolve().then(fn).then(
      (value) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve(value);
        }
      },
      (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    );
  });
}
function readLocalStorage(key, defaultValue) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === null || raw === void 0) return defaultValue;
    return JSON.parse(raw);
  } catch {
    return defaultValue;
  }
}
function writeLocalStorage(key, value) {
  try {
    if (value === void 0) {
      globalThis.localStorage?.removeItem(key);
      return;
    }
    const serialized = JSON.stringify(value);
    if (serialized !== void 0) {
      globalThis.localStorage?.setItem(key, serialized);
    }
  } catch {
  }
}
async function loadState(key, defaultValue) {
  const storage = getPillowfort()?.storage;
  if (storage?.get) {
    try {
      const value = await callHostStorage(
        storage,
        () => storage.get(key, defaultValue)
      );
      return value === null || value === void 0 ? defaultValue : value;
    } catch {
    }
  }
  return readLocalStorage(key, defaultValue);
}
async function saveState(key, value) {
  const storage = getPillowfort()?.storage;
  if (storage?.set) {
    try {
      return await callHostStorage(storage, () => storage.set(key, value));
    } catch {
    }
  }
  writeLocalStorage(key, value);
  return value;
}
function setTouchControls(controls) {
  try {
    globalThis.pillowfort?.gamepad?.setControls(controls);
  } catch {
  }
}

// ../opt/pillowfort/web-kit/audio.ts
function clamp01(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}
async function readSavedMute(key) {
  const val = await loadState(key, null);
  return typeof val === "boolean" ? val : null;
}
function writeSavedMute(key, muted) {
  void saveState(key, muted);
}
function createAudio(options = {}) {
  let bgmVolume = clamp01(options.bgmVolume ?? 0.5);
  let sfxVolume = clamp01(options.sfxVolume ?? 0.8);
  let muted = Boolean(options.muted ?? false);
  const muteStorageKey = options.muteStorageKey;
  const defaultSfxMinGapMs = Math.max(0, options.defaultSfxMinGapMs ?? 40);
  const now = options.now ?? (() => performance.now());
  let ctx = null;
  let masterGain = null;
  let bgmGain = null;
  let sfxGain = null;
  let disposed = false;
  let muteExplicitlySet = false;
  const rawBytes = /* @__PURE__ */ new Map();
  const decoded = /* @__PURE__ */ new Map();
  const pendingLoads = /* @__PURE__ */ new Map();
  const registeredKeys = /* @__PURE__ */ new Set();
  const pendingDecodes = /* @__PURE__ */ new Map();
  const lastSfxAt = /* @__PURE__ */ new Map();
  let currentBgm = null;
  let pendingBgm = null;
  let loadingBgmKey = null;
  let bgmGeneration = 0;
  if (muteStorageKey) {
    void readSavedMute(muteStorageKey).then((saved) => {
      if (!disposed && !muteExplicitlySet && saved !== null) {
        muted = saved;
        syncGains();
      }
    });
  }
  function syncGains() {
    if (masterGain) masterGain.gain.value = muted ? 0 : 1;
    if (bgmGain) bgmGain.gain.value = bgmVolume;
    if (sfxGain) sfxGain.gain.value = sfxVolume;
  }
  function ensureContext() {
    if (disposed) return null;
    if (ctx) return ctx;
    const ctor = options.createContext ?? (() => {
      const AudioCtx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!AudioCtx) throw new Error("AudioContext unavailable");
      return new AudioCtx();
    });
    try {
      ctx = ctor();
      masterGain = ctx.createGain();
      bgmGain = ctx.createGain();
      sfxGain = ctx.createGain();
      bgmGain.connect(masterGain);
      sfxGain.connect(masterGain);
      masterGain.connect(ctx.destination);
      syncGains();
      return ctx;
    } catch {
      ctx = null;
      return null;
    }
  }
  async function fetchBytes(url) {
    try {
      const res = await fetch(String(url));
      if (!res.ok) return null;
      return await res.arrayBuffer();
    } catch {
      return null;
    }
  }
  async function resolveBuffer(keyOrUrl) {
    if (disposed) return null;
    const cached = decoded.get(keyOrUrl);
    if (cached) return cached;
    const inflight = pendingDecodes.get(keyOrUrl);
    if (inflight) return inflight;
    const task = (async () => {
      try {
        const pendingLoad = pendingLoads.get(keyOrUrl);
        if (pendingLoad) {
          await pendingLoad;
          if (disposed) return null;
          const afterLoad = decoded.get(keyOrUrl);
          if (afterLoad) return afterLoad;
        }
        const audioCtx = ensureContext();
        if (!audioCtx) return null;
        let bytes = rawBytes.get(keyOrUrl);
        if (!bytes) {
          if (registeredKeys.has(keyOrUrl)) return null;
          const fetched = await fetchBytes(keyOrUrl);
          if (!fetched || disposed) return null;
          bytes = fetched;
        }
        const buf = await audioCtx.decodeAudioData(bytes.slice(0));
        if (disposed) return null;
        rawBytes.delete(keyOrUrl);
        decoded.set(keyOrUrl, buf);
        return buf;
      } catch {
        rawBytes.delete(keyOrUrl);
        return null;
      } finally {
        pendingDecodes.delete(keyOrUrl);
      }
    })();
    pendingDecodes.set(keyOrUrl, task);
    return task;
  }
  function stopBgm(fadeMs = 0) {
    bgmGeneration++;
    pendingBgm = null;
    loadingBgmKey = null;
    if (!currentBgm) return;
    const active = currentBgm;
    currentBgm = null;
    try {
      if (fadeMs > 0 && ctx && active.gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        active.gain.gain.cancelScheduledValues?.(t);
        active.gain.gain.setValueAtTime?.(active.gain.gain.value, t);
        active.gain.gain.linearRampToValueAtTime(0, t + fadeMs / 1e3);
        active.source.stop(t + fadeMs / 1e3);
      } else {
        active.source.stop();
      }
    } catch {
    }
  }
  function startBgmNow(key, opts, gen) {
    loadingBgmKey = key;
    void resolveBuffer(key).then((buffer) => {
      if (gen === bgmGeneration && loadingBgmKey === key) {
        loadingBgmKey = null;
      }
      if (disposed || gen !== bgmGeneration || !buffer || !ctx || !bgmGain) {
        return;
      }
      if (ctx.state === "suspended") {
        pendingBgm = { key, opts };
        return;
      }
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      const targetVol = clamp01(opts.volume ?? 1);
      source.buffer = buffer;
      source.loop = opts.loop ?? true;
      source.connect(gain);
      gain.connect(bgmGain);
      const fadeMs = Math.max(0, opts.fadeMs ?? 0);
      if (fadeMs > 0 && gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        gain.gain.setValueAtTime?.(0, t);
        gain.gain.linearRampToValueAtTime(targetVol, t + fadeMs / 1e3);
      } else {
        gain.gain.value = targetVol;
      }
      source.onended = () => {
        if (currentBgm?.source === source) {
          currentBgm = null;
        }
      };
      source.start();
      currentBgm = { key, source, gain };
    });
  }
  function playBgm(keyOrUrl, opts = {}) {
    if (disposed) return;
    if (currentBgm?.key === keyOrUrl || loadingBgmKey === keyOrUrl) return;
    stopBgm(opts.fadeMs ?? 0);
    const gen = ++bgmGeneration;
    const audioCtx = ensureContext();
    if (!audioCtx || audioCtx.state === "suspended") {
      pendingBgm = { key: keyOrUrl, opts };
      return;
    }
    startBgmNow(keyOrUrl, opts, gen);
  }
  async function unlock() {
    if (disposed) return;
    const audioCtx = ensureContext();
    if (!audioCtx) return;
    if (audioCtx.state === "suspended") {
      try {
        await audioCtx.resume();
      } catch {
        return;
      }
    }
    if (audioCtx.state === "running") {
      abort.abort();
      if (pendingBgm && !disposed) {
        const { key, opts } = pendingBgm;
        pendingBgm = null;
        startBgmNow(key, opts, bgmGeneration);
      }
    }
  }
  const abort = new AbortController();
  const win = globalThis.window;
  if (win?.addEventListener) {
    const onGesture = () => {
      void unlock();
    };
    win.addEventListener("pointerdown", onGesture, { signal: abort.signal });
    win.addEventListener("keydown", onGesture, { signal: abort.signal });
  }
  return {
    get context() {
      return ctx;
    },
    get bgmGain() {
      return bgmGain;
    },
    get sfxGain() {
      return sfxGain;
    },
    unlock,
    async load(tracks) {
      if (disposed) return { loaded: [], failed: Object.keys(tracks) };
      const loaded = [];
      const failed = [];
      await Promise.all(
        Object.entries(tracks).map(([key, url]) => {
          registeredKeys.add(key);
          const task = (async () => {
            const bytes = await fetchBytes(url);
            if (!bytes || disposed) {
              failed.push(key);
              return;
            }
            if (ctx) {
              try {
                const buf = await ctx.decodeAudioData(bytes.slice(0));
                if (disposed) {
                  failed.push(key);
                  return;
                }
                decoded.set(key, buf);
                loaded.push(key);
                return;
              } catch {
                failed.push(key);
                return;
              }
            }
            rawBytes.set(key, bytes);
            loaded.push(key);
          })();
          const tracked = task.finally(() => {
            if (pendingLoads.get(key) === tracked) {
              pendingLoads.delete(key);
            }
          });
          pendingLoads.set(key, tracked);
          return tracked;
        })
      );
      return { loaded, failed };
    },
    playBgm,
    stopBgm,
    playSfx(keyOrUrl, opts = {}) {
      if (disposed || muted) return;
      const audioCtx = ensureContext();
      if (!audioCtx || audioCtx.state === "suspended" || !sfxGain) return;
      const minGap = opts.minGapMs ?? defaultSfxMinGapMs;
      const t = now();
      const prev = lastSfxAt.get(keyOrUrl);
      if (minGap > 0 && prev !== void 0 && t - prev < minGap) return;
      lastSfxAt.set(keyOrUrl, t);
      void resolveBuffer(keyOrUrl).then((buffer) => {
        if (disposed || muted || !buffer || !ctx || !sfxGain) return;
        const source = ctx.createBufferSource();
        const gain = ctx.createGain();
        source.buffer = buffer;
        const baseRate = opts.rate ?? 1;
        const jitter = opts.jitter ?? 0;
        if (source.playbackRate) {
          source.playbackRate.value = jitter > 0 ? Math.max(0.25, baseRate + (Math.random() * 2 - 1) * jitter) : baseRate;
        }
        gain.gain.value = clamp01(opts.volume ?? 1);
        source.connect(gain);
        gain.connect(sfxGain);
        source.start();
      });
    },
    setMuted(next) {
      muteExplicitlySet = true;
      muted = Boolean(next);
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
    },
    toggleMute() {
      muteExplicitlySet = true;
      muted = !muted;
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
      return muted;
    },
    isMuted: () => muted,
    setBgmVolume(volume) {
      bgmVolume = clamp01(volume);
      syncGains();
    },
    setSfxVolume(volume) {
      sfxVolume = clamp01(volume);
      syncGains();
    },
    dispose() {
      disposed = true;
      stopBgm();
      abort.abort();
      const toClose = ctx;
      ctx = null;
      masterGain = null;
      bgmGain = null;
      sfxGain = null;
      void toClose?.close?.().catch(() => {
      });
    }
  };
}

// src/audio.ts
var TRACKS = {
  bgm: "assets/audio/bgm_paris.mp3",
  step: "assets/audio/sfx_step.wav",
  jump: "assets/audio/sfx_jump.wav",
  dodge: "assets/audio/sfx_dodge.wav",
  bark: "assets/audio/sfx_bark.wav",
  croissant: "assets/audio/sfx_croissant.wav",
  flour: "assets/audio/sfx_flour_poof.wav",
  swing: "assets/audio/sfx_baguette_swing.wav",
  hit: "assets/audio/sfx_baguette_hit.wav",
  hurt: "assets/audio/sfx_hurt.wav",
  rat: "assets/audio/sfx_rat_squeak.wav",
  groan: "assets/audio/sfx_zombie_groan.wav",
  craft: "assets/audio/sfx_craft.wav",
  siren: "assets/audio/sfx_siren.wav",
  levelClear: "assets/audio/sfx_level_clear.wav",
  victory: "assets/audio/sfx_victory.wav",
  gameover: "assets/audio/sfx_gameover.wav"
};
var GameAudio = class {
  mgr = createAudio({
    bgmVolume: 0.34,
    sfxVolume: 0.72,
    muteStorageKey: "baguette_bark_muted",
    defaultSfxMinGapMs: 45
  });
  loaded = false;
  bgmPlaying = false;
  async preload() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      await this.mgr.load(TRACKS);
    } catch {
    }
  }
  unlockAndStartBgm() {
    try {
      this.mgr.unlock();
      if (!this.bgmPlaying) {
        this.bgmPlaying = true;
        this.mgr.playBgm("bgm", { loop: true, volume: 0.34, fadeMs: 600 });
      }
    } catch {
    }
  }
  playSfx(key, opts) {
    try {
      this.mgr.playSfx(key, opts);
    } catch {
    }
  }
  toggleMute() {
    this.mgr.toggleMute();
    return this.mgr.isMuted();
  }
  isMuted() {
    return this.mgr.isMuted();
  }
  dispose() {
    this.mgr.dispose();
  }
};

// src/entities.ts
import * as THREE2 from "three";

// src/models.ts
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
function enableShadows(root) {
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.castShadow = true;
      obj.receiveShadow = true;
    }
  });
}
function loadRepeatTexture(loader, url, rx, ry) {
  const tex = loader.load(url);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(rx, ry);
  tex.anisotropy = 4;
  return tex;
}
async function loadAllAssets() {
  const gltfLoader = new GLTFLoader();
  const texLoader = new THREE.TextureLoader();
  const [courierG, dogG, ratG, chefG, mailmanG, doctorG, propsG] = await Promise.all([
    gltfLoader.loadAsync("assets/models/courier.glb"),
    gltfLoader.loadAsync("assets/models/dog.glb"),
    gltfLoader.loadAsync("assets/models/mutant_rat.glb"),
    gltfLoader.loadAsync("assets/models/zombie_chef.glb"),
    gltfLoader.loadAsync("assets/models/zombie_mailman.glb"),
    gltfLoader.loadAsync("assets/models/doctor.glb"),
    gltfLoader.loadAsync("assets/models/props.glb")
  ]);
  const props = /* @__PURE__ */ new Map();
  for (const child of propsG.scene.children) {
    const wrapper = new THREE.Group();
    wrapper.name = child.name;
    const cloned = child.clone(true);
    cloned.position.set(0, 0, 0);
    enableShadows(cloned);
    wrapper.add(cloned);
    props.set(child.name, wrapper);
  }
  for (const g of [courierG, dogG, ratG, chefG, mailmanG, doctorG]) {
    enableShadows(g.scene);
  }
  const textures = {
    sewerStone: loadRepeatTexture(texLoader, "assets/textures/sewer_stone.png", 2, 2),
    parisCobble: loadRepeatTexture(texLoader, "assets/textures/paris_cobble.png", 6, 18),
    cafePlaster: loadRepeatTexture(texLoader, "assets/textures/cafe_plaster.png", 4, 2)
  };
  return {
    courier: courierG.scene,
    dog: dogG.scene,
    rat: ratG.scene,
    chef: chefG.scene,
    mailman: mailmanG.scene,
    doctor: doctorG.scene,
    props,
    textures
  };
}
function cloneProp(assets, name) {
  const src = assets.props.get(name);
  if (!src) {
    return new THREE.Group();
  }
  return src.clone(true);
}
function cloneCharacter(src, cloneMaterials = false) {
  const clone = src.clone(true);
  if (cloneMaterials) {
    clone.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        if (Array.isArray(obj.material)) {
          obj.material = obj.material.map((m) => m.clone());
        } else if (obj.material) {
          obj.material = obj.material.clone();
        }
      }
    });
  }
  return clone;
}

// src/entities.ts
var contactShadowGeo = new THREE2.PlaneGeometry(1.3, 1.3);
contactShadowGeo.rotateX(-Math.PI / 2);
var contactShadowMat = new THREE2.ShaderMaterial({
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
  `
});
function makeContactShadow(scale = 1) {
  const m = new THREE2.Mesh(contactShadowGeo, contactShadowMat);
  m.scale.setScalar(scale);
  m.position.y = 0.025;
  return m;
}
var VfxSystem = class {
  group = new THREE2.Group();
  particles = [];
  flourGeo = new THREE2.SphereGeometry(0.45, 8, 8);
  crumbGeo = new THREE2.BoxGeometry(0.12, 0.08, 0.12);
  flourMat = new THREE2.MeshStandardMaterial({
    color: 16513264,
    roughness: 0.95,
    transparent: true,
    opacity: 0.88
  });
  crumbMat = new THREE2.MeshStandardMaterial({
    color: 14919754,
    roughness: 0.65
  });
  healMat = new THREE2.MeshStandardMaterial({
    color: 6091464,
    emissive: 3073733,
    emissiveIntensity: 1.8
  });
  spawnFlourBurst(x, y, z) {
    for (let i = 0; i < 16; i++) {
      const ang = i / 16 * Math.PI * 2 + Math.random() * 0.4;
      const spd = 2 + Math.random() * 3.8;
      const mesh = new THREE2.Mesh(this.flourGeo, this.flourMat);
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
        gravity: -1.2
      });
    }
  }
  spawnBaguetteImpact(x, y, z) {
    for (let i = 0; i < 12; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 3 + Math.random() * 4.5;
      const mesh = new THREE2.Mesh(this.crumbGeo, this.crumbMat);
      mesh.position.set(x, y + 0.9, z);
      this.group.add(mesh);
      this.particles.push({
        mesh,
        vx: Math.cos(ang) * spd,
        vy: 2.5 + Math.random() * 3,
        vz: Math.sin(ang) * spd,
        life: 0,
        maxLife: 0.48 + Math.random() * 0.25,
        grow: -0.6,
        gravity: -14
      });
    }
  }
  spawnHealSparkle(x, y, z) {
    for (let i = 0; i < 10; i++) {
      const ang = i / 10 * Math.PI * 2;
      const mesh = new THREE2.Mesh(this.crumbGeo, this.healMat);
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
        gravity: -1
      });
    }
  }
  update(dt) {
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
      const s = Math.max(0.05, 1 + p.grow * t * (1 - t * 0.4));
      p.mesh.scale.setScalar(s * (1 - t * 0.65));
    }
  }
  clear() {
    for (const p of this.particles) {
      this.group.remove(p.mesh);
    }
    this.particles.length = 0;
  }
};
function createPickupInstance(assets, def) {
  const root = new THREE2.Group();
  root.position.set(def.x, def.y, def.z);
  let propName = "Croissant";
  let ringColor = 16760138;
  if (def.kind === "flour") {
    propName = "FlourPack";
    ringColor = 16116694;
  } else if (def.kind === "supply") {
    propName = "FlourPack";
    ringColor = 8246268;
  } else if (def.kind === "baguette") {
    propName = "StaleBaguette";
    ringColor = 16752440;
  }
  const mesh = cloneProp(assets, propName);
  if (def.kind === "supply") {
    mesh.scale.setScalar(0.75);
  } else if (def.kind === "croissant") {
    mesh.scale.setScalar(1.35);
  } else if (def.kind === "baguette") {
    mesh.scale.setScalar(1.25);
    mesh.rotation.z = 0.65;
  }
  root.add(mesh);
  const ring = new THREE2.Mesh(
    new THREE2.TorusGeometry(def.kind === "baguette" ? 0.72 : 0.48, 0.05, 8, 22),
    new THREE2.MeshStandardMaterial({
      color: ringColor,
      emissive: ringColor,
      emissiveIntensity: 1.5
    })
  );
  ring.rotation.x = Math.PI / 2;
  ring.position.y = -0.15;
  root.add(ring);
  return { def, root, collected: false, beingFetched: false, ring };
}
var PlayerEntity = class {
  root = new THREE2.Group();
  model;
  shadow;
  torso;
  head;
  armL;
  armR;
  legL;
  legR;
  baguetteMesh;
  x = 0;
  y = 0;
  z = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  yaw = 0;
  // 0 = facing -Z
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
  constructor(assets) {
    this.model = cloneCharacter(assets.courier, true);
    this.root.add(this.model);
    this.shadow = makeContactShadow(1.1);
    this.root.add(this.shadow);
    this.torso = this.model.getObjectByName("Torso") ?? null;
    this.head = this.model.getObjectByName("Head") ?? null;
    this.armL = this.model.getObjectByName("ArmL") ?? null;
    this.armR = this.model.getObjectByName("ArmR") ?? null;
    this.legL = this.model.getObjectByName("LegL") ?? null;
    this.legR = this.model.getObjectByName("LegR") ?? null;
    this.baguetteMesh = cloneProp(assets, "StaleBaguette");
    this.baguetteMesh.scale.setScalar(1.05);
    this.baguetteMesh.rotation.set(-Math.PI / 2, 0, 0);
    this.baguetteMesh.visible = false;
    const socket = this.model.getObjectByName("BaguetteSocket") ?? this.armR;
    if (socket) {
      socket.add(this.baguetteMesh);
    }
  }
  reset(x, y, z, keepBaguette) {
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
  equipBaguette() {
    this.hasBaguette = true;
    this.baguetteMesh.visible = true;
  }
  triggerSwing() {
    if (!this.hasBaguette || this.swingCooldown > 0) return false;
    this.swingTimer = 0.28;
    this.swingCooldown = 0.42;
    this.swingHitApplied = false;
    return true;
  }
  triggerDodge(dirX, dirZ) {
    if (this.dodgeCooldown > 0) return false;
    this.dodgeTimer = 0.3;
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
  updatePhysics(dt, moveX, moveZ, jumpPressed, colliders, onStep, onJump) {
    this.invulnTimer = Math.max(0, this.invulnTimer - dt);
    this.dodgeCooldown = Math.max(0, this.dodgeCooldown - dt);
    this.swingCooldown = Math.max(0, this.swingCooldown - dt);
    if (this.swingTimer > 0) this.swingTimer = Math.max(0, this.swingTimer - dt);
    const speed = 7.4;
    if (this.dodgeTimer > 0) {
      this.dodgeTimer = Math.max(0, this.dodgeTimer - dt);
    } else {
      const len = Math.hypot(moveX, moveZ);
      const tx = len > 0.05 ? moveX / len * speed : 0;
      const tz = len > 0.05 ? moveZ / len * speed : 0;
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
    this.vy -= 24 * dt;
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
        const p = 1 - this.swingTimer / 0.28;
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
    if (this.dodgeTimer > 0) {
      const dp = 1 - this.dodgeTimer / 0.3;
      this.model.rotation.set(-dp * Math.PI * 2, this.yaw, 0);
      this.model.scale.set(1.12, 0.86, 1.12);
    } else {
      this.model.rotation.set(0, this.yaw, 0);
      const jumpStretch = this.grounded ? 1 : 1 + Math.min(0.14, Math.abs(this.vy) * 0.015);
      this.model.scale.set(1 / Math.sqrt(jumpStretch), jumpStretch, 1 / Math.sqrt(jumpStretch));
    }
    const blink = this.invulnTimer > 0 && this.dodgeTimer <= 0 && Math.floor(this.invulnTimer * 18) % 2 === 0;
    this.model.visible = !blink;
    this.root.position.set(this.x, this.y, this.z);
    this.shadow.position.y = Math.max(0.025, -this.y + 0.025);
  }
};
var DogEntity = class {
  constructor(assets) {
    this.assets = assets;
    this.model = cloneCharacter(assets.dog, false);
    this.root.add(this.model);
    this.root.add(makeContactShadow(0.85));
    this.tail = this.model.getObjectByName("Tail") ?? null;
    this.head = this.model.getObjectByName("Head") ?? null;
    this.mouthSocket = this.model.getObjectByName("MouthSocket") ?? this.head;
    this.legs = [
      this.model.getObjectByName("LegFL") ?? null,
      this.model.getObjectByName("LegFR") ?? null,
      this.model.getObjectByName("LegBL") ?? null,
      this.model.getObjectByName("LegBR") ?? null
    ];
  }
  assets;
  root = new THREE2.Group();
  model;
  tail;
  head;
  mouthSocket;
  legs;
  x = 1.4;
  y = 0;
  z = 1;
  yaw = 0;
  state = "follow";
  targetPickup = null;
  carriedMesh = null;
  phase = 0;
  barkHop = 0;
  reset(x, y, z) {
    this.x = x;
    this.y = y;
    this.z = z;
    this.yaw = 0;
    this.state = "follow";
    this.targetPickup = null;
    this.clearCarried();
    this.root.position.set(x, y, z);
  }
  clearCarried() {
    if (this.carriedMesh && this.carriedMesh.parent) {
      this.carriedMesh.parent.remove(this.carriedMesh);
    }
    this.carriedMesh = null;
  }
  sendToFetch(pickup) {
    this.state = "fetching";
    this.targetPickup = pickup;
    pickup.beingFetched = true;
    this.barkHop = 0.25;
  }
  update(dt, playerX, playerY, playerZ, onDeliver) {
    this.phase += dt * 11;
    if (this.barkHop > 0) this.barkHop = Math.max(0, this.barkHop - dt);
    let tx = playerX + 1.5;
    let ty = playerY;
    let tz = playerZ + 1.2;
    let moveSpeed = 7.6;
    if (this.state === "fetching" && this.targetPickup) {
      tx = this.targetPickup.def.x;
      ty = Math.max(0, this.targetPickup.def.y - 0.25);
      tz = this.targetPickup.def.z;
      moveSpeed = 10.5;
    } else if (this.state === "returning") {
      tx = playerX;
      ty = playerY;
      tz = playerZ;
      moveSpeed = 10.5;
    }
    const dx = tx - this.x;
    const dz = tz - this.z;
    const dist = Math.hypot(dx, dz);
    let moving = false;
    const stopDist = this.state === "follow" ? 1.3 : 0.75;
    if (dist > stopDist) {
      moving = true;
      const step = Math.min(dist, moveSpeed * dt);
      this.x += dx / dist * step;
      this.z += dz / dist * step;
      this.yaw = Math.atan2(-dx, -dz);
    }
    const jumpArc = this.state !== "follow" ? Math.sin(Math.min(1, dist / 6) * Math.PI) * 1.15 : 0;
    const hop = this.barkHop > 0 ? Math.sin(this.barkHop / 0.25 * Math.PI) * 0.45 : 0;
    this.y += (ty + jumpArc + hop - this.y) * Math.min(1, dt * 12);
    if (this.state === "fetching" && this.targetPickup && dist <= 0.85) {
      this.targetPickup.collected = true;
      this.targetPickup.root.visible = false;
      this.clearCarried();
      const propName = this.targetPickup.def.kind === "croissant" ? "Croissant" : "FlourPack";
      this.carriedMesh = cloneProp(this.assets, propName);
      this.carriedMesh.scale.setScalar(0.65);
      if (this.mouthSocket) {
        this.mouthSocket.add(this.carriedMesh);
      }
      this.state = "returning";
    } else if (this.state === "returning" && dist <= 1.35) {
      const kind = this.targetPickup?.def.kind ?? "croissant";
      this.clearCarried();
      this.targetPickup = null;
      this.state = "follow";
      this.barkHop = 0.25;
      onDeliver(kind);
    }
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
};
var EnemyEntity = class {
  root = new THREE2.Group();
  model;
  kind;
  spawnX;
  spawnZ;
  patrolRadius;
  mats = [];
  origEmissive = [];
  origEmissiveInt = [];
  legL;
  legR;
  armL;
  armR;
  tail;
  x;
  y;
  z;
  vx = 0;
  vz = 0;
  yaw = 0;
  hp;
  maxHp;
  alive = true;
  blindTimer = 0;
  hitFlash = 0;
  attackCooldown = 0;
  phase = Math.random() * Math.PI * 2;
  patrolAngle = Math.random() * Math.PI * 2;
  defeatTimer = 0;
  constructor(assets, def) {
    this.kind = def.kind;
    this.x = def.x;
    this.y = def.y;
    this.z = def.z;
    this.spawnX = def.x;
    this.spawnZ = def.z;
    this.patrolRadius = def.patrolRadius;
    const proto = def.kind === "rat" ? assets.rat : def.kind === "chef" ? assets.chef : assets.mailman;
    this.model = cloneCharacter(proto, true);
    this.root.add(this.model);
    this.root.add(makeContactShadow(def.kind === "rat" ? 0.75 : 1.05));
    this.model.traverse((obj) => {
      if (obj instanceof THREE2.Mesh && obj.material instanceof THREE2.MeshStandardMaterial) {
        this.mats.push(obj.material);
        this.origEmissive.push(obj.material.emissive.clone());
        this.origEmissiveInt.push(obj.material.emissiveIntensity);
      }
    });
    this.legL = this.model.getObjectByName("LegL") ?? null;
    this.legR = this.model.getObjectByName("LegR") ?? null;
    this.armL = this.model.getObjectByName("ArmL") ?? null;
    this.armR = this.model.getObjectByName("ArmR") ?? null;
    this.tail = this.model.getObjectByName("Tail") ?? null;
    this.maxHp = def.kind === "rat" ? 25 : def.kind === "chef" ? 50 : 40;
    this.hp = this.maxHp;
    this.root.position.set(this.x, this.y, this.z);
  }
  applyBlind(duration = 5) {
    if (!this.alive) return;
    this.blindTimer = Math.max(this.blindTimer, duration);
  }
  takeDamage(amount, knockX, knockZ) {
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
  update(dt, playerX, playerZ, colliders, onHitPlayer) {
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
    for (let i = 0; i < this.mats.length; i++) {
      const m = this.mats[i];
      if (this.hitFlash > 0) {
        m.emissive.setHex(16732722);
        m.emissiveIntensity = 0.9;
      } else if (this.blindTimer > 0) {
        m.emissive.setHex(16184298);
        m.emissiveIntensity = 0.65;
      } else {
        m.emissive.copy(this.origEmissive[i]);
        m.emissiveIntensity = this.origEmissiveInt[i];
      }
    }
    const dx = playerX - this.x;
    const dz = playerZ - this.z;
    const distToPlayer = Math.hypot(dx, dz);
    const chaseSpeed = this.kind === "rat" ? 5.2 : this.kind === "chef" ? 3.5 : 4;
    const detectRange = this.kind === "rat" ? 14.5 : 13;
    const attackRange = this.kind === "rat" ? 1.15 : 1.45;
    const damage = this.kind === "rat" ? 10 : this.kind === "chef" ? 18 : 14;
    if (this.blindTimer > 0) {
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
          tx = dx / distToPlayer * chaseSpeed;
          tz = dz / distToPlayer * chaseSpeed;
        }
        this.yaw = Math.atan2(-dx, -dz);
        if (distToPlayer <= attackRange && this.attackCooldown <= 0) {
          this.attackCooldown = 1.15;
          onHitPlayer(damage);
        }
      } else {
        this.patrolAngle += dt * 0.7;
        const px = this.spawnX + Math.cos(this.patrolAngle) * this.patrolRadius * 0.5;
        const pz = this.spawnZ + Math.sin(this.patrolAngle) * this.patrolRadius * 0.5;
        const pdx = px - this.x;
        const pdz = pz - this.z;
        const pdist = Math.hypot(pdx, pdz);
        if (pdist > 0.3) {
          tx = pdx / pdist * (chaseSpeed * 0.45);
          tz = pdz / pdist * (chaseSpeed * 0.45);
          this.yaw = Math.atan2(-pdx, -pdz);
        }
      }
      this.vx += (tx - this.vx) * Math.min(1, dt * 7);
      this.vz += (tz - this.vz) * Math.min(1, dt * 7);
    }
    const r = this.kind === "rat" ? 0.36 : 0.48;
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
};

// src/hud.ts
var HudController = class {
  uiLayer = document.getElementById("ui-layer");
  hpFill = document.getElementById("hp-fill");
  hpText = document.getElementById("hp-text");
  flourBadge = document.getElementById("flour-badge");
  supplyBadge = document.getElementById("supply-badge");
  baguetteBadge = document.getElementById("baguette-badge");
  ctrlBaguette = document.getElementById("ctrl-baguette");
  levelTag = document.getElementById("level-tag");
  objectiveText = document.getElementById("objective-text");
  alertBanner = document.getElementById("alert-banner");
  contextPrompt = document.getElementById("context-prompt");
  btnStart = document.getElementById("btn-start");
  btnMute = document.getElementById("btn-mute");
  btnCraft = document.getElementById("btn-craft");
  overlays = {
    title: document.getElementById("overlay-title"),
    paused: document.getElementById("overlay-pause"),
    transition: document.getElementById("overlay-transition"),
    gameover: document.getElementById("overlay-gameover"),
    victory: document.getElementById("overlay-victory")
  };
  goScore = document.getElementById("go-score");
  goLevel = document.getElementById("go-level");
  vicScore = document.getElementById("vic-score");
  vicCroissants = document.getElementById("vic-croissants");
  lastScreen = null;
  constructor(callbacks) {
    this.btnStart.addEventListener("click", () => {
      if (this.btnStart.getAttribute("data-gate") === "loading") return;
      callbacks.onStart();
    });
    document.getElementById("btn-resume").addEventListener("click", callbacks.onResume);
    document.getElementById("btn-restart-pause").addEventListener("click", callbacks.onRestart);
    document.getElementById("btn-next-level").addEventListener("click", callbacks.onNextLevel);
    document.getElementById("btn-retry").addEventListener("click", callbacks.onRestart);
    document.getElementById("btn-play-again").addEventListener("click", callbacks.onRestart);
    document.getElementById("btn-pause").addEventListener("click", callbacks.onPauseToggle);
    this.btnMute.addEventListener("click", callbacks.onMuteToggle);
    this.btnCraft.addEventListener("click", callbacks.onCraftClick);
  }
  setReady() {
    this.btnStart.textContent = "Play";
    this.btnStart.setAttribute("data-gate", "ready");
  }
  update(snap) {
    if (this.lastScreen !== snap.screen) {
      this.lastScreen = snap.screen;
      this.uiLayer.style.display = snap.screen === "playing" || snap.screen === "paused" ? "flex" : "none";
      for (const [key, el] of Object.entries(this.overlays)) {
        el.classList.toggle("hidden", key !== snap.screen);
      }
      if (snap.screen === "gameover") {
        this.goScore.textContent = String(snap.score);
        this.goLevel.textContent = String(snap.level);
      } else if (snap.screen === "victory") {
        this.vicScore.textContent = String(snap.score);
        this.vicCroissants.textContent = String(snap.croissants);
      }
    }
    const hpPct = Math.max(0, Math.min(100, Math.round(snap.hp / snap.maxHp * 100)));
    this.hpFill.style.width = `${hpPct}%`;
    this.hpText.textContent = String(Math.ceil(snap.hp));
    this.flourBadge.textContent = `Flour: ${snap.flourPacks}`;
    this.supplyBadge.textContent = `Scraps: ${snap.supplies}/2`;
    this.baguetteBadge.style.display = snap.hasBaguette ? "inline-flex" : "none";
    this.ctrlBaguette.style.display = snap.hasBaguette ? "inline" : "none";
    this.btnCraft.style.display = snap.canCraft ? "inline-flex" : "none";
    this.levelTag.textContent = snap.levelName;
    this.objectiveText.textContent = snap.objective;
    this.btnMute.textContent = snap.muted ? "SFX Off" : "SFX On";
    if (snap.contextPrompt) {
      this.contextPrompt.textContent = snap.contextPrompt;
      this.contextPrompt.classList.add("visible");
    } else {
      this.contextPrompt.classList.remove("visible");
    }
    if (snap.alertText) {
      this.alertBanner.textContent = snap.alertText;
      this.alertBanner.classList.add("visible");
    } else {
      this.alertBanner.classList.remove("visible");
    }
  }
};

// src/levels.ts
import * as THREE3 from "three";
function createSkyDome(zenithHex, horizonHex, groundHex) {
  const geo = new THREE3.SphereGeometry(180, 24, 16);
  const mat = new THREE3.ShaderMaterial({
    side: THREE3.BackSide,
    depthWrite: false,
    uniforms: {
      uZenith: { value: new THREE3.Color(zenithHex) },
      uHorizon: { value: new THREE3.Color(horizonHex) },
      uGround: { value: new THREE3.Color(groundHex) }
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
    `
  });
  return new THREE3.Mesh(geo, mat);
}
function createWaterMaterial() {
  const uTime = { value: 0 };
  const mat = new THREE3.ShaderMaterial({
    transparent: false,
    uniforms: {
      uTime,
      uDeep: { value: new THREE3.Color("#133a3d") },
      uShallow: { value: new THREE3.Color("#27726a") },
      uFoam: { value: new THREE3.Color("#7de8cf") }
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
    `
  });
  return { mat, uTime };
}
function addBox(parent, colliders, w, h, d, x, y, z, mat, opts) {
  const mesh = new THREE3.Mesh(new THREE3.BoxGeometry(w, h, d), mat);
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
      isWalkable: opts?.walkable ?? true
    });
  }
  return mesh;
}
function buildParisTowerSilhouette() {
  const g = new THREE3.Group();
  const ironMat = new THREE3.MeshStandardMaterial({
    color: 3877947,
    roughness: 0.7,
    metalness: 0.4,
    emissive: 2495520,
    emissiveIntensity: 0.35
  });
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const leg = new THREE3.Mesh(new THREE3.BoxGeometry(2.2, 24, 2.2), ironMat);
      leg.position.set(sx * 7.5, 11, sz * 7.5);
      leg.rotation.z = sx * 0.24;
      leg.rotation.x = -sz * 0.24;
      g.add(leg);
    }
  }
  const deck1 = new THREE3.Mesh(new THREE3.BoxGeometry(13, 1.8, 13), ironMat);
  deck1.position.set(0, 21, 0);
  g.add(deck1);
  const mid = new THREE3.Mesh(new THREE3.CylinderGeometry(2.2, 5.2, 22, 4), ironMat);
  mid.rotation.y = Math.PI / 4;
  mid.position.set(0, 32, 0);
  g.add(mid);
  const deck2 = new THREE3.Mesh(new THREE3.BoxGeometry(6.8, 1.4, 6.8), ironMat);
  deck2.position.set(0, 42, 0);
  g.add(deck2);
  const spire = new THREE3.Mesh(new THREE3.ConeGeometry(2.4, 28, 4), ironMat);
  spire.rotation.y = Math.PI / 4;
  spire.position.set(0, 56, 0);
  g.add(spire);
  const beacon = new THREE3.Mesh(
    new THREE3.SphereGeometry(0.9, 10, 10),
    new THREE3.MeshStandardMaterial({
      color: 16765565,
      emissive: 16758858,
      emissiveIntensity: 2
    })
  );
  beacon.position.set(0, 70.5, 0);
  g.add(beacon);
  return g;
}
function buildLevel1(assets) {
  const root = new THREE3.Group();
  root.name = "Level1_ParisSewers";
  const colliders = [];
  const hazards = [];
  const waterUniforms = [];
  const stoneTex = assets.textures.sewerStone.clone();
  stoneTex.needsUpdate = true;
  stoneTex.repeat.set(3, 28);
  const wallTex = assets.textures.sewerStone.clone();
  wallTex.needsUpdate = true;
  wallTex.repeat.set(22, 3);
  const walkwayMat = new THREE3.MeshStandardMaterial({
    map: stoneTex,
    color: 10134682,
    roughness: 0.78,
    metalness: 0.05
  });
  const wallMat = new THREE3.MeshStandardMaterial({
    map: wallTex,
    color: 7306360,
    roughness: 0.85
  });
  const archMat = new THREE3.MeshStandardMaterial({
    color: 5003354,
    roughness: 0.82
  });
  const bridgeMat = new THREE3.MeshStandardMaterial({
    color: 8083e3,
    roughness: 0.72
  });
  const ironMat = new THREE3.MeshStandardMaterial({
    color: 2765112,
    roughness: 0.45,
    metalness: 0.7
  });
  root.add(createSkyDome("#162632", "#263f44", "#10181f"));
  addBox(root, colliders, 5.3, 1.4, 126, -4.85, -0.7, -55, walkwayMat, { walkable: true, shadow: false });
  addBox(root, colliders, 5.3, 1.4, 126, 4.85, -0.7, -55, walkwayMat, { walkable: true, shadow: false });
  const { mat: waterMat, uTime } = createWaterMaterial();
  waterUniforms.push(uTime);
  const waterPlane = new THREE3.Mesh(new THREE3.PlaneGeometry(4.6, 128, 12, 64), waterMat);
  waterPlane.rotation.x = -Math.PI / 2;
  waterPlane.position.set(0, -0.75, -55);
  root.add(waterPlane);
  addBox(root, colliders, 15, 1.4, 16, 0, -0.7, 0, walkwayMat, { walkable: true, shadow: false });
  addBox(root, colliders, 5.2, 0.5, 4.4, 0, -0.25, -24, bridgeMat, { walkable: true });
  addBox(root, colliders, 5.2, 0.5, 4.4, 0, -0.25, -58, bridgeMat, { walkable: true });
  addBox(root, colliders, 5.2, 0.5, 4.4, 0, -0.25, -88, bridgeMat, { walkable: true });
  addBox(root, colliders, 1.6, 0.4, 3, -1.6, -0.2, -42, bridgeMat, { walkable: true });
  addBox(root, colliders, 1.6, 0.4, 3, 1.6, -0.2, -42, bridgeMat, { walkable: true });
  addBox(root, colliders, 2.2, 1.4, 2.2, 0, -0.5, -36, archMat, { collide: false });
  addBox(root, colliders, 15, 1.4, 16, 0, -0.7, -110, walkwayMat, { walkable: true, shadow: false });
  addBox(root, colliders, 1.4, 9, 140, -8.2, 3.8, -50, wallMat, { walkable: false });
  addBox(root, colliders, 1.4, 9, 140, 8.2, 3.8, -50, wallMat, { walkable: false });
  addBox(root, colliders, 18, 9, 1.6, 0, 3.8, 18.5, wallMat, { walkable: false });
  addBox(root, colliders, 18, 9, 1.6, 0, 3.8, -118.5, wallMat, { walkable: false });
  colliders.push({ minX: -9, maxX: 9, minY: -2, maxY: 6, minZ: 7, maxZ: 8.5, isWalkable: false });
  const grateGroup = new THREE3.Group();
  grateGroup.position.set(7.35, 0, -74);
  for (let i = -3; i <= 3; i++) {
    const bar = new THREE3.Mesh(new THREE3.CylinderGeometry(0.06, 0.06, 2.4, 8), ironMat);
    bar.position.set(0, 1.45, i * 0.32);
    grateGroup.add(bar);
  }
  const grateTop = new THREE3.Mesh(new THREE3.BoxGeometry(0.25, 0.22, 2.4), ironMat);
  grateTop.position.set(0, 2.6, 0);
  grateGroup.add(grateTop);
  root.add(grateGroup);
  const archGeo = new THREE3.TorusGeometry(8.1, 0.65, 8, 22, Math.PI);
  for (let z = -4; z >= -112; z -= 14) {
    const arch = new THREE3.Mesh(archGeo, archMat);
    arch.position.set(0, 2.8, z);
    arch.receiveShadow = true;
    root.add(arch);
    const lampL = cloneProp(assets, "SewerLamp");
    lampL.position.set(-7.4, 2.6, z);
    lampL.rotation.y = Math.PI / 2;
    root.add(lampL);
    const lampR = cloneProp(assets, "SewerLamp");
    lampR.position.set(7.4, 2.6, z);
    lampR.rotation.y = -Math.PI / 2;
    root.add(lampR);
  }
  const cratePositions = [
    [-5.8, -15],
    [5.6, -29],
    [-5.5, -51],
    [5.4, -67],
    [-5.6, -82],
    [5.2, -96]
  ];
  for (const [cx, cz] of cratePositions) {
    const crate = cloneProp(assets, "Crate");
    crate.position.set(cx, 0, cz);
    root.add(crate);
    colliders.push({
      minX: cx - 0.5,
      maxX: cx + 0.5,
      minY: 0,
      maxY: 0.9,
      minZ: cz - 0.5,
      maxZ: cz + 0.5,
      isWalkable: true
    });
  }
  const exitGroup = new THREE3.Group();
  exitGroup.position.set(0, 0, -111);
  const pipe = new THREE3.Mesh(
    new THREE3.CylinderGeometry(2.1, 2.1, 4.6, 18, 1, true),
    new THREE3.MeshStandardMaterial({ color: 3885391, roughness: 0.5, metalness: 0.6, side: THREE3.DoubleSide })
  );
  pipe.position.set(0, 4.8, 0);
  exitGroup.add(pipe);
  const glowRing = new THREE3.Mesh(
    new THREE3.TorusGeometry(2, 0.14, 10, 28),
    new THREE3.MeshStandardMaterial({
      color: 6091464,
      emissive: 3073733,
      emissiveIntensity: 2
    })
  );
  glowRing.rotation.x = Math.PI / 2;
  glowRing.position.set(0, 0.12, 0);
  exitGroup.add(glowRing);
  for (const sx of [-0.45, 0.45]) {
    const rail = new THREE3.Mesh(new THREE3.CylinderGeometry(0.05, 0.05, 5.4, 8), ironMat);
    rail.position.set(sx, 2.7, -0.8);
    exitGroup.add(rail);
  }
  for (let ry = 0.5; ry <= 5; ry += 0.55) {
    const rung = new THREE3.Mesh(new THREE3.CylinderGeometry(0.04, 0.04, 0.9, 8), ironMat);
    rung.rotation.z = Math.PI / 2;
    rung.position.set(0, ry, -0.8);
    exitGroup.add(rung);
  }
  root.add(exitGroup);
  hazards.push({
    minX: -2.15,
    maxX: 2.15,
    minY: -2,
    maxY: -0.35,
    minZ: -102,
    maxZ: -8,
    isHazard: true
  });
  const pickups = [
    { id: "l1_flour_1", kind: "flour", x: -4.2, y: 0.35, z: -12 },
    { id: "l1_supply_1", kind: "supply", x: 4.5, y: 0.35, z: -18 },
    { id: "l1_croissant_1", kind: "croissant", x: -4.8, y: 0.35, z: -30 },
    // Across the water on the isolated stone island — Biscuit leaps across to fetch!
    {
      id: "l1_dog_croissant",
      kind: "croissant",
      x: 0,
      y: 0.55,
      z: -36,
      dogFetchOnly: true,
      fetchHint: "Press [E] \u2014 Send Biscuit across the water gap!"
    },
    { id: "l1_supply_2", kind: "supply", x: 4.6, y: 0.35, z: -48 },
    { id: "l1_flour_2", kind: "flour", x: -4.6, y: 0.35, z: -64 },
    // Behind the tight iron grate — Biscuit squeezes through to fetch!
    {
      id: "l1_dog_flour",
      kind: "flour",
      x: 7.05,
      y: 0.35,
      z: -74,
      dogFetchOnly: true,
      fetchHint: "Press [E] \u2014 Send Biscuit into the sewer grate!"
    },
    { id: "l1_croissant_2", kind: "croissant", x: 4.4, y: 0.35, z: -84 },
    { id: "l1_supply_3", kind: "supply", x: -4.5, y: 0.35, z: -95 }
  ];
  const enemies = [
    { kind: "rat", x: -4.4, y: 0, z: -20, patrolRadius: 3.5 },
    { kind: "rat", x: 4.4, y: 0, z: -28, patrolRadius: 3.5 },
    { kind: "chef", x: -4.6, y: 0, z: -46, patrolRadius: 3 },
    { kind: "mailman", x: 4.6, y: 0, z: -56, patrolRadius: 3.5 },
    { kind: "rat", x: -4.2, y: 0, z: -70, patrolRadius: 4 },
    { kind: "chef", x: 4.6, y: 0, z: -78, patrolRadius: 3.2 },
    { kind: "mailman", x: -4.5, y: 0, z: -92, patrolRadius: 3.5 },
    { kind: "rat", x: 3.5, y: 0, z: -103, patrolRadius: 3.5 }
  ];
  return {
    levelNumber: 1,
    name: "LVL 1: PARIS SEWERS",
    objectiveText: "Reach the cafe pipe ladder",
    spawn: { x: 0, y: 0.1, z: 2.5 },
    goal: { x: 0, y: 0, z: -111, radius: 3 },
    colliders,
    hazards,
    pickups,
    enemies,
    waterUniforms,
    exitBeacon: glowRing,
    root
  };
}
function buildLevel2(assets) {
  const root = new THREE3.Group();
  root.name = "Level2_CafeAlley";
  const colliders = [];
  const hazards = [];
  const waterUniforms = [];
  const cobbleTex = assets.textures.parisCobble.clone();
  cobbleTex.needsUpdate = true;
  cobbleTex.repeat.set(6, 28);
  const plasterTex = assets.textures.cafePlaster.clone();
  plasterTex.needsUpdate = true;
  plasterTex.repeat.set(14, 2);
  const groundMat = new THREE3.MeshStandardMaterial({
    map: cobbleTex,
    color: 14207158,
    roughness: 0.82
  });
  const facadeMat = new THREE3.MeshStandardMaterial({
    map: plasterTex,
    color: 15125936,
    roughness: 0.78
  });
  const awningRed = new THREE3.MeshStandardMaterial({ color: 12135207, roughness: 0.65 });
  const ironMat = new THREE3.MeshStandardMaterial({ color: 2633016, roughness: 0.45, metalness: 0.72 });
  const roofMat = new THREE3.MeshStandardMaterial({ color: 3687257, roughness: 0.7 });
  root.add(createSkyDome("#23325c", "#e68c57", "#2b2434"));
  const tower = buildParisTowerSilhouette();
  tower.position.set(16, -2, -162);
  root.add(tower);
  addBox(root, colliders, 20, 1.4, 136, 0, -0.7, -50, groundMat, { walkable: true, shadow: false });
  const entryPipe = new THREE3.Mesh(
    new THREE3.CylinderGeometry(2, 2, 4, 18, 1, true),
    ironMat
  );
  entryPipe.rotation.z = Math.PI / 2;
  entryPipe.position.set(-8.2, 1.9, 1.8);
  root.add(entryPipe);
  addBox(root, colliders, 1.8, 10.5, 140, -10.8, 4.8, -50, facadeMat, { walkable: false });
  addBox(root, colliders, 1.8, 10.5, 140, 10.8, 4.8, -50, facadeMat, { walkable: false });
  addBox(root, colliders, 23, 8, 1.6, 0, 3.6, 20, facadeMat, { walkable: false });
  addBox(root, colliders, 23, 8, 1.6, 0, 3.6, -118.5, facadeMat, { walkable: false });
  colliders.push({ minX: -11, maxX: 11, minY: -2, maxY: 6, minZ: 6.5, maxZ: 8, isWalkable: false });
  for (let z = -6; z >= -98; z -= 18) {
    const awningL = new THREE3.Mesh(new THREE3.BoxGeometry(2.8, 0.24, 6.8), awningRed);
    awningL.position.set(-8.6, 3.5, z);
    awningL.rotation.z = -0.26;
    awningL.castShadow = true;
    root.add(awningL);
    const awningR = new THREE3.Mesh(new THREE3.BoxGeometry(2.8, 0.24, 6.8), awningRed);
    awningR.position.set(8.6, 3.5, z - 6);
    awningR.rotation.z = 0.26;
    awningR.castShadow = true;
    root.add(awningR);
    const lamp = cloneProp(assets, "SewerLamp");
    lamp.position.set(-9.7, 4.2, z + 5);
    lamp.rotation.y = Math.PI / 2;
    root.add(lamp);
    const mansardL = new THREE3.Mesh(new THREE3.BoxGeometry(2.4, 2.4, 16), roofMat);
    mansardL.position.set(-10.8, 10.8, z);
    root.add(mansardL);
    const mansardR = new THREE3.Mesh(new THREE3.BoxGeometry(2.4, 2.4, 16), roofMat);
    mansardR.position.set(10.8, 10.8, z);
    root.add(mansardR);
  }
  const counterTable = cloneProp(assets, "CafeTable");
  counterTable.position.set(0, 0, -10);
  root.add(counterTable);
  const tableCoords = [
    [-5.6, -18],
    [5.8, -24],
    [-4.8, -38],
    [5.2, -52],
    [-5.8, -68],
    [5.6, -80],
    [-4.6, -92]
  ];
  for (const [tx, tz] of tableCoords) {
    const tbl = cloneProp(assets, "CafeTable");
    tbl.position.set(tx, 0, tz);
    root.add(tbl);
    colliders.push({
      minX: tx - 0.65,
      maxX: tx + 0.65,
      minY: 0,
      maxY: 0.85,
      minZ: tz - 0.65,
      maxZ: tz + 0.65,
      isWalkable: true
    });
  }
  const { mat: puddleMat, uTime } = createWaterMaterial();
  waterUniforms.push(uTime);
  const puddle = new THREE3.Mesh(new THREE3.PlaneGeometry(5.5, 6, 8, 8), puddleMat);
  puddle.rotation.x = -Math.PI / 2;
  puddle.position.set(6.5, 0.03, -46);
  root.add(puddle);
  const nookBarricade = cloneProp(assets, "Barricade");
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
    isWalkable: false
  });
  const campGroup = new THREE3.Group();
  campGroup.position.set(0, 0, -108);
  for (const bx of [-6.5, -4, 4, 6.5]) {
    const bar = cloneProp(assets, "Barricade");
    bar.position.set(bx, 0, 4);
    campGroup.add(bar);
    colliders.push({
      minX: bx - 1.1,
      maxX: bx + 1.1,
      minY: 0,
      maxY: 1.4,
      minZ: -104.5,
      maxZ: -103.4,
      isWalkable: false
    });
  }
  const campRing = new THREE3.Mesh(
    new THREE3.TorusGeometry(2.6, 0.14, 10, 32),
    new THREE3.MeshStandardMaterial({
      color: 6091464,
      emissive: 3073733,
      emissiveIntensity: 2
    })
  );
  campRing.rotation.x = Math.PI / 2;
  campRing.position.set(0, 0.1, 0);
  campGroup.add(campRing);
  const signBack = new THREE3.Mesh(
    new THREE3.BoxGeometry(3.2, 2.2, 0.22),
    new THREE3.MeshStandardMaterial({ color: 16184299, roughness: 0.45 })
  );
  signBack.position.set(0, 4.4, -3.5);
  campGroup.add(signBack);
  const crossMat = new THREE3.MeshStandardMaterial({
    color: 15087942,
    emissive: 14034984,
    emissiveIntensity: 0.7
  });
  const crossV = new THREE3.Mesh(new THREE3.BoxGeometry(0.46, 1.4, 0.28), crossMat);
  crossV.position.set(0, 4.4, -3.45);
  const crossH = new THREE3.Mesh(new THREE3.BoxGeometry(1.4, 0.46, 0.28), crossMat);
  crossH.position.set(0, 4.4, -3.45);
  campGroup.add(crossV, crossH);
  const doctor = cloneCharacter(assets.doctor, false);
  doctor.position.set(0, 0, -1.2);
  doctor.rotation.y = Math.PI;
  campGroup.add(doctor);
  root.add(campGroup);
  const pickups = [
    // Iconic Stale Baguette right near the start on the cafe bistro table!
    { id: "l2_baguette", kind: "baguette", x: 0, y: 1, z: -10 },
    { id: "l2_flour_1", kind: "flour", x: -5.5, y: 0.35, z: -22 },
    { id: "l2_croissant_1", kind: "croissant", x: 5.5, y: 0.35, z: -32 },
    { id: "l2_supply_1", kind: "supply", x: -4, y: 0.35, z: -42 },
    // Behind the flooded cafe barricade — Biscuit leaps over to fetch!
    {
      id: "l2_dog_croissant",
      kind: "croissant",
      x: 8.2,
      y: 0.35,
      z: -46,
      dogFetchOnly: true,
      fetchHint: "Press [E] \u2014 Send Biscuit over the barricade!"
    },
    { id: "l2_supply_2", kind: "supply", x: -6.2, y: 0.35, z: -60 },
    { id: "l2_flour_2", kind: "flour", x: 5, y: 0.35, z: -72 },
    { id: "l2_croissant_2", kind: "croissant", x: -5.2, y: 0.35, z: -86 }
  ];
  const enemies = [
    { kind: "chef", x: -3.2, y: 0, z: -24, patrolRadius: 4 },
    { kind: "rat", x: 3.8, y: 0, z: -30, patrolRadius: 4.5 },
    { kind: "mailman", x: -2, y: 0, z: -44, patrolRadius: 4.2 },
    { kind: "chef", x: 3.4, y: 0, z: -56, patrolRadius: 4 },
    { kind: "rat", x: -4.2, y: 0, z: -64, patrolRadius: 4.5 },
    { kind: "mailman", x: 2.5, y: 0, z: -76, patrolRadius: 4.2 },
    { kind: "chef", x: -3, y: 0, z: -88, patrolRadius: 4 },
    { kind: "mailman", x: 3.2, y: 0, z: -94, patrolRadius: 4 }
  ];
  return {
    levelNumber: 2,
    name: "LVL 2: CAFE PIPES & ALLEY",
    objectiveText: "Grab the Stale Baguette & reach the Doctor!",
    spawn: { x: 0, y: 0.1, z: 1.5 },
    goal: { x: 0, y: 0, z: -108, radius: 3.8 },
    colliders,
    hazards,
    pickups,
    enemies,
    waterUniforms,
    doctorRoot: doctor,
    exitBeacon: campRing,
    root
  };
}

// src/shaderWarmup.ts
import * as THREE4 from "three";
async function warmupShaders({
  renderer,
  scene,
  camera,
  deferredObjects = [],
  textures = []
}) {
  const savedState = [];
  const liveVisibleLights = /* @__PURE__ */ new Set();
  scene.traverseVisible((obj) => {
    if (obj instanceof THREE4.Light) liveVisibleLights.add(obj);
  });
  const stagingGroup = new THREE4.Group();
  stagingGroup.name = "_ShaderWarmupStaging";
  for (const obj of deferredObjects) {
    if (!obj.parent) stagingGroup.add(obj);
  }
  if (stagingGroup.children.length > 0) scene.add(stagingGroup);
  try {
    scene.traverse((obj) => {
      if (obj instanceof THREE4.Light) {
        if (obj.visible && !liveVisibleLights.has(obj)) {
          savedState.push({
            obj,
            visible: obj.visible,
            frustumCulled: obj.frustumCulled
          });
          obj.visible = false;
        }
        return;
      }
      if (obj instanceof THREE4.Camera) return;
      if (!obj.visible || obj.frustumCulled) {
        savedState.push({
          obj,
          visible: obj.visible,
          frustumCulled: obj.frustumCulled
        });
        obj.visible = true;
        obj.frustumCulled = false;
      }
    });
    for (const tex of textures) renderer.initTexture(tex);
    await renderer.compileAsync(scene, camera);
    renderer.render(scene, camera);
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  } finally {
    for (const entry of savedState) {
      entry.obj.visible = entry.visible;
      entry.obj.frustumCulled = entry.frustumCulled;
    }
    if (stagingGroup.parent) {
      for (const child of [...stagingGroup.children]) stagingGroup.remove(child);
      scene.remove(stagingGroup);
    }
  }
}

// src/main.ts
var BaguetteAndBarkGame = class {
  canvas;
  renderer;
  scene = new THREE5.Scene();
  camera;
  sunLight;
  rimLight;
  hemiLight;
  fog = new THREE5.FogExp2("#1d3238", 0.017);
  assets;
  audio = new GameAudio();
  hud;
  vfx = new VfxSystem();
  player;
  dog;
  level;
  enemies = [];
  pickups = [];
  projectiles = [];
  dynamicGroup = new THREE5.Group();
  screen = "title";
  currentLevelNum = 1;
  score = 0;
  flourPacks = 2;
  supplies = 0;
  croissantsCollected = 0;
  alertText = "";
  alertTimer = 0;
  hitStopTimer = 0;
  shakeTimer = 0;
  shakeMag = 0;
  sirenTriggered = false;
  elapsedInLevel = 0;
  simTime = 0;
  accumulator = 0;
  lastRafTime = 0;
  disposed = false;
  keys = /* @__PURE__ */ new Set();
  jumpQueued = false;
  dodgeQueued = false;
  fetchQueued = false;
  flourQueued = false;
  swingQueued = false;
  craftQueued = false;
  camPos = new THREE5.Vector3(0, 6.2, 9.5);
  camLook = new THREE5.Vector3(0, 1.5, -6);
  constructor() {
    this.canvas = document.getElementById("game-canvas");
    this.renderer = new THREE5.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      powerPreference: "high-performance"
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.renderer.outputColorSpace = THREE5.SRGBColorSpace;
    this.renderer.toneMapping = THREE5.AgXToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE5.PCFShadowMap;
    this.camera = new THREE5.PerspectiveCamera(56, window.innerWidth / window.innerHeight, 0.2, 260);
    this.scene.fog = this.fog;
    this.hemiLight = new THREE5.HemisphereLight(12312821, 3885126, 1.25);
    this.scene.add(this.hemiLight);
    this.sunLight = new THREE5.DirectionalLight(16769461, 2.35);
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
    this.sunLight.shadow.bias = -5e-4;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);
    this.rimLight = new THREE5.DirectionalLight(7066879, 0.72);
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
      }
    });
    this.bindEvents();
    this.exposeWindowHandle();
    void this.boot();
  }
  async boot() {
    const [assets] = await Promise.all([
      loadAllAssets(),
      this.audio.preload(),
      document.fonts?.ready?.catch(() => void 0)
    ]);
    this.assets = assets;
    this.player = new PlayerEntity(assets);
    this.dog = new DogEntity(assets);
    this.dynamicGroup.add(this.player.root);
    this.dynamicGroup.add(this.dog.root);
    this.loadLevel(1, false);
    this.updateCamera(1);
    await warmupShaders({
      renderer: this.renderer,
      scene: this.scene,
      camera: this.camera,
      textures: [
        assets.textures.sewerStone,
        assets.textures.parisCobble,
        assets.textures.cafePlaster
      ]
    });
    this.hud.setReady();
    this.syncHud();
    this.lastRafTime = performance.now();
    requestAnimationFrame((t) => this.loop(t));
  }
  bindEvents() {
    window.addEventListener("resize", () => {
      if (this.disposed) return;
      const w = window.innerWidth;
      const h = window.innerHeight;
      this.camera.aspect = w / Math.max(1, h);
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(w, h, false);
    });
    this.canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
    });
    window.addEventListener("keydown", (e) => {
      const code = e.code;
      this.keys.add(code);
      if (code === "KeyP" || code === "Escape") {
        if (this.screen === "playing") this.pauseGame();
        else if (this.screen === "paused") this.resumeGame();
        return;
      }
      if (this.screen !== "playing") return;
      if (code === "Space") {
        e.preventDefault();
        this.jumpQueued = true;
      } else if (code === "ShiftLeft" || code === "ShiftRight") {
        this.dodgeQueued = true;
      } else if (code === "KeyE") {
        this.fetchQueued = true;
      } else if (code === "KeyQ" || code === "KeyF") {
        this.flourQueued = true;
      } else if (code === "KeyJ") {
        this.swingQueued = true;
      } else if (code === "KeyC") {
        this.craftQueued = true;
      }
    });
    window.addEventListener("keyup", (e) => {
      this.keys.delete(e.code);
    });
    this.canvas.addEventListener("pointerdown", (e) => {
      this.audio.unlockAndStartBgm();
      if (this.screen === "playing" && e.button === 0) {
        if (this.player?.hasBaguette) {
          this.swingQueued = true;
        }
      }
    });
  }
  updateTouchControls() {
    if (this.screen === "playing") {
      setTouchControls({
        dpad: "wasd",
        a: { label: "Jump", key: "Space" },
        b: { label: "Dodge", key: "ShiftLeft" },
        x: { label: "Fetch", key: "KeyE" },
        y: this.player?.hasBaguette ? { label: "Whack", key: "KeyJ" } : { label: "Flour", key: "KeyQ" }
      });
    } else {
      setTouchControls(null);
    }
  }
  showAlert(msg, duration = 4) {
    this.alertText = msg;
    this.alertTimer = duration;
  }
  loadLevel(num, keepBaguette) {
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
    if (num === 1) {
      this.hemiLight.color.setHex(12773109);
      this.hemiLight.groundColor.setHex(4283993);
      this.hemiLight.intensity = 1.65;
      this.sunLight.color.setHex(16767646);
      this.sunLight.intensity = 2.65;
      this.rimLight.color.setHex(6222546);
      this.rimLight.intensity = 0.95;
      this.fog.color.setHex(2177858);
      this.fog.density = 0.0125;
    } else {
      this.hemiLight.color.setHex(16769726);
      this.hemiLight.groundColor.setHex(5916244);
      this.hemiLight.intensity = 1.55;
      this.sunLight.color.setHex(16759413);
      this.sunLight.intensity = 2.75;
      this.rimLight.color.setHex(8959231);
      this.rimLight.intensity = 0.85;
      this.fog.color.setHex(6045512);
      this.fog.density = 8e-3;
    }
    this.player.reset(this.level.spawn.x, this.level.spawn.y, this.level.spawn.z, keepBaguette);
    this.dog.reset(this.level.spawn.x + 1.4, this.level.spawn.y, this.level.spawn.z + 1);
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
    this.camLook.set(this.player.x, this.player.y + 1.4, this.player.z - 6);
    this.updateTouchControls();
  }
  startGame() {
    this.audio.unlockAndStartBgm();
    this.score = 0;
    this.flourPacks = 2;
    this.supplies = 0;
    this.croissantsCollected = 0;
    this.player.hp = this.player.maxHp;
    this.loadLevel(1, false);
    this.screen = "playing";
    this.updateTouchControls();
    this.showAlert("SIREN ALERT: Horde surging \u2014 race to the cafe pipes!", 4.2);
    this.audio.playSfx("siren", { volume: 0.65 });
    this.sirenTriggered = true;
    this.syncHud();
  }
  restartGame() {
    this.startGame();
  }
  enterLevel2() {
    this.audio.unlockAndStartBgm();
    this.player.hp = Math.min(this.player.maxHp, this.player.hp + 25);
    this.loadLevel(2, false);
    this.screen = "playing";
    this.updateTouchControls();
    this.showAlert("Grab the Stale Baguette ahead & reach the Doctor!", 4);
    this.syncHud();
  }
  pauseGame() {
    if (this.screen !== "playing") return;
    this.screen = "paused";
    this.updateTouchControls();
    this.syncHud();
  }
  resumeGame() {
    if (this.screen !== "paused") return;
    this.screen = "playing";
    this.updateTouchControls();
    this.syncHud();
  }
  togglePause() {
    if (this.screen === "playing") this.pauseGame();
    else if (this.screen === "paused") this.resumeGame();
  }
  getMovementInput() {
    let mx = 0;
    let mz = 0;
    if (this.keys.has("KeyW") || this.keys.has("ArrowUp")) mz -= 1;
    if (this.keys.has("KeyS") || this.keys.has("ArrowDown")) mz += 1;
    if (this.keys.has("KeyA") || this.keys.has("ArrowLeft")) mx -= 1;
    if (this.keys.has("KeyD") || this.keys.has("ArrowRight")) mx += 1;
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
  findNearestFetchablePickup() {
    if (this.dog.state !== "follow") return null;
    let best = null;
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
  applyPickupReward(kind) {
    if (kind === "croissant") {
      this.player.hp = Math.min(this.player.maxHp, this.player.hp + 25);
      this.croissantsCollected++;
      this.score += 100;
      this.audio.playSfx("croissant", { volume: 0.8 });
      this.vfx.spawnHealSparkle(this.player.x, this.player.y, this.player.z);
      this.showAlert("+25 HP \u2014 Fresh Parisian Croissant!", 2.2);
    } else if (kind === "flour") {
      this.flourPacks++;
      this.score += 75;
      this.audio.playSfx("craft", { volume: 0.7 });
      this.showAlert("+1 Flour Pack \u2014 Press Q/F to blind enemies!", 2.5);
    } else if (kind === "supply") {
      this.supplies++;
      this.score += 50;
      this.audio.playSfx("craft", { volume: 0.65, rate: 1.15 });
      if (this.supplies >= 2) {
        this.showAlert("2/2 Scraps ready \u2014 Press C to craft a Flour Pack!", 2.8);
      }
    } else if (kind === "baguette") {
      this.player.equipBaguette();
      this.score += 250;
      this.audio.playSfx("levelClear", { volume: 0.75 });
      this.vfx.spawnHealSparkle(this.player.x, this.player.y, this.player.z);
      this.showAlert("STALE BAGUETTE EQUIPPED! Left-Click or J to whack!", 3.8);
      this.updateTouchControls();
    }
  }
  tryCraftFlour() {
    if (this.supplies < 2) return;
    this.supplies -= 2;
    this.flourPacks++;
    this.score += 80;
    this.audio.playSfx("craft", { volume: 0.8 });
    this.vfx.spawnHealSparkle(this.player.x, this.player.y + 0.3, this.player.z);
    this.showAlert("Crafted +1 Flour Pack!", 2);
  }
  throwFlourPack() {
    if (this.flourPacks <= 0) {
      this.showAlert("Out of Flour Packs! Scavenge scraps & press C to craft.", 2);
      return;
    }
    this.flourPacks--;
    this.audio.playSfx("dodge", { volume: 0.6, rate: 1.3 });
    const fx = -Math.sin(this.player.yaw);
    const fz = -Math.cos(this.player.yaw);
    const mesh = cloneProp(this.assets, "FlourPack");
    mesh.scale.setScalar(0.8);
    mesh.position.set(this.player.x + fx * 0.6, this.player.y + 1.25, this.player.z + fz * 0.6);
    this.dynamicGroup.add(mesh);
    this.projectiles.push({
      mesh,
      vx: fx * 11.5,
      vy: 4.5,
      vz: fz * 11.5,
      life: 0
    });
  }
  detonateFlour(x, y, z) {
    this.audio.playSfx("flour", { volume: 0.9 });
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
  resolveBaguetteHit() {
    const fx = -Math.sin(this.player.yaw);
    const fz = -Math.cos(this.player.yaw);
    let hits = 0;
    for (const en of this.enemies) {
      if (!en.alive) continue;
      const dx = en.x - this.player.x;
      const dz = en.z - this.player.z;
      const dist = Math.hypot(dx, dz);
      if (dist <= 2.9) {
        const dot = (dx * fx + dz * fz) / Math.max(dist, 1e-3);
        if (dot > -0.15) {
          const kx = dx / Math.max(dist, 0.1) * 9.5;
          const kz = dz / Math.max(dist, 0.1) * 9.5;
          const defeated = en.takeDamage(28, kx, kz);
          this.vfx.spawnBaguetteImpact(en.x, en.y, en.z);
          hits++;
          if (defeated) {
            this.score += 150;
            this.audio.playSfx(en.kind === "rat" ? "rat" : "groan", { volume: 0.75 });
          }
        }
      }
    }
    if (hits > 0) {
      this.audio.playSfx("hit", { volume: 0.95, jitter: 0.08 });
      this.hitStopTimer = 0.055;
      this.shakeTimer = 0.2;
      this.shakeMag = 0.28;
      navigator.vibrate?.(20);
    }
  }
  damagePlayer(dmg) {
    if (this.player.invulnTimer > 0 || this.screen !== "playing") return;
    this.player.hp = Math.max(0, this.player.hp - dmg);
    this.player.invulnTimer = 0.95;
    this.shakeTimer = 0.22;
    this.shakeMag = 0.32;
    this.audio.playSfx("hurt", { volume: 0.85 });
    navigator.vibrate?.(25);
    if (this.player.hp <= 0) {
      this.screen = "gameover";
      this.audio.playSfx("gameover", { volume: 0.8 });
      this.updateTouchControls();
      this.syncHud();
    }
  }
  stepSimulation(dt) {
    this.simTime += dt;
    for (const u of this.level.waterUniforms) {
      u.value = this.simTime;
    }
    if (this.level.exitBeacon) {
      this.level.exitBeacon.scale.setScalar(1 + Math.sin(this.simTime * 3.5) * 0.07);
    }
    if (this.level.doctorRoot) {
      const armR = this.level.doctorRoot.getObjectByName("ArmR");
      if (armR) armR.rotation.z = Math.sin(this.simTime * 6) * 0.35;
    }
    for (const p of this.pickups) {
      if (p.collected) continue;
      p.root.rotation.y += dt * 1.8;
      p.root.position.y = p.def.y + Math.sin(this.simTime * 3.2 + p.def.z) * 0.12;
    }
    if (this.screen !== "playing") {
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
      if (this.alertTimer === 0) this.alertText = "";
    }
    if (this.shakeTimer > 0) {
      this.shakeTimer = Math.max(0, this.shakeTimer - dt);
    }
    const { mx, mz } = this.getMovementInput();
    if (this.dodgeQueued) {
      this.dodgeQueued = false;
      if (this.player.triggerDodge(mx, mz)) {
        this.audio.playSfx("dodge", { volume: 0.75 });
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
        this.audio.playSfx("swing", { volume: 0.75, jitter: 0.08 });
      }
    }
    if (this.fetchQueued) {
      this.fetchQueued = false;
      const target = this.findNearestFetchablePickup();
      if (target) {
        this.dog.sendToFetch(target);
        this.audio.playSfx("bark", { volume: 0.85 });
        this.showAlert("Biscuit is on it! Good boy!", 1.8);
      } else {
        this.dog.barkHop = 0.22;
        this.audio.playSfx("bark", { volume: 0.7, rate: 1.08 });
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
      () => this.audio.playSfx("step", { volume: 0.32, jitter: 0.12, minGapMs: 180 }),
      () => this.audio.playSfx("jump", { volume: 0.65 })
    );
    if (this.player.swingTimer > 0 && this.player.swingTimer < 0.18 && !this.player.swingHitApplied) {
      this.player.swingHitApplied = true;
      this.resolveBaguetteHit();
    }
    for (const h of this.level.hazards) {
      if (this.player.x > h.minX && this.player.x < h.maxX && this.player.y < h.maxY && this.player.z > h.minZ && this.player.z < h.maxZ) {
        this.player.x = this.player.x < 0 ? -3.4 : 3.4;
        this.player.y = 0.6;
        this.player.vy = 2;
        this.damagePlayer(10);
        this.showAlert("Watch the sewer canal! Send Biscuit across gaps!", 2.2);
      }
    }
    for (const p of this.pickups) {
      if (p.collected || p.def.dogFetchOnly) continue;
      const d = Math.hypot(p.def.x - this.player.x, p.def.z - this.player.z);
      if (d < 1.35 && Math.abs(p.def.y - (this.player.y + 0.5)) < 1.5) {
        p.collected = true;
        p.root.visible = false;
        this.applyPickupReward(p.def.kind);
      }
    }
    this.dog.update(dt, this.player.x, this.player.y, this.player.z, (kind) => {
      this.audio.playSfx("bark", { volume: 0.75, rate: 1.12 });
      this.applyPickupReward(kind);
    });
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
    for (const en of this.enemies) {
      en.update(dt, this.player.x, this.player.z, this.level.colliders, (dmg) => {
        this.damagePlayer(dmg);
      });
    }
    this.vfx.update(dt);
    const distGoal = Math.hypot(
      this.player.x - this.level.goal.x,
      this.player.z - this.level.goal.z
    );
    if (distGoal <= this.level.goal.radius) {
      if (this.currentLevelNum === 1) {
        this.score += 500;
        this.screen = "transition";
        this.audio.playSfx("levelClear", { volume: 0.85 });
        this.updateTouchControls();
        this.syncHud();
      } else {
        this.score += 1e3;
        this.screen = "victory";
        this.audio.playSfx("victory", { volume: 0.9 });
        this.updateTouchControls();
        this.syncHud();
      }
    }
  }
  updateCamera(dt) {
    const targetPos = new THREE5.Vector3();
    const targetLook = new THREE5.Vector3();
    if (this.screen === "title") {
      const a = Math.sin(this.simTime * 0.45) * 0.35;
      targetPos.set(this.player.x + Math.sin(a) * 4.5, this.player.y + 3.4, this.player.z + 6.4);
      targetLook.set(this.player.x, this.player.y + 1.2, this.player.z - 8);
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
    this.sunLight.position.set(this.player.x + 14, this.player.y + 24, this.player.z + 12);
    this.sunLight.target.position.set(this.player.x, this.player.y, this.player.z - 4);
    this.sunLight.target.updateMatrixWorld();
  }
  syncHud() {
    let prompt = "";
    if (this.screen === "playing") {
      const fetchable = this.findNearestFetchablePickup();
      if (fetchable) {
        prompt = fetchable.def.fetchHint ?? "Press [E] \u2014 Send Biscuit to fetch!";
      } else if (this.supplies >= 2) {
        prompt = "Press [C] \u2014 Craft a Flour Pack from Scraps!";
      } else if (this.currentLevelNum === 2 && !this.player.hasBaguette) {
        prompt = "Walk up to the Bistro Table to grab the Stale Baguette!";
      }
    }
    this.hud.update({
      screen: this.screen,
      level: this.currentLevelNum,
      levelName: this.level?.name ?? "LVL 1: PARIS SEWERS",
      objective: this.currentLevelNum === 2 && this.player?.hasBaguette ? "Deliver the Cure Vial to the Doctor!" : this.level?.objectiveText ?? "",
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
      canCraft: this.supplies >= 2
    });
  }
  loop(now) {
    if (this.disposed) return;
    requestAnimationFrame((t) => this.loop(t));
    const dt = Math.min(0.05, Math.max(0, (now - this.lastRafTime) / 1e3));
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
  getStateSnapshot() {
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
      dogState: this.dog?.state ?? "follow",
      player: {
        x: Number((this.player?.x ?? 0).toFixed(2)),
        y: Number((this.player?.y ?? 0).toFixed(2)),
        z: Number((this.player?.z ?? 0).toFixed(2))
      }
    };
  }
  exposeWindowHandle() {
    window.game = {
      get state() {
        return game.getStateSnapshot();
      },
      sim: (seconds) => {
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
      startLevel: (lvl) => {
        this.screen = "playing";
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
      }
    };
  }
};
var game = new BaguetteAndBarkGame();
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiLi4vc3JjL21haW4udHMiLCAiLi4vLi4vb3B0L3BpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybS50cyIsICIuLi8uLi9vcHQvcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvLnRzIiwgIi4uL3NyYy9hdWRpby50cyIsICIuLi9zcmMvZW50aXRpZXMudHMiLCAiLi4vc3JjL21vZGVscy50cyIsICIuLi9zcmMvaHVkLnRzIiwgIi4uL3NyYy9sZXZlbHMudHMiLCAiLi4vc3JjL3NoYWRlcldhcm11cC50cyJdLAogICJzb3VyY2VzQ29udGVudCI6IFsiaW1wb3J0ICogYXMgVEhSRUUgZnJvbSAndGhyZWUnO1xuaW1wb3J0IHsgc2V0VG91Y2hDb250cm9scyB9IGZyb20gJ0BwaWxsb3dmb3J0L3dlYi1raXQvcGxhdGZvcm0nO1xuaW1wb3J0IHsgR2FtZUF1ZGlvIH0gZnJvbSAnLi9hdWRpbyc7XG5pbXBvcnQge1xuICBjcmVhdGVQaWNrdXBJbnN0YW5jZSxcbiAgRG9nRW50aXR5LFxuICBFbmVteUVudGl0eSxcbiAgUGxheWVyRW50aXR5LFxuICBWZnhTeXN0ZW0sXG4gIHR5cGUgRmxvdXJQcm9qZWN0aWxlLFxuICB0eXBlIFBpY2t1cEluc3RhbmNlLFxufSBmcm9tICcuL2VudGl0aWVzJztcbmltcG9ydCB7IEh1ZENvbnRyb2xsZXIgfSBmcm9tICcuL2h1ZCc7XG5pbXBvcnQgeyBidWlsZExldmVsMSwgYnVpbGRMZXZlbDIgfSBmcm9tICcuL2xldmVscyc7XG5pbXBvcnQgeyBjbG9uZVByb3AsIGxvYWRBbGxBc3NldHMsIHR5cGUgTG9hZGVkQXNzZXRzIH0gZnJvbSAnLi9tb2RlbHMnO1xuaW1wb3J0IHsgd2FybXVwU2hhZGVycyB9IGZyb20gJy4vc2hhZGVyV2FybXVwJztcbmltcG9ydCB0eXBlIHsgR2FtZVNjcmVlbiwgR2FtZVN0YXRlU25hcHNob3QsIExldmVsQ29uZmlnLCBQaWNrdXBLaW5kIH0gZnJvbSAnLi90eXBlcyc7XG5cbmNsYXNzIEJhZ3VldHRlQW5kQmFya0dhbWUge1xuICBwcml2YXRlIGNhbnZhczogSFRNTENhbnZhc0VsZW1lbnQ7XG4gIHByaXZhdGUgcmVuZGVyZXI6IFRIUkVFLldlYkdMUmVuZGVyZXI7XG4gIHByaXZhdGUgc2NlbmUgPSBuZXcgVEhSRUUuU2NlbmUoKTtcbiAgcHJpdmF0ZSBjYW1lcmE6IFRIUkVFLlBlcnNwZWN0aXZlQ2FtZXJhO1xuXG4gIHByaXZhdGUgc3VuTGlnaHQ6IFRIUkVFLkRpcmVjdGlvbmFsTGlnaHQ7XG4gIHByaXZhdGUgcmltTGlnaHQ6IFRIUkVFLkRpcmVjdGlvbmFsTGlnaHQ7XG4gIHByaXZhdGUgaGVtaUxpZ2h0OiBUSFJFRS5IZW1pc3BoZXJlTGlnaHQ7XG4gIHByaXZhdGUgZm9nID0gbmV3IFRIUkVFLkZvZ0V4cDIoJyMxZDMyMzgnLCAwLjAxNyk7XG5cbiAgcHJpdmF0ZSBhc3NldHMhOiBMb2FkZWRBc3NldHM7XG4gIHByaXZhdGUgYXVkaW8gPSBuZXcgR2FtZUF1ZGlvKCk7XG4gIHByaXZhdGUgaHVkOiBIdWRDb250cm9sbGVyO1xuICBwcml2YXRlIHZmeCA9IG5ldyBWZnhTeXN0ZW0oKTtcblxuICBwcml2YXRlIHBsYXllciE6IFBsYXllckVudGl0eTtcbiAgcHJpdmF0ZSBkb2chOiBEb2dFbnRpdHk7XG4gIHByaXZhdGUgbGV2ZWwhOiBMZXZlbENvbmZpZztcbiAgcHJpdmF0ZSBlbmVtaWVzOiBFbmVteUVudGl0eVtdID0gW107XG4gIHByaXZhdGUgcGlja3VwczogUGlja3VwSW5zdGFuY2VbXSA9IFtdO1xuICBwcml2YXRlIHByb2plY3RpbGVzOiBGbG91clByb2plY3RpbGVbXSA9IFtdO1xuICBwcml2YXRlIGR5bmFtaWNHcm91cCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuXG4gIHByaXZhdGUgc2NyZWVuOiBHYW1lU2NyZWVuID0gJ3RpdGxlJztcbiAgcHJpdmF0ZSBjdXJyZW50TGV2ZWxOdW06IDEgfCAyID0gMTtcbiAgcHJpdmF0ZSBzY29yZSA9IDA7XG4gIHByaXZhdGUgZmxvdXJQYWNrcyA9IDI7XG4gIHByaXZhdGUgc3VwcGxpZXMgPSAwO1xuICBwcml2YXRlIGNyb2lzc2FudHNDb2xsZWN0ZWQgPSAwO1xuICBwcml2YXRlIGFsZXJ0VGV4dCA9ICcnO1xuICBwcml2YXRlIGFsZXJ0VGltZXIgPSAwO1xuICBwcml2YXRlIGhpdFN0b3BUaW1lciA9IDA7XG4gIHByaXZhdGUgc2hha2VUaW1lciA9IDA7XG4gIHByaXZhdGUgc2hha2VNYWcgPSAwO1xuICBwcml2YXRlIHNpcmVuVHJpZ2dlcmVkID0gZmFsc2U7XG4gIHByaXZhdGUgZWxhcHNlZEluTGV2ZWwgPSAwO1xuICBwcml2YXRlIHNpbVRpbWUgPSAwO1xuICBwcml2YXRlIGFjY3VtdWxhdG9yID0gMDtcbiAgcHJpdmF0ZSBsYXN0UmFmVGltZSA9IDA7XG4gIHByaXZhdGUgZGlzcG9zZWQgPSBmYWxzZTtcblxuICBwcml2YXRlIGtleXMgPSBuZXcgU2V0PHN0cmluZz4oKTtcbiAgcHJpdmF0ZSBqdW1wUXVldWVkID0gZmFsc2U7XG4gIHByaXZhdGUgZG9kZ2VRdWV1ZWQgPSBmYWxzZTtcbiAgcHJpdmF0ZSBmZXRjaFF1ZXVlZCA9IGZhbHNlO1xuICBwcml2YXRlIGZsb3VyUXVldWVkID0gZmFsc2U7XG4gIHByaXZhdGUgc3dpbmdRdWV1ZWQgPSBmYWxzZTtcbiAgcHJpdmF0ZSBjcmFmdFF1ZXVlZCA9IGZhbHNlO1xuXG4gIHByaXZhdGUgY2FtUG9zID0gbmV3IFRIUkVFLlZlY3RvcjMoMCwgNi4yLCA5LjUpO1xuICBwcml2YXRlIGNhbUxvb2sgPSBuZXcgVEhSRUUuVmVjdG9yMygwLCAxLjUsIC02KTtcblxuICBjb25zdHJ1Y3RvcigpIHtcbiAgICB0aGlzLmNhbnZhcyA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnYW1lLWNhbnZhcycpIGFzIEhUTUxDYW52YXNFbGVtZW50O1xuICAgIHRoaXMucmVuZGVyZXIgPSBuZXcgVEhSRUUuV2ViR0xSZW5kZXJlcih7XG4gICAgICBjYW52YXM6IHRoaXMuY2FudmFzLFxuICAgICAgYW50aWFsaWFzOiB0cnVlLFxuICAgICAgcG93ZXJQcmVmZXJlbmNlOiAnaGlnaC1wZXJmb3JtYW5jZScsXG4gICAgfSk7XG4gICAgdGhpcy5yZW5kZXJlci5zZXRQaXhlbFJhdGlvKE1hdGgubWluKHdpbmRvdy5kZXZpY2VQaXhlbFJhdGlvIHx8IDEsIDIpKTtcbiAgICB0aGlzLnJlbmRlcmVyLnNldFNpemUod2luZG93LmlubmVyV2lkdGgsIHdpbmRvdy5pbm5lckhlaWdodCwgZmFsc2UpO1xuICAgIHRoaXMucmVuZGVyZXIub3V0cHV0Q29sb3JTcGFjZSA9IFRIUkVFLlNSR0JDb2xvclNwYWNlO1xuICAgIHRoaXMucmVuZGVyZXIudG9uZU1hcHBpbmcgPSBUSFJFRS5BZ1hUb25lTWFwcGluZztcbiAgICB0aGlzLnJlbmRlcmVyLnRvbmVNYXBwaW5nRXhwb3N1cmUgPSAxLjA4O1xuICAgIHRoaXMucmVuZGVyZXIuc2hhZG93TWFwLmVuYWJsZWQgPSB0cnVlO1xuICAgIHRoaXMucmVuZGVyZXIuc2hhZG93TWFwLnR5cGUgPSBUSFJFRS5QQ0ZTaGFkb3dNYXA7XG5cbiAgICB0aGlzLmNhbWVyYSA9IG5ldyBUSFJFRS5QZXJzcGVjdGl2ZUNhbWVyYSg1Niwgd2luZG93LmlubmVyV2lkdGggLyB3aW5kb3cuaW5uZXJIZWlnaHQsIDAuMiwgMjYwKTtcbiAgICB0aGlzLnNjZW5lLmZvZyA9IHRoaXMuZm9nO1xuXG4gICAgLy8gQ29uc3RhbnQgMy1wb2ludCB3b3JsZCBsaWdodCByaWcgKG5ldmVyIGFkZGVkL3JlbW92ZWQgbWlkLWdhbWVwbGF5IHRvIHByZXZlbnQgc2hhZGVyIHJlY29tcGlsZXMpXG4gICAgdGhpcy5oZW1pTGlnaHQgPSBuZXcgVEhSRUUuSGVtaXNwaGVyZUxpZ2h0KDB4YmJlMGY1LCAweDNiNDg0NiwgMS4yNSk7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5oZW1pTGlnaHQpO1xuXG4gICAgdGhpcy5zdW5MaWdodCA9IG5ldyBUSFJFRS5EaXJlY3Rpb25hbExpZ2h0KDB4ZmZlMWI1LCAyLjM1KTtcbiAgICB0aGlzLnN1bkxpZ2h0LnBvc2l0aW9uLnNldCgxNCwgMjQsIDE0KTtcbiAgICB0aGlzLnN1bkxpZ2h0LmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgIHRoaXMuc3VuTGlnaHQuc2hhZG93Lm1hcFNpemUuc2V0KDEwMjQsIDEwMjQpO1xuICAgIHRoaXMuc3VuTGlnaHQuc2hhZG93LmNhbWVyYS5uZWFyID0gMjtcbiAgICB0aGlzLnN1bkxpZ2h0LnNoYWRvdy5jYW1lcmEuZmFyID0gNzA7XG4gICAgY29uc3QgcyA9IDIyO1xuICAgIHRoaXMuc3VuTGlnaHQuc2hhZG93LmNhbWVyYS5sZWZ0ID0gLXM7XG4gICAgdGhpcy5zdW5MaWdodC5zaGFkb3cuY2FtZXJhLnJpZ2h0ID0gcztcbiAgICB0aGlzLnN1bkxpZ2h0LnNoYWRvdy5jYW1lcmEudG9wID0gcztcbiAgICB0aGlzLnN1bkxpZ2h0LnNoYWRvdy5jYW1lcmEuYm90dG9tID0gLXM7XG4gICAgdGhpcy5zdW5MaWdodC5zaGFkb3cuYmlhcyA9IC0wLjAwMDU7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5zdW5MaWdodCk7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5zdW5MaWdodC50YXJnZXQpO1xuXG4gICAgdGhpcy5yaW1MaWdodCA9IG5ldyBUSFJFRS5EaXJlY3Rpb25hbExpZ2h0KDB4NmJkNGZmLCAwLjcyKTtcbiAgICB0aGlzLnJpbUxpZ2h0LnBvc2l0aW9uLnNldCgtMTQsIDEyLCAtMTYpO1xuICAgIHRoaXMuc2NlbmUuYWRkKHRoaXMucmltTGlnaHQpO1xuXG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5keW5hbWljR3JvdXApO1xuICAgIHRoaXMuc2NlbmUuYWRkKHRoaXMudmZ4Lmdyb3VwKTtcblxuICAgIHRoaXMuaHVkID0gbmV3IEh1ZENvbnRyb2xsZXIoe1xuICAgICAgb25TdGFydDogKCkgPT4gdGhpcy5zdGFydEdhbWUoKSxcbiAgICAgIG9uUmVzdW1lOiAoKSA9PiB0aGlzLnJlc3VtZUdhbWUoKSxcbiAgICAgIG9uUmVzdGFydDogKCkgPT4gdGhpcy5yZXN0YXJ0R2FtZSgpLFxuICAgICAgb25OZXh0TGV2ZWw6ICgpID0+IHRoaXMuZW50ZXJMZXZlbDIoKSxcbiAgICAgIG9uUGF1c2VUb2dnbGU6ICgpID0+IHRoaXMudG9nZ2xlUGF1c2UoKSxcbiAgICAgIG9uTXV0ZVRvZ2dsZTogKCkgPT4ge1xuICAgICAgICB0aGlzLmF1ZGlvLnRvZ2dsZU11dGUoKTtcbiAgICAgICAgdGhpcy5zeW5jSHVkKCk7XG4gICAgICB9LFxuICAgICAgb25DcmFmdENsaWNrOiAoKSA9PiB7XG4gICAgICAgIHRoaXMuY3JhZnRRdWV1ZWQgPSB0cnVlO1xuICAgICAgfSxcbiAgICB9KTtcblxuICAgIHRoaXMuYmluZEV2ZW50cygpO1xuICAgIHRoaXMuZXhwb3NlV2luZG93SGFuZGxlKCk7XG4gICAgdm9pZCB0aGlzLmJvb3QoKTtcbiAgfVxuXG4gIHByaXZhdGUgYXN5bmMgYm9vdCgpOiBQcm9taXNlPHZvaWQ+IHtcbiAgICBjb25zdCBbYXNzZXRzXSA9IGF3YWl0IFByb21pc2UuYWxsKFtcbiAgICAgIGxvYWRBbGxBc3NldHMoKSxcbiAgICAgIHRoaXMuYXVkaW8ucHJlbG9hZCgpLFxuICAgICAgZG9jdW1lbnQuZm9udHM/LnJlYWR5Py5jYXRjaCgoKSA9PiB1bmRlZmluZWQpLFxuICAgIF0pO1xuICAgIHRoaXMuYXNzZXRzID0gYXNzZXRzO1xuXG4gICAgdGhpcy5wbGF5ZXIgPSBuZXcgUGxheWVyRW50aXR5KGFzc2V0cyk7XG4gICAgdGhpcy5kb2cgPSBuZXcgRG9nRW50aXR5KGFzc2V0cyk7XG4gICAgdGhpcy5keW5hbWljR3JvdXAuYWRkKHRoaXMucGxheWVyLnJvb3QpO1xuICAgIHRoaXMuZHluYW1pY0dyb3VwLmFkZCh0aGlzLmRvZy5yb290KTtcblxuICAgIHRoaXMubG9hZExldmVsKDEsIGZhbHNlKTtcbiAgICB0aGlzLnVwZGF0ZUNhbWVyYSgxLjApO1xuXG4gICAgYXdhaXQgd2FybXVwU2hhZGVycyh7XG4gICAgICByZW5kZXJlcjogdGhpcy5yZW5kZXJlcixcbiAgICAgIHNjZW5lOiB0aGlzLnNjZW5lLFxuICAgICAgY2FtZXJhOiB0aGlzLmNhbWVyYSxcbiAgICAgIHRleHR1cmVzOiBbXG4gICAgICAgIGFzc2V0cy50ZXh0dXJlcy5zZXdlclN0b25lLFxuICAgICAgICBhc3NldHMudGV4dHVyZXMucGFyaXNDb2JibGUsXG4gICAgICAgIGFzc2V0cy50ZXh0dXJlcy5jYWZlUGxhc3RlcixcbiAgICAgIF0sXG4gICAgfSk7XG5cbiAgICB0aGlzLmh1ZC5zZXRSZWFkeSgpO1xuICAgIHRoaXMuc3luY0h1ZCgpO1xuICAgIHRoaXMubGFzdFJhZlRpbWUgPSBwZXJmb3JtYW5jZS5ub3coKTtcbiAgICByZXF1ZXN0QW5pbWF0aW9uRnJhbWUoKHQpID0+IHRoaXMubG9vcCh0KSk7XG4gIH1cblxuICBwcml2YXRlIGJpbmRFdmVudHMoKTogdm9pZCB7XG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ3Jlc2l6ZScsICgpID0+IHtcbiAgICAgIGlmICh0aGlzLmRpc3Bvc2VkKSByZXR1cm47XG4gICAgICBjb25zdCB3ID0gd2luZG93LmlubmVyV2lkdGg7XG4gICAgICBjb25zdCBoID0gd2luZG93LmlubmVySGVpZ2h0O1xuICAgICAgdGhpcy5jYW1lcmEuYXNwZWN0ID0gdyAvIE1hdGgubWF4KDEsIGgpO1xuICAgICAgdGhpcy5jYW1lcmEudXBkYXRlUHJvamVjdGlvbk1hdHJpeCgpO1xuICAgICAgdGhpcy5yZW5kZXJlci5zZXRTaXplKHcsIGgsIGZhbHNlKTtcbiAgICB9KTtcblxuICAgIHRoaXMuY2FudmFzLmFkZEV2ZW50TGlzdGVuZXIoJ3dlYmdsY29udGV4dGxvc3QnLCAoZSkgPT4ge1xuICAgICAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICAgIH0pO1xuXG4gICAgd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCAoZSkgPT4ge1xuICAgICAgY29uc3QgY29kZSA9IGUuY29kZTtcbiAgICAgIHRoaXMua2V5cy5hZGQoY29kZSk7XG4gICAgICBpZiAoY29kZSA9PT0gJ0tleVAnIHx8IGNvZGUgPT09ICdFc2NhcGUnKSB7XG4gICAgICAgIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB0aGlzLnBhdXNlR2FtZSgpO1xuICAgICAgICBlbHNlIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3BhdXNlZCcpIHRoaXMucmVzdW1lR2FtZSgpO1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICAgICAgaWYgKGNvZGUgPT09ICdTcGFjZScpIHtcbiAgICAgICAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICAgICAgICB0aGlzLmp1bXBRdWV1ZWQgPSB0cnVlO1xuICAgICAgfSBlbHNlIGlmIChjb2RlID09PSAnU2hpZnRMZWZ0JyB8fCBjb2RlID09PSAnU2hpZnRSaWdodCcpIHtcbiAgICAgICAgdGhpcy5kb2RnZVF1ZXVlZCA9IHRydWU7XG4gICAgICB9IGVsc2UgaWYgKGNvZGUgPT09ICdLZXlFJykge1xuICAgICAgICB0aGlzLmZldGNoUXVldWVkID0gdHJ1ZTtcbiAgICAgIH0gZWxzZSBpZiAoY29kZSA9PT0gJ0tleVEnIHx8IGNvZGUgPT09ICdLZXlGJykge1xuICAgICAgICB0aGlzLmZsb3VyUXVldWVkID0gdHJ1ZTtcbiAgICAgIH0gZWxzZSBpZiAoY29kZSA9PT0gJ0tleUonKSB7XG4gICAgICAgIHRoaXMuc3dpbmdRdWV1ZWQgPSB0cnVlO1xuICAgICAgfSBlbHNlIGlmIChjb2RlID09PSAnS2V5QycpIHtcbiAgICAgICAgdGhpcy5jcmFmdFF1ZXVlZCA9IHRydWU7XG4gICAgICB9XG4gICAgfSk7XG5cbiAgICB3aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcigna2V5dXAnLCAoZSkgPT4ge1xuICAgICAgdGhpcy5rZXlzLmRlbGV0ZShlLmNvZGUpO1xuICAgIH0pO1xuXG4gICAgdGhpcy5jYW52YXMuYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcmRvd24nLCAoZSkgPT4ge1xuICAgICAgdGhpcy5hdWRpby51bmxvY2tBbmRTdGFydEJnbSgpO1xuICAgICAgaWYgKHRoaXMuc2NyZWVuID09PSAncGxheWluZycgJiYgZS5idXR0b24gPT09IDApIHtcbiAgICAgICAgaWYgKHRoaXMucGxheWVyPy5oYXNCYWd1ZXR0ZSkge1xuICAgICAgICAgIHRoaXMuc3dpbmdRdWV1ZWQgPSB0cnVlO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfSk7XG4gIH1cblxuICBwcml2YXRlIHVwZGF0ZVRvdWNoQ29udHJvbHMoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuc2NyZWVuID09PSAncGxheWluZycpIHtcbiAgICAgIHNldFRvdWNoQ29udHJvbHMoe1xuICAgICAgICBkcGFkOiAnd2FzZCcsXG4gICAgICAgIGE6IHsgbGFiZWw6ICdKdW1wJywga2V5OiAnU3BhY2UnIH0sXG4gICAgICAgIGI6IHsgbGFiZWw6ICdEb2RnZScsIGtleTogJ1NoaWZ0TGVmdCcgfSxcbiAgICAgICAgeDogeyBsYWJlbDogJ0ZldGNoJywga2V5OiAnS2V5RScgfSxcbiAgICAgICAgeTogdGhpcy5wbGF5ZXI/Lmhhc0JhZ3VldHRlXG4gICAgICAgICAgPyB7IGxhYmVsOiAnV2hhY2snLCBrZXk6ICdLZXlKJyB9XG4gICAgICAgICAgOiB7IGxhYmVsOiAnRmxvdXInLCBrZXk6ICdLZXlRJyB9LFxuICAgICAgfSk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHNldFRvdWNoQ29udHJvbHMobnVsbCk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBzaG93QWxlcnQobXNnOiBzdHJpbmcsIGR1cmF0aW9uID0gNC4wKTogdm9pZCB7XG4gICAgdGhpcy5hbGVydFRleHQgPSBtc2c7XG4gICAgdGhpcy5hbGVydFRpbWVyID0gZHVyYXRpb247XG4gIH1cblxuICBwcml2YXRlIGxvYWRMZXZlbChudW06IDEgfCAyLCBrZWVwQmFndWV0dGU6IGJvb2xlYW4pOiB2b2lkIHtcbiAgICBpZiAodGhpcy5sZXZlbCkge1xuICAgICAgdGhpcy5zY2VuZS5yZW1vdmUodGhpcy5sZXZlbC5yb290KTtcbiAgICB9XG4gICAgZm9yIChjb25zdCBlIG9mIHRoaXMuZW5lbWllcykgdGhpcy5keW5hbWljR3JvdXAucmVtb3ZlKGUucm9vdCk7XG4gICAgZm9yIChjb25zdCBwIG9mIHRoaXMucGlja3VwcykgdGhpcy5keW5hbWljR3JvdXAucmVtb3ZlKHAucm9vdCk7XG4gICAgZm9yIChjb25zdCBwciBvZiB0aGlzLnByb2plY3RpbGVzKSB0aGlzLmR5bmFtaWNHcm91cC5yZW1vdmUocHIubWVzaCk7XG4gICAgdGhpcy5lbmVtaWVzID0gW107XG4gICAgdGhpcy5waWNrdXBzID0gW107XG4gICAgdGhpcy5wcm9qZWN0aWxlcyA9IFtdO1xuICAgIHRoaXMudmZ4LmNsZWFyKCk7XG5cbiAgICB0aGlzLmN1cnJlbnRMZXZlbE51bSA9IG51bTtcbiAgICB0aGlzLmxldmVsID0gbnVtID09PSAxID8gYnVpbGRMZXZlbDEodGhpcy5hc3NldHMpIDogYnVpbGRMZXZlbDIodGhpcy5hc3NldHMpO1xuICAgIHRoaXMuc2NlbmUuYWRkKHRoaXMubGV2ZWwucm9vdCk7XG5cbiAgICAvLyBBZGp1c3QgbGlnaHRpbmcgcGFsZXR0ZSAmIGZvZyBwZXIgbGV2ZWwgKGtlZXBpbmcgY29uc3RhbnQgbGlnaHQgY291bnQhKVxuICAgIGlmIChudW0gPT09IDEpIHtcbiAgICAgIHRoaXMuaGVtaUxpZ2h0LmNvbG9yLnNldEhleCgweGMyZTZmNSk7XG4gICAgICB0aGlzLmhlbWlMaWdodC5ncm91bmRDb2xvci5zZXRIZXgoMHg0MTVlNTkpO1xuICAgICAgdGhpcy5oZW1pTGlnaHQuaW50ZW5zaXR5ID0gMS42NTtcbiAgICAgIHRoaXMuc3VuTGlnaHQuY29sb3Iuc2V0SGV4KDB4ZmZkYTllKTtcbiAgICAgIHRoaXMuc3VuTGlnaHQuaW50ZW5zaXR5ID0gMi42NTtcbiAgICAgIHRoaXMucmltTGlnaHQuY29sb3Iuc2V0SGV4KDB4NWVmMmQyKTtcbiAgICAgIHRoaXMucmltTGlnaHQuaW50ZW5zaXR5ID0gMC45NTtcbiAgICAgIHRoaXMuZm9nLmNvbG9yLnNldEhleCgweDIxM2I0Mik7XG4gICAgICB0aGlzLmZvZy5kZW5zaXR5ID0gMC4wMTI1O1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLmhlbWlMaWdodC5jb2xvci5zZXRIZXgoMHhmZmUyYmUpO1xuICAgICAgdGhpcy5oZW1pTGlnaHQuZ3JvdW5kQ29sb3Iuc2V0SGV4KDB4NWE0NjU0KTtcbiAgICAgIHRoaXMuaGVtaUxpZ2h0LmludGVuc2l0eSA9IDEuNTU7XG4gICAgICB0aGlzLnN1bkxpZ2h0LmNvbG9yLnNldEhleCgweGZmYmE3NSk7XG4gICAgICB0aGlzLnN1bkxpZ2h0LmludGVuc2l0eSA9IDIuNzU7XG4gICAgICB0aGlzLnJpbUxpZ2h0LmNvbG9yLnNldEhleCgweDg4YjRmZik7XG4gICAgICB0aGlzLnJpbUxpZ2h0LmludGVuc2l0eSA9IDAuODU7XG4gICAgICB0aGlzLmZvZy5jb2xvci5zZXRIZXgoMHg1YzNmNDgpO1xuICAgICAgdGhpcy5mb2cuZGVuc2l0eSA9IDAuMDA4O1xuICAgIH1cblxuICAgIHRoaXMucGxheWVyLnJlc2V0KHRoaXMubGV2ZWwuc3Bhd24ueCwgdGhpcy5sZXZlbC5zcGF3bi55LCB0aGlzLmxldmVsLnNwYXduLnosIGtlZXBCYWd1ZXR0ZSk7XG4gICAgdGhpcy5kb2cucmVzZXQodGhpcy5sZXZlbC5zcGF3bi54ICsgMS40LCB0aGlzLmxldmVsLnNwYXduLnksIHRoaXMubGV2ZWwuc3Bhd24ueiArIDEuMCk7XG5cbiAgICBmb3IgKGNvbnN0IGRlZiBvZiB0aGlzLmxldmVsLnBpY2t1cHMpIHtcbiAgICAgIGNvbnN0IGluc3QgPSBjcmVhdGVQaWNrdXBJbnN0YW5jZSh0aGlzLmFzc2V0cywgZGVmKTtcbiAgICAgIHRoaXMucGlja3Vwcy5wdXNoKGluc3QpO1xuICAgICAgdGhpcy5keW5hbWljR3JvdXAuYWRkKGluc3Qucm9vdCk7XG4gICAgfVxuXG4gICAgZm9yIChjb25zdCBlZGVmIG9mIHRoaXMubGV2ZWwuZW5lbWllcykge1xuICAgICAgY29uc3QgZW4gPSBuZXcgRW5lbXlFbnRpdHkodGhpcy5hc3NldHMsIGVkZWYpO1xuICAgICAgdGhpcy5lbmVtaWVzLnB1c2goZW4pO1xuICAgICAgdGhpcy5keW5hbWljR3JvdXAuYWRkKGVuLnJvb3QpO1xuICAgIH1cblxuICAgIHRoaXMuZWxhcHNlZEluTGV2ZWwgPSAwO1xuICAgIHRoaXMuc2lyZW5UcmlnZ2VyZWQgPSBmYWxzZTtcbiAgICB0aGlzLmNhbVBvcy5zZXQodGhpcy5wbGF5ZXIueCwgdGhpcy5wbGF5ZXIueSArIDUuOCwgdGhpcy5wbGF5ZXIueiArIDguNSk7XG4gICAgdGhpcy5jYW1Mb29rLnNldCh0aGlzLnBsYXllci54LCB0aGlzLnBsYXllci55ICsgMS40LCB0aGlzLnBsYXllci56IC0gNi4wKTtcbiAgICB0aGlzLnVwZGF0ZVRvdWNoQ29udHJvbHMoKTtcbiAgfVxuXG4gIHByaXZhdGUgc3RhcnRHYW1lKCk6IHZvaWQge1xuICAgIHRoaXMuYXVkaW8udW5sb2NrQW5kU3RhcnRCZ20oKTtcbiAgICB0aGlzLnNjb3JlID0gMDtcbiAgICB0aGlzLmZsb3VyUGFja3MgPSAyO1xuICAgIHRoaXMuc3VwcGxpZXMgPSAwO1xuICAgIHRoaXMuY3JvaXNzYW50c0NvbGxlY3RlZCA9IDA7XG4gICAgdGhpcy5wbGF5ZXIuaHAgPSB0aGlzLnBsYXllci5tYXhIcDtcbiAgICB0aGlzLmxvYWRMZXZlbCgxLCBmYWxzZSk7XG4gICAgdGhpcy5zY3JlZW4gPSAncGxheWluZyc7XG4gICAgdGhpcy51cGRhdGVUb3VjaENvbnRyb2xzKCk7XG4gICAgdGhpcy5zaG93QWxlcnQoJ1NJUkVOIEFMRVJUOiBIb3JkZSBzdXJnaW5nIFx1MjAxNCByYWNlIHRvIHRoZSBjYWZlIHBpcGVzIScsIDQuMik7XG4gICAgdGhpcy5hdWRpby5wbGF5U2Z4KCdzaXJlbicsIHsgdm9sdW1lOiAwLjY1IH0pO1xuICAgIHRoaXMuc2lyZW5UcmlnZ2VyZWQgPSB0cnVlO1xuICAgIHRoaXMuc3luY0h1ZCgpO1xuICB9XG5cbiAgcHJpdmF0ZSByZXN0YXJ0R2FtZSgpOiB2b2lkIHtcbiAgICB0aGlzLnN0YXJ0R2FtZSgpO1xuICB9XG5cbiAgcHJpdmF0ZSBlbnRlckxldmVsMigpOiB2b2lkIHtcbiAgICB0aGlzLmF1ZGlvLnVubG9ja0FuZFN0YXJ0QmdtKCk7XG4gICAgdGhpcy5wbGF5ZXIuaHAgPSBNYXRoLm1pbih0aGlzLnBsYXllci5tYXhIcCwgdGhpcy5wbGF5ZXIuaHAgKyAyNSk7XG4gICAgdGhpcy5sb2FkTGV2ZWwoMiwgZmFsc2UpO1xuICAgIHRoaXMuc2NyZWVuID0gJ3BsYXlpbmcnO1xuICAgIHRoaXMudXBkYXRlVG91Y2hDb250cm9scygpO1xuICAgIHRoaXMuc2hvd0FsZXJ0KCdHcmFiIHRoZSBTdGFsZSBCYWd1ZXR0ZSBhaGVhZCAmIHJlYWNoIHRoZSBEb2N0b3IhJywgNC4wKTtcbiAgICB0aGlzLnN5bmNIdWQoKTtcbiAgfVxuXG4gIHByaXZhdGUgcGF1c2VHYW1lKCk6IHZvaWQge1xuICAgIGlmICh0aGlzLnNjcmVlbiAhPT0gJ3BsYXlpbmcnKSByZXR1cm47XG4gICAgdGhpcy5zY3JlZW4gPSAncGF1c2VkJztcbiAgICB0aGlzLnVwZGF0ZVRvdWNoQ29udHJvbHMoKTtcbiAgICB0aGlzLnN5bmNIdWQoKTtcbiAgfVxuXG4gIHByaXZhdGUgcmVzdW1lR2FtZSgpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwYXVzZWQnKSByZXR1cm47XG4gICAgdGhpcy5zY3JlZW4gPSAncGxheWluZyc7XG4gICAgdGhpcy51cGRhdGVUb3VjaENvbnRyb2xzKCk7XG4gICAgdGhpcy5zeW5jSHVkKCk7XG4gIH1cblxuICBwcml2YXRlIHRvZ2dsZVBhdXNlKCk6IHZvaWQge1xuICAgIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB0aGlzLnBhdXNlR2FtZSgpO1xuICAgIGVsc2UgaWYgKHRoaXMuc2NyZWVuID09PSAncGF1c2VkJykgdGhpcy5yZXN1bWVHYW1lKCk7XG4gIH1cblxuICBwcml2YXRlIGdldE1vdmVtZW50SW5wdXQoKTogeyBteDogbnVtYmVyOyBtejogbnVtYmVyIH0ge1xuICAgIGxldCBteCA9IDA7XG4gICAgbGV0IG16ID0gMDtcbiAgICBpZiAodGhpcy5rZXlzLmhhcygnS2V5VycpIHx8IHRoaXMua2V5cy5oYXMoJ0Fycm93VXAnKSkgbXogLT0gMTtcbiAgICBpZiAodGhpcy5rZXlzLmhhcygnS2V5UycpIHx8IHRoaXMua2V5cy5oYXMoJ0Fycm93RG93bicpKSBteiArPSAxO1xuICAgIGlmICh0aGlzLmtleXMuaGFzKCdLZXlBJykgfHwgdGhpcy5rZXlzLmhhcygnQXJyb3dMZWZ0JykpIG14IC09IDE7XG4gICAgaWYgKHRoaXMua2V5cy5oYXMoJ0tleUQnKSB8fCB0aGlzLmtleXMuaGFzKCdBcnJvd1JpZ2h0JykpIG14ICs9IDE7XG5cbiAgICAvLyBIYXJkd2FyZSBnYW1lcGFkIHN1cHBvcnRcbiAgICBjb25zdCBwYWRzID0gbmF2aWdhdG9yLmdldEdhbWVwYWRzID8gbmF2aWdhdG9yLmdldEdhbWVwYWRzKCkgOiBbXTtcbiAgICBjb25zdCBwYWQgPSBwYWRzPy5bMF07XG4gICAgaWYgKHBhZCkge1xuICAgICAgaWYgKE1hdGguYWJzKHBhZC5heGVzWzBdKSA+IDAuMikgbXggKz0gcGFkLmF4ZXNbMF07XG4gICAgICBpZiAoTWF0aC5hYnMocGFkLmF4ZXNbMV0pID4gMC4yKSBteiArPSBwYWQuYXhlc1sxXTtcbiAgICAgIGlmIChwYWQuYnV0dG9uc1swXT8ucHJlc3NlZCkgdGhpcy5qdW1wUXVldWVkID0gdHJ1ZTtcbiAgICAgIGlmIChwYWQuYnV0dG9uc1sxXT8ucHJlc3NlZCkgdGhpcy5kb2RnZVF1ZXVlZCA9IHRydWU7XG4gICAgICBpZiAocGFkLmJ1dHRvbnNbMl0/LnByZXNzZWQpIHRoaXMuZmV0Y2hRdWV1ZWQgPSB0cnVlO1xuICAgICAgaWYgKHBhZC5idXR0b25zWzNdPy5wcmVzc2VkKSB0aGlzLmZsb3VyUXVldWVkID0gdHJ1ZTtcbiAgICAgIGlmIChwYWQuYnV0dG9uc1s1XT8ucHJlc3NlZCB8fCBwYWQuYnV0dG9uc1s3XT8ucHJlc3NlZCkgdGhpcy5zd2luZ1F1ZXVlZCA9IHRydWU7XG4gICAgfVxuICAgIHJldHVybiB7IG14LCBteiB9O1xuICB9XG5cbiAgcHJpdmF0ZSBmaW5kTmVhcmVzdEZldGNoYWJsZVBpY2t1cCgpOiBQaWNrdXBJbnN0YW5jZSB8IG51bGwge1xuICAgIGlmICh0aGlzLmRvZy5zdGF0ZSAhPT0gJ2ZvbGxvdycpIHJldHVybiBudWxsO1xuICAgIGxldCBiZXN0OiBQaWNrdXBJbnN0YW5jZSB8IG51bGwgPSBudWxsO1xuICAgIGxldCBiZXN0RGlzdCA9IDExLjU7XG4gICAgZm9yIChjb25zdCBwIG9mIHRoaXMucGlja3Vwcykge1xuICAgICAgaWYgKHAuY29sbGVjdGVkIHx8IHAuYmVpbmdGZXRjaGVkIHx8ICFwLmRlZi5kb2dGZXRjaE9ubHkpIGNvbnRpbnVlO1xuICAgICAgY29uc3QgZCA9IE1hdGguaHlwb3QocC5kZWYueCAtIHRoaXMucGxheWVyLngsIHAuZGVmLnogLSB0aGlzLnBsYXllci56KTtcbiAgICAgIGlmIChkIDwgYmVzdERpc3QpIHtcbiAgICAgICAgYmVzdERpc3QgPSBkO1xuICAgICAgICBiZXN0ID0gcDtcbiAgICAgIH1cbiAgICB9XG4gICAgcmV0dXJuIGJlc3Q7XG4gIH1cblxuICBwcml2YXRlIGFwcGx5UGlja3VwUmV3YXJkKGtpbmQ6IFBpY2t1cEtpbmQpOiB2b2lkIHtcbiAgICBpZiAoa2luZCA9PT0gJ2Nyb2lzc2FudCcpIHtcbiAgICAgIHRoaXMucGxheWVyLmhwID0gTWF0aC5taW4odGhpcy5wbGF5ZXIubWF4SHAsIHRoaXMucGxheWVyLmhwICsgMjUpO1xuICAgICAgdGhpcy5jcm9pc3NhbnRzQ29sbGVjdGVkKys7XG4gICAgICB0aGlzLnNjb3JlICs9IDEwMDtcbiAgICAgIHRoaXMuYXVkaW8ucGxheVNmeCgnY3JvaXNzYW50JywgeyB2b2x1bWU6IDAuOCB9KTtcbiAgICAgIHRoaXMudmZ4LnNwYXduSGVhbFNwYXJrbGUodGhpcy5wbGF5ZXIueCwgdGhpcy5wbGF5ZXIueSwgdGhpcy5wbGF5ZXIueik7XG4gICAgICB0aGlzLnNob3dBbGVydCgnKzI1IEhQIFx1MjAxNCBGcmVzaCBQYXJpc2lhbiBDcm9pc3NhbnQhJywgMi4yKTtcbiAgICB9IGVsc2UgaWYgKGtpbmQgPT09ICdmbG91cicpIHtcbiAgICAgIHRoaXMuZmxvdXJQYWNrcysrO1xuICAgICAgdGhpcy5zY29yZSArPSA3NTtcbiAgICAgIHRoaXMuYXVkaW8ucGxheVNmeCgnY3JhZnQnLCB7IHZvbHVtZTogMC43IH0pO1xuICAgICAgdGhpcy5zaG93QWxlcnQoJysxIEZsb3VyIFBhY2sgXHUyMDE0IFByZXNzIFEvRiB0byBibGluZCBlbmVtaWVzIScsIDIuNSk7XG4gICAgfSBlbHNlIGlmIChraW5kID09PSAnc3VwcGx5Jykge1xuICAgICAgdGhpcy5zdXBwbGllcysrO1xuICAgICAgdGhpcy5zY29yZSArPSA1MDtcbiAgICAgIHRoaXMuYXVkaW8ucGxheVNmeCgnY3JhZnQnLCB7IHZvbHVtZTogMC42NSwgcmF0ZTogMS4xNSB9KTtcbiAgICAgIGlmICh0aGlzLnN1cHBsaWVzID49IDIpIHtcbiAgICAgICAgdGhpcy5zaG93QWxlcnQoJzIvMiBTY3JhcHMgcmVhZHkgXHUyMDE0IFByZXNzIEMgdG8gY3JhZnQgYSBGbG91ciBQYWNrIScsIDIuOCk7XG4gICAgICB9XG4gICAgfSBlbHNlIGlmIChraW5kID09PSAnYmFndWV0dGUnKSB7XG4gICAgICB0aGlzLnBsYXllci5lcXVpcEJhZ3VldHRlKCk7XG4gICAgICB0aGlzLnNjb3JlICs9IDI1MDtcbiAgICAgIHRoaXMuYXVkaW8ucGxheVNmeCgnbGV2ZWxDbGVhcicsIHsgdm9sdW1lOiAwLjc1IH0pO1xuICAgICAgdGhpcy52Znguc3Bhd25IZWFsU3BhcmtsZSh0aGlzLnBsYXllci54LCB0aGlzLnBsYXllci55LCB0aGlzLnBsYXllci56KTtcbiAgICAgIHRoaXMuc2hvd0FsZXJ0KCdTVEFMRSBCQUdVRVRURSBFUVVJUFBFRCEgTGVmdC1DbGljayBvciBKIHRvIHdoYWNrIScsIDMuOCk7XG4gICAgICB0aGlzLnVwZGF0ZVRvdWNoQ29udHJvbHMoKTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIHRyeUNyYWZ0RmxvdXIoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuc3VwcGxpZXMgPCAyKSByZXR1cm47XG4gICAgdGhpcy5zdXBwbGllcyAtPSAyO1xuICAgIHRoaXMuZmxvdXJQYWNrcysrO1xuICAgIHRoaXMuc2NvcmUgKz0gODA7XG4gICAgdGhpcy5hdWRpby5wbGF5U2Z4KCdjcmFmdCcsIHsgdm9sdW1lOiAwLjggfSk7XG4gICAgdGhpcy52Znguc3Bhd25IZWFsU3BhcmtsZSh0aGlzLnBsYXllci54LCB0aGlzLnBsYXllci55ICsgMC4zLCB0aGlzLnBsYXllci56KTtcbiAgICB0aGlzLnNob3dBbGVydCgnQ3JhZnRlZCArMSBGbG91ciBQYWNrIScsIDIuMCk7XG4gIH1cblxuICBwcml2YXRlIHRocm93RmxvdXJQYWNrKCk6IHZvaWQge1xuICAgIGlmICh0aGlzLmZsb3VyUGFja3MgPD0gMCkge1xuICAgICAgdGhpcy5zaG93QWxlcnQoJ091dCBvZiBGbG91ciBQYWNrcyEgU2NhdmVuZ2Ugc2NyYXBzICYgcHJlc3MgQyB0byBjcmFmdC4nLCAyLjApO1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICB0aGlzLmZsb3VyUGFja3MtLTtcbiAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ2RvZGdlJywgeyB2b2x1bWU6IDAuNiwgcmF0ZTogMS4zIH0pO1xuICAgIGNvbnN0IGZ4ID0gLU1hdGguc2luKHRoaXMucGxheWVyLnlhdyk7XG4gICAgY29uc3QgZnogPSAtTWF0aC5jb3ModGhpcy5wbGF5ZXIueWF3KTtcbiAgICBjb25zdCBtZXNoID0gY2xvbmVQcm9wKHRoaXMuYXNzZXRzLCAnRmxvdXJQYWNrJyk7XG4gICAgbWVzaC5zY2FsZS5zZXRTY2FsYXIoMC44KTtcbiAgICBtZXNoLnBvc2l0aW9uLnNldCh0aGlzLnBsYXllci54ICsgZnggKiAwLjYsIHRoaXMucGxheWVyLnkgKyAxLjI1LCB0aGlzLnBsYXllci56ICsgZnogKiAwLjYpO1xuICAgIHRoaXMuZHluYW1pY0dyb3VwLmFkZChtZXNoKTtcbiAgICB0aGlzLnByb2plY3RpbGVzLnB1c2goe1xuICAgICAgbWVzaCxcbiAgICAgIHZ4OiBmeCAqIDExLjUsXG4gICAgICB2eTogNC41LFxuICAgICAgdno6IGZ6ICogMTEuNSxcbiAgICAgIGxpZmU6IDAsXG4gICAgfSk7XG4gIH1cblxuICBwcml2YXRlIGRldG9uYXRlRmxvdXIoeDogbnVtYmVyLCB5OiBudW1iZXIsIHo6IG51bWJlcik6IHZvaWQge1xuICAgIHRoaXMuYXVkaW8ucGxheVNmeCgnZmxvdXInLCB7IHZvbHVtZTogMC45IH0pO1xuICAgIHRoaXMudmZ4LnNwYXduRmxvdXJCdXJzdCh4LCB5LCB6KTtcbiAgICBsZXQgYmxpbmRlZENvdW50ID0gMDtcbiAgICBmb3IgKGNvbnN0IGVuIG9mIHRoaXMuZW5lbWllcykge1xuICAgICAgaWYgKCFlbi5hbGl2ZSkgY29udGludWU7XG4gICAgICBjb25zdCBkID0gTWF0aC5oeXBvdChlbi54IC0geCwgZW4ueiAtIHopO1xuICAgICAgaWYgKGQgPD0gNS40KSB7XG4gICAgICAgIGVuLmFwcGx5QmxpbmQoNS4yKTtcbiAgICAgICAgYmxpbmRlZENvdW50Kys7XG4gICAgICB9XG4gICAgfVxuICAgIGlmIChibGluZGVkQ291bnQgPiAwKSB7XG4gICAgICB0aGlzLnNjb3JlICs9IGJsaW5kZWRDb3VudCAqIDYwO1xuICAgICAgdGhpcy5zaG93QWxlcnQoYEJsaW5kZWQgJHtibGluZGVkQ291bnR9IGluZmVjdGVkIHdpdGggRmxvdXIgU21va2UhYCwgMi4yKTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIHJlc29sdmVCYWd1ZXR0ZUhpdCgpOiB2b2lkIHtcbiAgICBjb25zdCBmeCA9IC1NYXRoLnNpbih0aGlzLnBsYXllci55YXcpO1xuICAgIGNvbnN0IGZ6ID0gLU1hdGguY29zKHRoaXMucGxheWVyLnlhdyk7XG4gICAgbGV0IGhpdHMgPSAwO1xuICAgIGZvciAoY29uc3QgZW4gb2YgdGhpcy5lbmVtaWVzKSB7XG4gICAgICBpZiAoIWVuLmFsaXZlKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IGR4ID0gZW4ueCAtIHRoaXMucGxheWVyLng7XG4gICAgICBjb25zdCBkeiA9IGVuLnogLSB0aGlzLnBsYXllci56O1xuICAgICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QoZHgsIGR6KTtcbiAgICAgIGlmIChkaXN0IDw9IDIuOSkge1xuICAgICAgICBjb25zdCBkb3QgPSAoZHggKiBmeCArIGR6ICogZnopIC8gTWF0aC5tYXgoZGlzdCwgMC4wMDEpO1xuICAgICAgICBpZiAoZG90ID4gLTAuMTUpIHtcbiAgICAgICAgICBjb25zdCBreCA9IChkeCAvIE1hdGgubWF4KGRpc3QsIDAuMSkpICogOS41O1xuICAgICAgICAgIGNvbnN0IGt6ID0gKGR6IC8gTWF0aC5tYXgoZGlzdCwgMC4xKSkgKiA5LjU7XG4gICAgICAgICAgY29uc3QgZGVmZWF0ZWQgPSBlbi50YWtlRGFtYWdlKDI4LCBreCwga3opO1xuICAgICAgICAgIHRoaXMudmZ4LnNwYXduQmFndWV0dGVJbXBhY3QoZW4ueCwgZW4ueSwgZW4ueik7XG4gICAgICAgICAgaGl0cysrO1xuICAgICAgICAgIGlmIChkZWZlYXRlZCkge1xuICAgICAgICAgICAgdGhpcy5zY29yZSArPSAxNTA7XG4gICAgICAgICAgICB0aGlzLmF1ZGlvLnBsYXlTZngoZW4ua2luZCA9PT0gJ3JhdCcgPyAncmF0JyA6ICdncm9hbicsIHsgdm9sdW1lOiAwLjc1IH0pO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cbiAgICBpZiAoaGl0cyA+IDApIHtcbiAgICAgIC8vIENydW5jaHkgd29vZGVuLXNuYXAgaW1wYWN0ICsgaGl0LXN0b3AgKyBjYW1lcmEgc2hha2UganVpY2UhXG4gICAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ2hpdCcsIHsgdm9sdW1lOiAwLjk1LCBqaXR0ZXI6IDAuMDggfSk7XG4gICAgICB0aGlzLmhpdFN0b3BUaW1lciA9IDAuMDU1O1xuICAgICAgdGhpcy5zaGFrZVRpbWVyID0gMC4yO1xuICAgICAgdGhpcy5zaGFrZU1hZyA9IDAuMjg7XG4gICAgICBuYXZpZ2F0b3IudmlicmF0ZT8uKDIwKTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGRhbWFnZVBsYXllcihkbWc6IG51bWJlcik6IHZvaWQge1xuICAgIGlmICh0aGlzLnBsYXllci5pbnZ1bG5UaW1lciA+IDAgfHwgdGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICAgIHRoaXMucGxheWVyLmhwID0gTWF0aC5tYXgoMCwgdGhpcy5wbGF5ZXIuaHAgLSBkbWcpO1xuICAgIHRoaXMucGxheWVyLmludnVsblRpbWVyID0gMC45NTtcbiAgICB0aGlzLnNoYWtlVGltZXIgPSAwLjIyO1xuICAgIHRoaXMuc2hha2VNYWcgPSAwLjMyO1xuICAgIHRoaXMuYXVkaW8ucGxheVNmeCgnaHVydCcsIHsgdm9sdW1lOiAwLjg1IH0pO1xuICAgIG5hdmlnYXRvci52aWJyYXRlPy4oMjUpO1xuICAgIGlmICh0aGlzLnBsYXllci5ocCA8PSAwKSB7XG4gICAgICB0aGlzLnNjcmVlbiA9ICdnYW1lb3Zlcic7XG4gICAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ2dhbWVvdmVyJywgeyB2b2x1bWU6IDAuOCB9KTtcbiAgICAgIHRoaXMudXBkYXRlVG91Y2hDb250cm9scygpO1xuICAgICAgdGhpcy5zeW5jSHVkKCk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBzdGVwU2ltdWxhdGlvbihkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgdGhpcy5zaW1UaW1lICs9IGR0O1xuICAgIGZvciAoY29uc3QgdSBvZiB0aGlzLmxldmVsLndhdGVyVW5pZm9ybXMpIHtcbiAgICAgIHUudmFsdWUgPSB0aGlzLnNpbVRpbWU7XG4gICAgfVxuICAgIGlmICh0aGlzLmxldmVsLmV4aXRCZWFjb24pIHtcbiAgICAgIHRoaXMubGV2ZWwuZXhpdEJlYWNvbi5zY2FsZS5zZXRTY2FsYXIoMS4wICsgTWF0aC5zaW4odGhpcy5zaW1UaW1lICogMy41KSAqIDAuMDcpO1xuICAgIH1cbiAgICBpZiAodGhpcy5sZXZlbC5kb2N0b3JSb290KSB7XG4gICAgICBjb25zdCBhcm1SID0gdGhpcy5sZXZlbC5kb2N0b3JSb290LmdldE9iamVjdEJ5TmFtZSgnQXJtUicpO1xuICAgICAgaWYgKGFybVIpIGFybVIucm90YXRpb24ueiA9IE1hdGguc2luKHRoaXMuc2ltVGltZSAqIDYuMCkgKiAwLjM1O1xuICAgIH1cblxuICAgIC8vIEJvYiBwaWNrdXBzIGdlbnRseSBldmVuIG9uIHRpdGxlIHNjcmVlblxuICAgIGZvciAoY29uc3QgcCBvZiB0aGlzLnBpY2t1cHMpIHtcbiAgICAgIGlmIChwLmNvbGxlY3RlZCkgY29udGludWU7XG4gICAgICBwLnJvb3Qucm90YXRpb24ueSArPSBkdCAqIDEuODtcbiAgICAgIHAucm9vdC5wb3NpdGlvbi55ID0gcC5kZWYueSArIE1hdGguc2luKHRoaXMuc2ltVGltZSAqIDMuMiArIHAuZGVmLnopICogMC4xMjtcbiAgICB9XG5cbiAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykge1xuICAgICAgdGhpcy52ZngudXBkYXRlKGR0KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBpZiAodGhpcy5oaXRTdG9wVGltZXIgPiAwKSB7XG4gICAgICB0aGlzLmhpdFN0b3BUaW1lciA9IE1hdGgubWF4KDAsIHRoaXMuaGl0U3RvcFRpbWVyIC0gZHQpO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIHRoaXMuZWxhcHNlZEluTGV2ZWwgKz0gZHQ7XG4gICAgaWYgKHRoaXMuYWxlcnRUaW1lciA+IDApIHtcbiAgICAgIHRoaXMuYWxlcnRUaW1lciA9IE1hdGgubWF4KDAsIHRoaXMuYWxlcnRUaW1lciAtIGR0KTtcbiAgICAgIGlmICh0aGlzLmFsZXJ0VGltZXIgPT09IDApIHRoaXMuYWxlcnRUZXh0ID0gJyc7XG4gICAgfVxuICAgIGlmICh0aGlzLnNoYWtlVGltZXIgPiAwKSB7XG4gICAgICB0aGlzLnNoYWtlVGltZXIgPSBNYXRoLm1heCgwLCB0aGlzLnNoYWtlVGltZXIgLSBkdCk7XG4gICAgfVxuXG4gICAgY29uc3QgeyBteCwgbXogfSA9IHRoaXMuZ2V0TW92ZW1lbnRJbnB1dCgpO1xuXG4gICAgaWYgKHRoaXMuZG9kZ2VRdWV1ZWQpIHtcbiAgICAgIHRoaXMuZG9kZ2VRdWV1ZWQgPSBmYWxzZTtcbiAgICAgIGlmICh0aGlzLnBsYXllci50cmlnZ2VyRG9kZ2UobXgsIG16KSkge1xuICAgICAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ2RvZGdlJywgeyB2b2x1bWU6IDAuNzUgfSk7XG4gICAgICB9XG4gICAgfVxuICAgIGlmICh0aGlzLmNyYWZ0UXVldWVkKSB7XG4gICAgICB0aGlzLmNyYWZ0UXVldWVkID0gZmFsc2U7XG4gICAgICB0aGlzLnRyeUNyYWZ0RmxvdXIoKTtcbiAgICB9XG4gICAgaWYgKHRoaXMuZmxvdXJRdWV1ZWQpIHtcbiAgICAgIHRoaXMuZmxvdXJRdWV1ZWQgPSBmYWxzZTtcbiAgICAgIHRoaXMudGhyb3dGbG91clBhY2soKTtcbiAgICB9XG4gICAgaWYgKHRoaXMuc3dpbmdRdWV1ZWQpIHtcbiAgICAgIHRoaXMuc3dpbmdRdWV1ZWQgPSBmYWxzZTtcbiAgICAgIGlmICh0aGlzLnBsYXllci50cmlnZ2VyU3dpbmcoKSkge1xuICAgICAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ3N3aW5nJywgeyB2b2x1bWU6IDAuNzUsIGppdHRlcjogMC4wOCB9KTtcbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKHRoaXMuZmV0Y2hRdWV1ZWQpIHtcbiAgICAgIHRoaXMuZmV0Y2hRdWV1ZWQgPSBmYWxzZTtcbiAgICAgIGNvbnN0IHRhcmdldCA9IHRoaXMuZmluZE5lYXJlc3RGZXRjaGFibGVQaWNrdXAoKTtcbiAgICAgIGlmICh0YXJnZXQpIHtcbiAgICAgICAgdGhpcy5kb2cuc2VuZFRvRmV0Y2godGFyZ2V0KTtcbiAgICAgICAgdGhpcy5hdWRpby5wbGF5U2Z4KCdiYXJrJywgeyB2b2x1bWU6IDAuODUgfSk7XG4gICAgICAgIHRoaXMuc2hvd0FsZXJ0KCdCaXNjdWl0IGlzIG9uIGl0ISBHb29kIGJveSEnLCAxLjgpO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgLy8gSGFwcHkgY29tcGFuaW9uIGJhcmsgZXZlbiB3aGVuIG5vIGZldGNoIGl0ZW0gaXMgbmVhcmJ5XG4gICAgICAgIHRoaXMuZG9nLmJhcmtIb3AgPSAwLjIyO1xuICAgICAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ2JhcmsnLCB7IHZvbHVtZTogMC43LCByYXRlOiAxLjA4IH0pO1xuICAgICAgfVxuICAgIH1cblxuICAgIGNvbnN0IGp1bXBOb3cgPSB0aGlzLmp1bXBRdWV1ZWQ7XG4gICAgdGhpcy5qdW1wUXVldWVkID0gZmFsc2U7XG5cbiAgICB0aGlzLnBsYXllci51cGRhdGVQaHlzaWNzKFxuICAgICAgZHQsXG4gICAgICBteCxcbiAgICAgIG16LFxuICAgICAganVtcE5vdyxcbiAgICAgIHRoaXMubGV2ZWwuY29sbGlkZXJzLFxuICAgICAgKCkgPT4gdGhpcy5hdWRpby5wbGF5U2Z4KCdzdGVwJywgeyB2b2x1bWU6IDAuMzIsIGppdHRlcjogMC4xMiwgbWluR2FwTXM6IDE4MCB9KSxcbiAgICAgICgpID0+IHRoaXMuYXVkaW8ucGxheVNmeCgnanVtcCcsIHsgdm9sdW1lOiAwLjY1IH0pXG4gICAgKTtcblxuICAgIC8vIFRyaWdnZXIgbWVsZWUgaGl0IGRldGVjdGlvbiBtaWQtc3dpbmdcbiAgICBpZiAodGhpcy5wbGF5ZXIuc3dpbmdUaW1lciA+IDAgJiYgdGhpcy5wbGF5ZXIuc3dpbmdUaW1lciA8IDAuMTggJiYgIXRoaXMucGxheWVyLnN3aW5nSGl0QXBwbGllZCkge1xuICAgICAgdGhpcy5wbGF5ZXIuc3dpbmdIaXRBcHBsaWVkID0gdHJ1ZTtcbiAgICAgIHRoaXMucmVzb2x2ZUJhZ3VldHRlSGl0KCk7XG4gICAgfVxuXG4gICAgLy8gU2V3ZXIgd2F0ZXIgaGF6YXJkIHJlc2N1ZSAobnVkZ2UgYmFjayB0byBuZWFyZXN0IHdhbGt3YXkpXG4gICAgZm9yIChjb25zdCBoIG9mIHRoaXMubGV2ZWwuaGF6YXJkcykge1xuICAgICAgaWYgKFxuICAgICAgICB0aGlzLnBsYXllci54ID4gaC5taW5YICYmXG4gICAgICAgIHRoaXMucGxheWVyLnggPCBoLm1heFggJiZcbiAgICAgICAgdGhpcy5wbGF5ZXIueSA8IGgubWF4WSAmJlxuICAgICAgICB0aGlzLnBsYXllci56ID4gaC5taW5aICYmXG4gICAgICAgIHRoaXMucGxheWVyLnogPCBoLm1heFpcbiAgICAgICkge1xuICAgICAgICB0aGlzLnBsYXllci54ID0gdGhpcy5wbGF5ZXIueCA8IDAgPyAtMy40IDogMy40O1xuICAgICAgICB0aGlzLnBsYXllci55ID0gMC42O1xuICAgICAgICB0aGlzLnBsYXllci52eSA9IDIuMDtcbiAgICAgICAgdGhpcy5kYW1hZ2VQbGF5ZXIoMTApO1xuICAgICAgICB0aGlzLnNob3dBbGVydCgnV2F0Y2ggdGhlIHNld2VyIGNhbmFsISBTZW5kIEJpc2N1aXQgYWNyb3NzIGdhcHMhJywgMi4yKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBEaXJlY3QgcGxheWVyIHBpY2t1cCBjb2xsZWN0aW9uIChub24tZG9nRmV0Y2hPbmx5IGl0ZW1zKVxuICAgIGZvciAoY29uc3QgcCBvZiB0aGlzLnBpY2t1cHMpIHtcbiAgICAgIGlmIChwLmNvbGxlY3RlZCB8fCBwLmRlZi5kb2dGZXRjaE9ubHkpIGNvbnRpbnVlO1xuICAgICAgY29uc3QgZCA9IE1hdGguaHlwb3QocC5kZWYueCAtIHRoaXMucGxheWVyLngsIHAuZGVmLnogLSB0aGlzLnBsYXllci56KTtcbiAgICAgIGlmIChkIDwgMS4zNSAmJiBNYXRoLmFicyhwLmRlZi55IC0gKHRoaXMucGxheWVyLnkgKyAwLjUpKSA8IDEuNSkge1xuICAgICAgICBwLmNvbGxlY3RlZCA9IHRydWU7XG4gICAgICAgIHAucm9vdC52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIHRoaXMuYXBwbHlQaWNrdXBSZXdhcmQocC5kZWYua2luZCk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gVXBkYXRlIEJpc2N1aXQgKERvZyBzaWRla2ljaylcbiAgICB0aGlzLmRvZy51cGRhdGUoZHQsIHRoaXMucGxheWVyLngsIHRoaXMucGxheWVyLnksIHRoaXMucGxheWVyLnosIChraW5kKSA9PiB7XG4gICAgICB0aGlzLmF1ZGlvLnBsYXlTZngoJ2JhcmsnLCB7IHZvbHVtZTogMC43NSwgcmF0ZTogMS4xMiB9KTtcbiAgICAgIHRoaXMuYXBwbHlQaWNrdXBSZXdhcmQoa2luZCk7XG4gICAgfSk7XG5cbiAgICAvLyBVcGRhdGUgRmxvdXIgUGFjayBwcm9qZWN0aWxlc1xuICAgIGZvciAobGV0IGkgPSB0aGlzLnByb2plY3RpbGVzLmxlbmd0aCAtIDE7IGkgPj0gMDsgaS0tKSB7XG4gICAgICBjb25zdCBwciA9IHRoaXMucHJvamVjdGlsZXNbaV07XG4gICAgICBwci5saWZlICs9IGR0O1xuICAgICAgcHIudnkgLT0gMTggKiBkdDtcbiAgICAgIHByLm1lc2gucG9zaXRpb24ueCArPSBwci52eCAqIGR0O1xuICAgICAgcHIubWVzaC5wb3NpdGlvbi55ICs9IHByLnZ5ICogZHQ7XG4gICAgICBwci5tZXNoLnBvc2l0aW9uLnogKz0gcHIudnogKiBkdDtcbiAgICAgIHByLm1lc2gucm90YXRpb24ueCArPSBkdCAqIDc7XG5cbiAgICAgIGxldCBoaXRFbmVteSA9IGZhbHNlO1xuICAgICAgZm9yIChjb25zdCBlbiBvZiB0aGlzLmVuZW1pZXMpIHtcbiAgICAgICAgaWYgKCFlbi5hbGl2ZSkgY29udGludWU7XG4gICAgICAgIGlmIChNYXRoLmh5cG90KGVuLnggLSBwci5tZXNoLnBvc2l0aW9uLngsIGVuLnogLSBwci5tZXNoLnBvc2l0aW9uLnopIDwgMS4xNSkge1xuICAgICAgICAgIGhpdEVuZW15ID0gdHJ1ZTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICBpZiAocHIubWVzaC5wb3NpdGlvbi55IDw9IDAuMiB8fCBoaXRFbmVteSB8fCBwci5saWZlID4gMS40KSB7XG4gICAgICAgIHRoaXMuZGV0b25hdGVGbG91cihwci5tZXNoLnBvc2l0aW9uLngsIE1hdGgubWF4KDAuMiwgcHIubWVzaC5wb3NpdGlvbi55KSwgcHIubWVzaC5wb3NpdGlvbi56KTtcbiAgICAgICAgdGhpcy5keW5hbWljR3JvdXAucmVtb3ZlKHByLm1lc2gpO1xuICAgICAgICB0aGlzLnByb2plY3RpbGVzLnNwbGljZShpLCAxKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBVcGRhdGUgRW5lbWllc1xuICAgIGZvciAoY29uc3QgZW4gb2YgdGhpcy5lbmVtaWVzKSB7XG4gICAgICBlbi51cGRhdGUoZHQsIHRoaXMucGxheWVyLngsIHRoaXMucGxheWVyLnosIHRoaXMubGV2ZWwuY29sbGlkZXJzLCAoZG1nKSA9PiB7XG4gICAgICAgIHRoaXMuZGFtYWdlUGxheWVyKGRtZyk7XG4gICAgICB9KTtcbiAgICB9XG5cbiAgICAvLyBVcGRhdGUgVkZYXG4gICAgdGhpcy52ZngudXBkYXRlKGR0KTtcblxuICAgIC8vIENoZWNrIExldmVsIEdvYWwhXG4gICAgY29uc3QgZGlzdEdvYWwgPSBNYXRoLmh5cG90KFxuICAgICAgdGhpcy5wbGF5ZXIueCAtIHRoaXMubGV2ZWwuZ29hbC54LFxuICAgICAgdGhpcy5wbGF5ZXIueiAtIHRoaXMubGV2ZWwuZ29hbC56XG4gICAgKTtcbiAgICBpZiAoZGlzdEdvYWwgPD0gdGhpcy5sZXZlbC5nb2FsLnJhZGl1cykge1xuICAgICAgaWYgKHRoaXMuY3VycmVudExldmVsTnVtID09PSAxKSB7XG4gICAgICAgIHRoaXMuc2NvcmUgKz0gNTAwO1xuICAgICAgICB0aGlzLnNjcmVlbiA9ICd0cmFuc2l0aW9uJztcbiAgICAgICAgdGhpcy5hdWRpby5wbGF5U2Z4KCdsZXZlbENsZWFyJywgeyB2b2x1bWU6IDAuODUgfSk7XG4gICAgICAgIHRoaXMudXBkYXRlVG91Y2hDb250cm9scygpO1xuICAgICAgICB0aGlzLnN5bmNIdWQoKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHRoaXMuc2NvcmUgKz0gMTAwMDtcbiAgICAgICAgdGhpcy5zY3JlZW4gPSAndmljdG9yeSc7XG4gICAgICAgIHRoaXMuYXVkaW8ucGxheVNmeCgndmljdG9yeScsIHsgdm9sdW1lOiAwLjkgfSk7XG4gICAgICAgIHRoaXMudXBkYXRlVG91Y2hDb250cm9scygpO1xuICAgICAgICB0aGlzLnN5bmNIdWQoKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwcml2YXRlIHVwZGF0ZUNhbWVyYShkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgY29uc3QgdGFyZ2V0UG9zID0gbmV3IFRIUkVFLlZlY3RvcjMoKTtcbiAgICBjb25zdCB0YXJnZXRMb29rID0gbmV3IFRIUkVFLlZlY3RvcjMoKTtcblxuICAgIGlmICh0aGlzLnNjcmVlbiA9PT0gJ3RpdGxlJykge1xuICAgICAgLy8gSGVyb2ljIGxpdmUtc2NlbmUgb3JiaXRpbmcgc2hvd2Nhc2Ugb2YgQ291cmllciArIEJpc2N1aXQgbG9va2luZyBkb3duIHRoZSBQYXJpcyBTZXdlclxuICAgICAgY29uc3QgYSA9IE1hdGguc2luKHRoaXMuc2ltVGltZSAqIDAuNDUpICogMC4zNTtcbiAgICAgIHRhcmdldFBvcy5zZXQodGhpcy5wbGF5ZXIueCArIE1hdGguc2luKGEpICogNC41LCB0aGlzLnBsYXllci55ICsgMy40LCB0aGlzLnBsYXllci56ICsgNi40KTtcbiAgICAgIHRhcmdldExvb2suc2V0KHRoaXMucGxheWVyLngsIHRoaXMucGxheWVyLnkgKyAxLjIsIHRoaXMucGxheWVyLnogLSA4LjApO1xuICAgIH0gZWxzZSB7XG4gICAgICB0YXJnZXRQb3Muc2V0KHRoaXMucGxheWVyLnggKiAwLjY1LCB0aGlzLnBsYXllci55ICsgNS42LCB0aGlzLnBsYXllci56ICsgOC42KTtcbiAgICAgIHRhcmdldExvb2suc2V0KHRoaXMucGxheWVyLnggKiAwLjgsIHRoaXMucGxheWVyLnkgKyAxLjM1LCB0aGlzLnBsYXllci56IC0gNC41KTtcbiAgICB9XG5cbiAgICBjb25zdCBzbW9vdGggPSBNYXRoLm1pbigxLCBkdCAqIDcuNSk7XG4gICAgdGhpcy5jYW1Qb3MubGVycCh0YXJnZXRQb3MsIHNtb290aCk7XG4gICAgdGhpcy5jYW1Mb29rLmxlcnAodGFyZ2V0TG9vaywgc21vb3RoKTtcblxuICAgIGxldCBzeCA9IDA7XG4gICAgbGV0IHN5ID0gMDtcbiAgICBpZiAodGhpcy5zaGFrZVRpbWVyID4gMCkge1xuICAgICAgc3ggPSAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiB0aGlzLnNoYWtlTWFnO1xuICAgICAgc3kgPSAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiB0aGlzLnNoYWtlTWFnO1xuICAgIH1cblxuICAgIHRoaXMuY2FtZXJhLnBvc2l0aW9uLnNldCh0aGlzLmNhbVBvcy54ICsgc3gsIHRoaXMuY2FtUG9zLnkgKyBzeSwgdGhpcy5jYW1Qb3Mueik7XG4gICAgdGhpcy5jYW1lcmEubG9va0F0KHRoaXMuY2FtTG9vayk7XG5cbiAgICAvLyBLZWVwIHNoYWRvdyBmcnVzdHVtIGNlbnRlcmVkIGFyb3VuZCBwbGF5ZXIgZm9yIGNyaXNwIHNoYWRvd3MgZXZlcnl3aGVyZVxuICAgIHRoaXMuc3VuTGlnaHQucG9zaXRpb24uc2V0KHRoaXMucGxheWVyLnggKyAxNCwgdGhpcy5wbGF5ZXIueSArIDI0LCB0aGlzLnBsYXllci56ICsgMTIpO1xuICAgIHRoaXMuc3VuTGlnaHQudGFyZ2V0LnBvc2l0aW9uLnNldCh0aGlzLnBsYXllci54LCB0aGlzLnBsYXllci55LCB0aGlzLnBsYXllci56IC0gNCk7XG4gICAgdGhpcy5zdW5MaWdodC50YXJnZXQudXBkYXRlTWF0cml4V29ybGQoKTtcbiAgfVxuXG4gIHByaXZhdGUgc3luY0h1ZCgpOiB2b2lkIHtcbiAgICBsZXQgcHJvbXB0ID0gJyc7XG4gICAgaWYgKHRoaXMuc2NyZWVuID09PSAncGxheWluZycpIHtcbiAgICAgIGNvbnN0IGZldGNoYWJsZSA9IHRoaXMuZmluZE5lYXJlc3RGZXRjaGFibGVQaWNrdXAoKTtcbiAgICAgIGlmIChmZXRjaGFibGUpIHtcbiAgICAgICAgcHJvbXB0ID0gZmV0Y2hhYmxlLmRlZi5mZXRjaEhpbnQgPz8gJ1ByZXNzIFtFXSBcdTIwMTQgU2VuZCBCaXNjdWl0IHRvIGZldGNoISc7XG4gICAgICB9IGVsc2UgaWYgKHRoaXMuc3VwcGxpZXMgPj0gMikge1xuICAgICAgICBwcm9tcHQgPSAnUHJlc3MgW0NdIFx1MjAxNCBDcmFmdCBhIEZsb3VyIFBhY2sgZnJvbSBTY3JhcHMhJztcbiAgICAgIH0gZWxzZSBpZiAodGhpcy5jdXJyZW50TGV2ZWxOdW0gPT09IDIgJiYgIXRoaXMucGxheWVyLmhhc0JhZ3VldHRlKSB7XG4gICAgICAgIHByb21wdCA9ICdXYWxrIHVwIHRvIHRoZSBCaXN0cm8gVGFibGUgdG8gZ3JhYiB0aGUgU3RhbGUgQmFndWV0dGUhJztcbiAgICAgIH1cbiAgICB9XG5cbiAgICB0aGlzLmh1ZC51cGRhdGUoe1xuICAgICAgc2NyZWVuOiB0aGlzLnNjcmVlbixcbiAgICAgIGxldmVsOiB0aGlzLmN1cnJlbnRMZXZlbE51bSxcbiAgICAgIGxldmVsTmFtZTogdGhpcy5sZXZlbD8ubmFtZSA/PyAnTFZMIDE6IFBBUklTIFNFV0VSUycsXG4gICAgICBvYmplY3RpdmU6XG4gICAgICAgIHRoaXMuY3VycmVudExldmVsTnVtID09PSAyICYmIHRoaXMucGxheWVyPy5oYXNCYWd1ZXR0ZVxuICAgICAgICAgID8gJ0RlbGl2ZXIgdGhlIEN1cmUgVmlhbCB0byB0aGUgRG9jdG9yISdcbiAgICAgICAgICA6IHRoaXMubGV2ZWw/Lm9iamVjdGl2ZVRleHQgPz8gJycsXG4gICAgICBocDogdGhpcy5wbGF5ZXI/LmhwID8/IDEwMCxcbiAgICAgIG1heEhwOiB0aGlzLnBsYXllcj8ubWF4SHAgPz8gMTAwLFxuICAgICAgZmxvdXJQYWNrczogdGhpcy5mbG91clBhY2tzLFxuICAgICAgc3VwcGxpZXM6IHRoaXMuc3VwcGxpZXMsXG4gICAgICBoYXNCYWd1ZXR0ZTogdGhpcy5wbGF5ZXI/Lmhhc0JhZ3VldHRlID8/IGZhbHNlLFxuICAgICAgc2NvcmU6IHRoaXMuc2NvcmUsXG4gICAgICBjcm9pc3NhbnRzOiB0aGlzLmNyb2lzc2FudHNDb2xsZWN0ZWQsXG4gICAgICBjb250ZXh0UHJvbXB0OiBwcm9tcHQsXG4gICAgICBhbGVydFRleHQ6IHRoaXMuYWxlcnRUZXh0LFxuICAgICAgbXV0ZWQ6IHRoaXMuYXVkaW8uaXNNdXRlZCgpLFxuICAgICAgY2FuQ3JhZnQ6IHRoaXMuc3VwcGxpZXMgPj0gMixcbiAgICB9KTtcbiAgfVxuXG4gIHByaXZhdGUgbG9vcChub3c6IG51bWJlcik6IHZvaWQge1xuICAgIGlmICh0aGlzLmRpc3Bvc2VkKSByZXR1cm47XG4gICAgcmVxdWVzdEFuaW1hdGlvbkZyYW1lKCh0KSA9PiB0aGlzLmxvb3AodCkpO1xuXG4gICAgY29uc3QgZHQgPSBNYXRoLm1pbigwLjA1LCBNYXRoLm1heCgwLCAobm93IC0gdGhpcy5sYXN0UmFmVGltZSkgLyAxMDAwKSk7XG4gICAgdGhpcy5sYXN0UmFmVGltZSA9IG5vdztcblxuICAgIHRoaXMuYWNjdW11bGF0b3IgKz0gZHQ7XG4gICAgY29uc3QgZml4ZWREdCA9IDEgLyA2MDtcbiAgICB3aGlsZSAodGhpcy5hY2N1bXVsYXRvciA+PSBmaXhlZER0KSB7XG4gICAgICB0aGlzLnN0ZXBTaW11bGF0aW9uKGZpeGVkRHQpO1xuICAgICAgdGhpcy5hY2N1bXVsYXRvciAtPSBmaXhlZER0O1xuICAgIH1cblxuICAgIHRoaXMudXBkYXRlQ2FtZXJhKGR0KTtcbiAgICB0aGlzLnN5bmNIdWQoKTtcbiAgICB0aGlzLnJlbmRlcmVyLnJlbmRlcih0aGlzLnNjZW5lLCB0aGlzLmNhbWVyYSk7XG4gIH1cblxuICBwcml2YXRlIGdldFN0YXRlU25hcHNob3QoKTogR2FtZVN0YXRlU25hcHNob3Qge1xuICAgIGNvbnN0IGFsaXZlID0gdGhpcy5lbmVtaWVzLmZpbHRlcigoZSkgPT4gZS5hbGl2ZSk7XG4gICAgcmV0dXJuIHtcbiAgICAgIHNjcmVlbjogdGhpcy5zY3JlZW4sXG4gICAgICBsZXZlbDogdGhpcy5jdXJyZW50TGV2ZWxOdW0sXG4gICAgICBzY29yZTogdGhpcy5zY29yZSxcbiAgICAgIGxpdmVzOiB0aGlzLnBsYXllciAmJiB0aGlzLnBsYXllci5ocCA+IDAgPyAxIDogMCxcbiAgICAgIGhwOiBNYXRoLnJvdW5kKHRoaXMucGxheWVyPy5ocCA/PyAxMDApLFxuICAgICAgbWF4SHA6IHRoaXMucGxheWVyPy5tYXhIcCA/PyAxMDAsXG4gICAgICBmbG91clBhY2tzOiB0aGlzLmZsb3VyUGFja3MsXG4gICAgICBzdXBwbGllczogdGhpcy5zdXBwbGllcyxcbiAgICAgIGhhc0JhZ3VldHRlOiB0aGlzLnBsYXllcj8uaGFzQmFndWV0dGUgPz8gZmFsc2UsXG4gICAgICBjcm9pc3NhbnRzOiB0aGlzLmNyb2lzc2FudHNDb2xsZWN0ZWQsXG4gICAgICBlbmVtaWVzUmVtYWluaW5nOiBhbGl2ZS5sZW5ndGgsXG4gICAgICBibGluZGVkRW5lbWllczogYWxpdmUuZmlsdGVyKChlKSA9PiBlLmJsaW5kVGltZXIgPiAwKS5sZW5ndGgsXG4gICAgICBkb2dTdGF0ZTogdGhpcy5kb2c/LnN0YXRlID8/ICdmb2xsb3cnLFxuICAgICAgcGxheWVyOiB7XG4gICAgICAgIHg6IE51bWJlcigodGhpcy5wbGF5ZXI/LnggPz8gMCkudG9GaXhlZCgyKSksXG4gICAgICAgIHk6IE51bWJlcigodGhpcy5wbGF5ZXI/LnkgPz8gMCkudG9GaXhlZCgyKSksXG4gICAgICAgIHo6IE51bWJlcigodGhpcy5wbGF5ZXI/LnogPz8gMCkudG9GaXhlZCgyKSksXG4gICAgICB9LFxuICAgIH07XG4gIH1cblxuICBwcml2YXRlIGV4cG9zZVdpbmRvd0hhbmRsZSgpOiB2b2lkIHtcbiAgICB3aW5kb3cuZ2FtZSA9IHtcbiAgICAgIGdldCBzdGF0ZSgpIHtcbiAgICAgICAgcmV0dXJuIGdhbWUuZ2V0U3RhdGVTbmFwc2hvdCgpO1xuICAgICAgfSxcbiAgICAgIHNpbTogKHNlY29uZHM6IG51bWJlcikgPT4ge1xuICAgICAgICBjb25zdCBzdGVwcyA9IE1hdGgubWF4KDEsIE1hdGgucm91bmQoc2Vjb25kcyAqIDYwKSk7XG4gICAgICAgIGNvbnN0IGR0ID0gMSAvIDYwO1xuICAgICAgICBmb3IgKGxldCBpID0gMDsgaSA8IHN0ZXBzOyBpKyspIHtcbiAgICAgICAgICB0aGlzLnN0ZXBTaW11bGF0aW9uKGR0KTtcbiAgICAgICAgfVxuICAgICAgICB0aGlzLnVwZGF0ZUNhbWVyYSgwLjEpO1xuICAgICAgICB0aGlzLnN5bmNIdWQoKTtcbiAgICAgICAgdGhpcy5yZW5kZXJlci5yZW5kZXIodGhpcy5zY2VuZSwgdGhpcy5jYW1lcmEpO1xuICAgICAgfSxcbiAgICAgIHBhdXNlOiAoKSA9PiB0aGlzLnBhdXNlR2FtZSgpLFxuICAgICAgcmVzdW1lOiAoKSA9PiB0aGlzLnJlc3VtZUdhbWUoKSxcbiAgICAgIHN0YXJ0TGV2ZWw6IChsdmw6IDEgfCAyKSA9PiB7XG4gICAgICAgIHRoaXMuc2NyZWVuID0gJ3BsYXlpbmcnO1xuICAgICAgICB0aGlzLmxvYWRMZXZlbChsdmwsIGx2bCA9PT0gMik7XG4gICAgICAgIHRoaXMuc3luY0h1ZCgpO1xuICAgICAgfSxcbiAgICAgIHRlbGVwb3J0VG9PYmplY3RpdmU6ICgpID0+IHtcbiAgICAgICAgaWYgKCF0aGlzLmxldmVsIHx8ICF0aGlzLnBsYXllcikgcmV0dXJuO1xuICAgICAgICB0aGlzLnBsYXllci54ID0gdGhpcy5sZXZlbC5nb2FsLng7XG4gICAgICAgIHRoaXMucGxheWVyLnkgPSB0aGlzLmxldmVsLmdvYWwueSArIDAuMTtcbiAgICAgICAgdGhpcy5wbGF5ZXIueiA9IHRoaXMubGV2ZWwuZ29hbC56O1xuICAgICAgICB0aGlzLnN0ZXBTaW11bGF0aW9uKDEgLyA2MCk7XG4gICAgICAgIHRoaXMuc3luY0h1ZCgpO1xuICAgICAgfSxcbiAgICAgIHRlbGVwb3J0VG9CYWd1ZXR0ZTogKCkgPT4ge1xuICAgICAgICBpZiAoIXRoaXMucGxheWVyKSByZXR1cm47XG4gICAgICAgIHRoaXMucGxheWVyLnggPSAwO1xuICAgICAgICB0aGlzLnBsYXllci55ID0gMC4xO1xuICAgICAgICB0aGlzLnBsYXllci56ID0gLTEwO1xuICAgICAgICB0aGlzLnN0ZXBTaW11bGF0aW9uKDEgLyA2MCk7XG4gICAgICAgIHRoaXMuc3luY0h1ZCgpO1xuICAgICAgfSxcbiAgICB9O1xuICB9XG59XG5cbmNvbnN0IGdhbWUgPSBuZXcgQmFndWV0dGVBbmRCYXJrR2FtZSgpO1xuIiwgIi8qKlxuICogQGZpbGVvdmVydmlldyBQbGF0Zm9ybSBzdG9yYWdlLCBhdXRvLXNhdmUsIGFuZCB0b3VjaC1nYW1lcGFkIGhlbHBlcnMgZm9yXG4gKiBQaWxsb3dmb3J0IFdlYiBnYW1lcy5cbiAqXG4gKiBXcmFwcyBgd2luZG93LnBpbGxvd2ZvcnQ/LnN0b3JhZ2VgICh3aXRoIGEgc2FmZSBgbG9jYWxTdG9yYWdlYCBmYWxsYmFjayBmb3JcbiAqIGxvY2FsIHBsYXl0ZXN0cyBhbmQgc3RhbmRhbG9uZSBwcmV2aWV3cykgYW5kIGB3aW5kb3cucGlsbG93Zm9ydD8uZ2FtZXBhZGBcbiAqIHNvIGdhbWVzIGRvIG5vdCBuZWVkIHRvIHJlLWltcGxlbWVudCBwZXJzaXN0ZW5jZSBwbHVtYmluZyBvciByZWFkIFNESyBgLmQudHNgXG4gKiBmaWxlcyBvbiBldmVyeSBidWlsZC5cbiAqL1xuXG4vKiogQSB0b3VjaC1nYW1lcGFkIGJ1dHRvbiBzcGVjIG1hdGNoaW5nIGBwaWxsb3dmb3J0L2dhbWVwYWQuZC50c2AuICovXG5leHBvcnQgdHlwZSBHYW1lcGFkQnV0dG9uID0gdHJ1ZSB8IHN0cmluZyB8IHtsYWJlbDogc3RyaW5nOyBrZXk6IHN0cmluZ307XG5cbi8qKiBUb3VjaC1nYW1lcGFkIGNvbnRyb2wgbGF5b3V0IG1hdGNoaW5nIGBwaWxsb3dmb3J0L2dhbWVwYWQuZC50c2AuICovXG5leHBvcnQgaW50ZXJmYWNlIEdhbWVwYWRDb250cm9scyB7XG4gIGRwYWQ/OiB0cnVlIHwgJ2Fycm93cycgfCAnd2FzZCc7XG4gIGE/OiBHYW1lcGFkQnV0dG9uO1xuICBiPzogR2FtZXBhZEJ1dHRvbjtcbiAgeD86IEdhbWVwYWRCdXR0b247XG4gIHk/OiBHYW1lcGFkQnV0dG9uO1xuICBsb29rPzogKGR4OiBudW1iZXIsIGR5OiBudW1iZXIpID0+IHZvaWQ7XG4gIHpvb20/OiB0cnVlO1xufVxuXG4vKiogT3B0aW9ucyBmb3IgcmVnaXN0ZXJBdXRvU2F2ZSgpLCBtYXRjaGluZyBgcGlsbG93Zm9ydC9zdG9yYWdlLmQudHNgLiAqL1xuZXhwb3J0IGludGVyZmFjZSBBdXRvU2F2ZU9wdGlvbnMge1xuICAvKiogUGVyaW9kaWMgc2F2ZSBpbnRlcnZhbCBpbiBtcyAoZGVmYXVsdCAxMDAwMCwgbWluIDEwMDA7IDAgZGlzYWJsZXMpLiAqL1xuICBpbnRlcnZhbE1zPzogbnVtYmVyO1xuICAvKiogV2hlbiBzZXQsIHBlcnNpc3RzIHRoZSBjYWxsYmFjaydzIHJldHVybiB2YWx1ZSB1bmRlciB0aGlzIHNpbmdsZSBrZXkuICovXG4gIGtleT86IHN0cmluZztcbn1cblxuLyoqIENhbGxiYWNrIHBhc3NlZCB0byByZWdpc3RlckF1dG9TYXZlKCkuICovXG5leHBvcnQgdHlwZSBBdXRvU2F2ZUNhbGxiYWNrID0gKFxuICByZWFzb246IHN0cmluZyxcbikgPT5cbiAgfCBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPlxuICB8IHVua25vd25cbiAgfCB2b2lkXG4gIHwgUHJvbWlzZTxSZWNvcmQ8c3RyaW5nLCB1bmtub3duPiB8IHVua25vd24gfCB2b2lkPjtcblxuaW50ZXJmYWNlIFBpbGxvd2ZvcnRTdG9yYWdlIHtcbiAgZ2V0PFQgPSB1bmtub3duPihrZXk6IHN0cmluZywgZGVmYXVsdFZhbHVlPzogVCk6IFByb21pc2U8VCB8IG51bGw+O1xuICBzZXQ8VD4oa2V5OiBzdHJpbmcsIHZhbHVlOiBUKTogUHJvbWlzZTxUPjtcbiAgZGVsZXRlKGtleTogc3RyaW5nKTogUHJvbWlzZTx2b2lkPjtcbiAgb25BdXRvU2F2ZShjYWxsYmFjazogQXV0b1NhdmVDYWxsYmFjaywgb3B0aW9ucz86IEF1dG9TYXZlT3B0aW9ucyk6ICgpID0+IHZvaWQ7XG59XG5cbmludGVyZmFjZSBQaWxsb3dmb3J0R2xvYmFsIHtcbiAgc3RvcmFnZT86IFBpbGxvd2ZvcnRTdG9yYWdlO1xuICBnYW1lcGFkPzoge1xuICAgIHNldENvbnRyb2xzKGNvbnRyb2xzOiBHYW1lcGFkQ29udHJvbHMgfCBudWxsKTogdm9pZDtcbiAgfTtcbn1cblxuLyoqXG4gKiBNYXggdGltZSAobXMpIHRvIHdhaXQgZm9yIHRoZSBwYXJlbnQtZnJhbWUgc3RvcmFnZSBicmlkZ2UgYmVmb3JlIGZhbGxpbmcgYmFja1xuICogdG8gYGxvY2FsU3RvcmFnZWAuIFByZXZlbnRzIDE1cyBmcmVlemVzIHdoZW4gYSBnYW1lIGlzIGVtYmVkZGVkIGluIGFuIGlmcmFtZVxuICogd2l0aG91dCBQaWxsb3dmb3J0J3Mgc3RvcmFnZSBob3N0IChlLmcuIFppcGxpbmUgU3hTIG9yIENyb3dkUGl4KS5cbiAqL1xuY29uc3QgSE9TVF9TVE9SQUdFX1RJTUVPVVRfTVMgPSAyMDAwO1xuXG4vKiogU3RvcmFnZSBpbnN0YW5jZXMgdGhhdCB0aW1lZCBvdXQgd2l0aCBubyBob3N0IHJlc3BvbmRlciAoY2lyY3VpdCBicmVha2VyKS4gKi9cbmNvbnN0IHRpbWVkT3V0U3RvcmFnZXMgPSBuZXcgV2Vha1NldDxQaWxsb3dmb3J0U3RvcmFnZT4oKTtcblxuZnVuY3Rpb24gZ2V0UGlsbG93Zm9ydCgpOiBQaWxsb3dmb3J0R2xvYmFsIHwgdW5kZWZpbmVkIHtcbiAgcmV0dXJuIChnbG9iYWxUaGlzIGFzIHtwaWxsb3dmb3J0PzogUGlsbG93Zm9ydEdsb2JhbH0pLnBpbGxvd2ZvcnQ7XG59XG5cbmZ1bmN0aW9uIGNhbGxIb3N0U3RvcmFnZTxUPihcbiAgc3RvcmFnZTogUGlsbG93Zm9ydFN0b3JhZ2UsXG4gIGZuOiAoKSA9PiBQcm9taXNlPFQ+LFxuKTogUHJvbWlzZTxUPiB7XG4gIGlmICh0aW1lZE91dFN0b3JhZ2VzLmhhcyhzdG9yYWdlKSkge1xuICAgIHJldHVybiBQcm9taXNlLnJlamVjdChuZXcgRXJyb3IoJ0hvc3Qgc3RvcmFnZSB0aW1lZCBvdXQnKSk7XG4gIH1cbiAgcmV0dXJuIG5ldyBQcm9taXNlPFQ+KChyZXNvbHZlLCByZWplY3QpID0+IHtcbiAgICBsZXQgc2V0dGxlZCA9IGZhbHNlO1xuICAgIGNvbnN0IHRpbWVyID0gc2V0VGltZW91dCgoKSA9PiB7XG4gICAgICBpZiAoc2V0dGxlZCkgcmV0dXJuO1xuICAgICAgc2V0dGxlZCA9IHRydWU7XG4gICAgICB0aW1lZE91dFN0b3JhZ2VzLmFkZChzdG9yYWdlKTtcbiAgICAgIGNvbnNvbGUud2FybihcbiAgICAgICAgJ1t3ZWIta2l0XSBob3N0IHN0b3JhZ2UgdGltZWQgb3V0OyBmYWxsaW5nIGJhY2sgdG8gbG9jYWxTdG9yYWdlIGZvciB0aGlzIHNlc3Npb24uJyxcbiAgICAgICk7XG4gICAgICByZWplY3QobmV3IEVycm9yKCdIb3N0IHN0b3JhZ2UgdGltZWQgb3V0JykpO1xuICAgIH0sIEhPU1RfU1RPUkFHRV9USU1FT1VUX01TKTtcblxuICAgIFByb21pc2UucmVzb2x2ZSgpXG4gICAgICAudGhlbihmbilcbiAgICAgIC50aGVuKFxuICAgICAgICAodmFsdWUpID0+IHtcbiAgICAgICAgICBjbGVhclRpbWVvdXQodGltZXIpO1xuICAgICAgICAgIGlmICghc2V0dGxlZCkge1xuICAgICAgICAgICAgc2V0dGxlZCA9IHRydWU7XG4gICAgICAgICAgICByZXNvbHZlKHZhbHVlKTtcbiAgICAgICAgICB9XG4gICAgICAgIH0sXG4gICAgICAgIChlcnIpID0+IHtcbiAgICAgICAgICBjbGVhclRpbWVvdXQodGltZXIpO1xuICAgICAgICAgIGlmICghc2V0dGxlZCkge1xuICAgICAgICAgICAgc2V0dGxlZCA9IHRydWU7XG4gICAgICAgICAgICByZWplY3QoZXJyKTtcbiAgICAgICAgICB9XG4gICAgICAgIH0sXG4gICAgICApO1xuICB9KTtcbn1cblxuZnVuY3Rpb24gcmVhZExvY2FsU3RvcmFnZTxUPihrZXk6IHN0cmluZywgZGVmYXVsdFZhbHVlOiBUKTogVCB7XG4gIHRyeSB7XG4gICAgY29uc3QgcmF3ID0gZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LmdldEl0ZW0oa2V5KTtcbiAgICBpZiAocmF3ID09PSBudWxsIHx8IHJhdyA9PT0gdW5kZWZpbmVkKSByZXR1cm4gZGVmYXVsdFZhbHVlO1xuICAgIHJldHVybiBKU09OLnBhcnNlKHJhdykgYXMgVDtcbiAgfSBjYXRjaCB7XG4gICAgcmV0dXJuIGRlZmF1bHRWYWx1ZTtcbiAgfVxufVxuXG5mdW5jdGlvbiB3cml0ZUxvY2FsU3RvcmFnZShrZXk6IHN0cmluZywgdmFsdWU6IHVua25vd24pOiB2b2lkIHtcbiAgdHJ5IHtcbiAgICBpZiAodmFsdWUgPT09IHVuZGVmaW5lZCkge1xuICAgICAgZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LnJlbW92ZUl0ZW0oa2V5KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgY29uc3Qgc2VyaWFsaXplZCA9IEpTT04uc3RyaW5naWZ5KHZhbHVlKTtcbiAgICBpZiAoc2VyaWFsaXplZCAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICBnbG9iYWxUaGlzLmxvY2FsU3RvcmFnZT8uc2V0SXRlbShrZXksIHNlcmlhbGl6ZWQpO1xuICAgIH1cbiAgfSBjYXRjaCB7XG4gICAgLy8gT3BhcXVlIGJsb2I6IGlmcmFtZXMgYW5kIHF1b3RhIGVycm9ycyB0aHJvdzsgaWdub3JlIHNhZmVseS5cbiAgfVxufVxuXG4vKipcbiAqIFJlYWRzIHBlcnNpc3RlZCBKU09OIGZvciBga2V5YCwgZmFsbGluZyBiYWNrIHRvIGBsb2NhbFN0b3JhZ2VgIGFuZCB0aGVuXG4gKiBgZGVmYXVsdFZhbHVlYCB3aGVuIG1pc3Npbmcgb3IgdW5yZWFkYWJsZS5cbiAqL1xuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIGxvYWRTdGF0ZTxUPihrZXk6IHN0cmluZywgZGVmYXVsdFZhbHVlOiBUKTogUHJvbWlzZTxUPiB7XG4gIGNvbnN0IHN0b3JhZ2UgPSBnZXRQaWxsb3dmb3J0KCk/LnN0b3JhZ2U7XG4gIGlmIChzdG9yYWdlPy5nZXQpIHtcbiAgICB0cnkge1xuICAgICAgY29uc3QgdmFsdWUgPSBhd2FpdCBjYWxsSG9zdFN0b3JhZ2Uoc3RvcmFnZSwgKCkgPT5cbiAgICAgICAgc3RvcmFnZS5nZXQ8VD4oa2V5LCBkZWZhdWx0VmFsdWUpLFxuICAgICAgKTtcbiAgICAgIHJldHVybiB2YWx1ZSA9PT0gbnVsbCB8fCB2YWx1ZSA9PT0gdW5kZWZpbmVkID8gZGVmYXVsdFZhbHVlIDogdmFsdWU7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBGYWxsIHRocm91Z2ggdG8gbG9jYWxTdG9yYWdlIGZhbGxiYWNrLlxuICAgIH1cbiAgfVxuICByZXR1cm4gcmVhZExvY2FsU3RvcmFnZShrZXksIGRlZmF1bHRWYWx1ZSk7XG59XG5cbi8qKlxuICogUGVyc2lzdHMgSlNPTi1zZXJpYWxpemFibGUgYHZhbHVlYCB1bmRlciBga2V5YCB2aWEgcGxhdGZvcm0gc3RvcmFnZSwgZmFsbGluZ1xuICogYmFjayB0byBgbG9jYWxTdG9yYWdlYC4gTmV2ZXIgdGhyb3dzIG9uIHN0b3JhZ2UgdW5hdmFpbGFiaWxpdHkuXG4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBzYXZlU3RhdGU8VD4oa2V5OiBzdHJpbmcsIHZhbHVlOiBUKTogUHJvbWlzZTxUPiB7XG4gIGNvbnN0IHN0b3JhZ2UgPSBnZXRQaWxsb3dmb3J0KCk/LnN0b3JhZ2U7XG4gIGlmIChzdG9yYWdlPy5zZXQpIHtcbiAgICB0cnkge1xuICAgICAgcmV0dXJuIGF3YWl0IGNhbGxIb3N0U3RvcmFnZShzdG9yYWdlLCAoKSA9PiBzdG9yYWdlLnNldChrZXksIHZhbHVlKSk7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBGYWxsIHRocm91Z2ggdG8gbG9jYWxTdG9yYWdlIGZhbGxiYWNrLlxuICAgIH1cbiAgfVxuICB3cml0ZUxvY2FsU3RvcmFnZShrZXksIHZhbHVlKTtcbiAgcmV0dXJuIHZhbHVlO1xufVxuXG4vKiogRGVsZXRlcyBga2V5YCBmcm9tIHBsYXRmb3JtIHN0b3JhZ2UgKG9yIGBsb2NhbFN0b3JhZ2VgIGZhbGxiYWNrKS4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBkZWxldGVTdGF0ZShrZXk6IHN0cmluZyk6IFByb21pc2U8dm9pZD4ge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8uZGVsZXRlKSB7XG4gICAgdHJ5IHtcbiAgICAgIGF3YWl0IGNhbGxIb3N0U3RvcmFnZShzdG9yYWdlLCAoKSA9PiBzdG9yYWdlLmRlbGV0ZShrZXkpKTtcbiAgICAgIHJldHVybjtcbiAgICB9IGNhdGNoIHtcbiAgICAgIC8vIEZhbGwgdGhyb3VnaCB0byBsb2NhbFN0b3JhZ2UgZmFsbGJhY2suXG4gICAgfVxuICB9XG4gIHRyeSB7XG4gICAgZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LnJlbW92ZUl0ZW0oa2V5KTtcbiAgfSBjYXRjaCB7XG4gICAgLy8gSWdub3JlIGluIG9wYXF1ZSBpZnJhbWVzLlxuICB9XG59XG5cbmZ1bmN0aW9uIG1pcnJvckF1dG9TYXZlVG9Mb2NhbFN0b3JhZ2UoXG4gIGRhdGE6IHVua25vd24sXG4gIG9wdGlvbnM6IEF1dG9TYXZlT3B0aW9ucyxcbik6IHZvaWQge1xuICBpZiAoZGF0YSA9PT0gdW5kZWZpbmVkIHx8IGRhdGEgPT09IG51bGwpIHJldHVybjtcbiAgaWYgKG9wdGlvbnMua2V5KSB7XG4gICAgd3JpdGVMb2NhbFN0b3JhZ2Uob3B0aW9ucy5rZXksIGRhdGEpO1xuICB9IGVsc2UgaWYgKHR5cGVvZiBkYXRhID09PSAnb2JqZWN0JyAmJiAhQXJyYXkuaXNBcnJheShkYXRhKSkge1xuICAgIGZvciAoY29uc3QgW2ssIHZdIG9mIE9iamVjdC5lbnRyaWVzKGRhdGEgYXMgUmVjb3JkPHN0cmluZywgdW5rbm93bj4pKSB7XG4gICAgICBpZiAodiAhPT0gdW5kZWZpbmVkKSB3cml0ZUxvY2FsU3RvcmFnZShrLCB2KTtcbiAgICB9XG4gIH1cbn1cblxuYXN5bmMgZnVuY3Rpb24gcGVyc2lzdEF1dG9TYXZlUmVzdWx0KFxuICBkYXRhOiB1bmtub3duLFxuICBvcHRpb25zOiBBdXRvU2F2ZU9wdGlvbnMsXG4pOiBQcm9taXNlPHZvaWQ+IHtcbiAgaWYgKGRhdGEgPT09IHVuZGVmaW5lZCB8fCBkYXRhID09PSBudWxsKSByZXR1cm47XG4gIGlmIChvcHRpb25zLmtleSkge1xuICAgIGF3YWl0IHNhdmVTdGF0ZShvcHRpb25zLmtleSwgZGF0YSk7XG4gIH0gZWxzZSBpZiAodHlwZW9mIGRhdGEgPT09ICdvYmplY3QnICYmICFBcnJheS5pc0FycmF5KGRhdGEpKSB7XG4gICAgYXdhaXQgUHJvbWlzZS5hbGwoXG4gICAgICBPYmplY3QuZW50cmllcyhkYXRhIGFzIFJlY29yZDxzdHJpbmcsIHVua25vd24+KVxuICAgICAgICAuZmlsdGVyKChbLCB2XSkgPT4gdiAhPT0gdW5kZWZpbmVkKVxuICAgICAgICAubWFwKChbaywgdl0pID0+IHNhdmVTdGF0ZShrLCB2KSksXG4gICAgKTtcbiAgfVxufVxuXG4vKipcbiAqIFJlZ2lzdGVycyBhbiBhdXRvLXNhdmUgY2FsbGJhY2sgdXNpbmcgYHBpbGxvd2ZvcnQuc3RvcmFnZS5vbkF1dG9TYXZlYCB3aGVuXG4gKiBhdmFpbGFibGUsIG9yIGZhbGxzIGJhY2sgdG8gYHZpc2liaWxpdHljaGFuZ2VgLCBgcGFnZWhpZGVgLCBhbmQgYSBwZXJpb2RpY1xuICogdGltZXIgd3JpdGluZyB0aHJvdWdoIGBzYXZlU3RhdGVgLiBSZXR1cm5zIGB1bnN1YnNjcmliZSgpYC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHJlZ2lzdGVyQXV0b1NhdmUoXG4gIGNhbGxiYWNrOiBBdXRvU2F2ZUNhbGxiYWNrLFxuICBvcHRpb25zOiBBdXRvU2F2ZU9wdGlvbnMgPSB7fSxcbik6ICgpID0+IHZvaWQge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8ub25BdXRvU2F2ZSAmJiAhdGltZWRPdXRTdG9yYWdlcy5oYXMoc3RvcmFnZSkpIHtcbiAgICByZXR1cm4gc3RvcmFnZS5vbkF1dG9TYXZlKGFzeW5jIChyZWFzb24pID0+IHtcbiAgICAgIGNvbnN0IGRhdGEgPSBhd2FpdCBjYWxsYmFjayhyZWFzb24pO1xuICAgICAgaWYgKHRpbWVkT3V0U3RvcmFnZXMuaGFzKHN0b3JhZ2UpKSB7XG4gICAgICAgIGF3YWl0IHBlcnNpc3RBdXRvU2F2ZVJlc3VsdChkYXRhLCBvcHRpb25zKTtcbiAgICAgICAgcmV0dXJuIHVuZGVmaW5lZDtcbiAgICAgIH1cbiAgICAgIC8vIE1pcnJvciB0byBsb2NhbFN0b3JhZ2UgKGNhdWdodCBuby1vcCBpbiByZWFsIFBpbGxvd2ZvcnQgZ2FtZSBpZnJhbWVzKVxuICAgICAgLy8gc28gaG9zdGxlc3MgaWZyYW1lcyBzdGlsbCBwZXJzaXN0IGlmIG5vIGVhcmxpZXIgcmVhZCB0aW1lZCBvdXQsIHdoaWxlXG4gICAgICAvLyByZXR1cm5pbmcgYGRhdGFgIHByZXNlcnZlcyBzdG9yYWdlLmpzJ3Mgc2V0QmF0Y2ggKyBmbHVzaEltbWVkaWF0ZS5cbiAgICAgIG1pcnJvckF1dG9TYXZlVG9Mb2NhbFN0b3JhZ2UoZGF0YSwgb3B0aW9ucyk7XG4gICAgICByZXR1cm4gZGF0YTtcbiAgICB9LCBvcHRpb25zKTtcbiAgfVxuXG4gIGxldCBkaXNwb3NlZCA9IGZhbHNlO1xuICBjb25zdCBydW4gPSBhc3luYyAocmVhc29uOiBzdHJpbmcpID0+IHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybjtcbiAgICB0cnkge1xuICAgICAgY29uc3QgZGF0YSA9IGF3YWl0IGNhbGxiYWNrKHJlYXNvbik7XG4gICAgICBhd2FpdCBwZXJzaXN0QXV0b1NhdmVSZXN1bHQoZGF0YSwgb3B0aW9ucyk7XG4gICAgfSBjYXRjaCAoZXJyb3IpIHtcbiAgICAgIGNvbnNvbGUuZXJyb3IoJ1t3ZWIta2l0XSBhdXRvLXNhdmU6JywgZXJyb3IpO1xuICAgIH1cbiAgfTtcblxuICBjb25zdCBhYm9ydCA9IG5ldyBBYm9ydENvbnRyb2xsZXIoKTtcbiAgY29uc3QgbGlzdGVuZXJPcHRzID0ge3NpZ25hbDogYWJvcnQuc2lnbmFsfTtcbiAgY29uc3QgZG9jID0gKGdsb2JhbFRoaXMgYXMge2RvY3VtZW50PzogRG9jdW1lbnR9KS5kb2N1bWVudDtcbiAgY29uc3Qgd2luID0gKGdsb2JhbFRoaXMgYXMge3dpbmRvdz86IFdpbmRvd30pLndpbmRvdztcbiAgZG9jPy5hZGRFdmVudExpc3RlbmVyKFxuICAgICd2aXNpYmlsaXR5Y2hhbmdlJyxcbiAgICAoKSA9PiB7XG4gICAgICBpZiAoZG9jPy52aXNpYmlsaXR5U3RhdGUgPT09ICdoaWRkZW4nKSB2b2lkIHJ1bigndmlzaWJpbGl0eWNoYW5nZScpO1xuICAgIH0sXG4gICAgbGlzdGVuZXJPcHRzLFxuICApO1xuICB3aW4/LmFkZEV2ZW50TGlzdGVuZXIoJ3BhZ2VoaWRlJywgKCkgPT4gdm9pZCBydW4oJ3BhZ2VoaWRlJyksIGxpc3RlbmVyT3B0cyk7XG5cbiAgY29uc3QgcmF3SW50ZXJ2YWwgPSBvcHRpb25zLmludGVydmFsTXMgPz8gMTAwMDA7XG4gIGxldCB0aW1lcjogUmV0dXJuVHlwZTx0eXBlb2Ygc2V0SW50ZXJ2YWw+IHwgbnVsbCA9IG51bGw7XG4gIGlmIChOdW1iZXIuaXNGaW5pdGUocmF3SW50ZXJ2YWwpICYmIHJhd0ludGVydmFsID4gMCkge1xuICAgIGNvbnN0IGNsYW1wZWRNcyA9IE1hdGgubWF4KDEwMDAsIHJhd0ludGVydmFsKTtcbiAgICB0aW1lciA9IHNldEludGVydmFsKCgpID0+IHZvaWQgcnVuKCdpbnRlcnZhbCcpLCBjbGFtcGVkTXMpO1xuICB9XG5cbiAgcmV0dXJuICgpID0+IHtcbiAgICBkaXNwb3NlZCA9IHRydWU7XG4gICAgYWJvcnQuYWJvcnQoKTtcbiAgICBpZiAodGltZXIgIT09IG51bGwpIGNsZWFySW50ZXJ2YWwodGltZXIpO1xuICB9O1xufVxuXG4vKipcbiAqIFNob3dzIG9yIHVwZGF0ZXMgdG91Y2ggY29udHJvbHMgb24gcGhvbmVzLCBvciBoaWRlcyB0aGVtIHdoZW4gYG51bGxgLlxuICogU2FmZSBuby1vcCB3aGVuIHRoZSB0b3VjaC1nYW1lcGFkIHNjcmlwdCBpcyBub3QgbG9hZGVkLlxuICovXG5leHBvcnQgZnVuY3Rpb24gc2V0VG91Y2hDb250cm9scyhjb250cm9sczogR2FtZXBhZENvbnRyb2xzIHwgbnVsbCk6IHZvaWQge1xuICB0cnkge1xuICAgIChcbiAgICAgIGdsb2JhbFRoaXMgYXMge3BpbGxvd2ZvcnQ/OiBQaWxsb3dmb3J0R2xvYmFsfVxuICAgICkucGlsbG93Zm9ydD8uZ2FtZXBhZD8uc2V0Q29udHJvbHMoY29udHJvbHMpO1xuICB9IGNhdGNoIHtcbiAgICAvLyBJZ25vcmUgaWYgdG91Y2gtZ2FtZXBhZCBob3N0IHNjcmlwdCBpcyB1bmF2YWlsYWJsZS5cbiAgfVxufVxuIiwgIi8qKlxuICogQGZpbGVvdmVydmlldyBFbmdpbmUtYWdub3N0aWMgV2ViIEF1ZGlvIHBsdW1iaW5nIGZvciBQaWxsb3dmb3J0IFdlYiBnYW1lcy5cbiAqXG4gKiBIYW5kbGVzIGZpcnN0LWdlc3R1cmUgQXVkaW9Db250ZXh0IHVubG9jaywgaWZyYW1lLXNhZmUgYGZldGNoKHN0cmluZylgIGF1ZGlvXG4gKiBsb2FkaW5nLCBsb29waW5nIEJHTSB3aXRoIGNyb3NzZmFkZS9zdG9wLCByYXRlLWxpbWl0ZWQgb25lLXNob3QgU0ZYLCB2b2x1bWVcbiAqIGJ1c2VzLCBhbmQgb3B0aW9uYWwgbXV0ZSBwZXJzaXN0ZW5jZS4gQ29udGFpbnMgbm8gcHJlc2V0IHNvdW5kczsgZXhwb3Nlc1xuICogYGNvbnRleHRgIGFuZCBgc2Z4R2FpbmAvYGJnbUdhaW5gIHNvIGdhbWVzIHdpdGggY3VzdG9tIFdlYiBBdWRpbyBzeW50aHMgY2FuXG4gKiBjb25uZWN0IGludG8gdGhlIHNhbWUgdW5sb2NrZWQsIG11dGUtYXdhcmUgYnVzLlxuICovXG5cbmltcG9ydCB7bG9hZFN0YXRlLCBzYXZlU3RhdGV9IGZyb20gJ0BwaWxsb3dmb3J0L3dlYi1raXQvcGxhdGZvcm0nO1xuXG4vKiogT3B0aW9ucyBmb3IgY3JlYXRlQXVkaW8oKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXVkaW9PcHRpb25zIHtcbiAgLyoqIEluaXRpYWwgQkdNIGJ1cyBnYWluIGluIFswLCAxXS4gRGVmYXVsdCAwLjUuICovXG4gIGJnbVZvbHVtZT86IG51bWJlcjtcbiAgLyoqIEluaXRpYWwgU0ZYIGJ1cyBnYWluIGluIFswLCAxXS4gRGVmYXVsdCAwLjguICovXG4gIHNmeFZvbHVtZT86IG51bWJlcjtcbiAgLyoqIEluaXRpYWwgbXV0ZSBzdGF0ZSAob3ZlcnJpZGRlbiBpZiBgbXV0ZVN0b3JhZ2VLZXlgIGhhcyBhIHNhdmVkIHZhbHVlKS4gKi9cbiAgbXV0ZWQ/OiBib29sZWFuO1xuICAvKiogV2hlbiBzZXQsIGxvYWRzIGFuZCBwZXJzaXN0cyB0aGUgbXV0ZSBib29sZWFuIHVuZGVyIHRoaXMgc3RvcmFnZSBrZXkuICovXG4gIG11dGVTdG9yYWdlS2V5Pzogc3RyaW5nO1xuICAvKiogRGVmYXVsdCBtaW5pbXVtIG1zIGJldHdlZW4gaWRlbnRpY2FsIFNGWCBwbGF5cy4gRGVmYXVsdCA0MC4gKi9cbiAgZGVmYXVsdFNmeE1pbkdhcE1zPzogbnVtYmVyO1xuICAvKiogVGVzdCBob29rIGZvciBzdXBwbHlpbmcgYSBmYWtlIEF1ZGlvQ29udGV4dC4gKi9cbiAgY3JlYXRlQ29udGV4dD86ICgpID0+IEF1ZGlvQ29udGV4dDtcbiAgLyoqIFRlc3QgaG9vayBmb3IgdGhlIG1vbm90b25pYyBjbG9jayAobXMpLiBEZWZhdWx0cyB0byBgcGVyZm9ybWFuY2Uubm93YC4gKi9cbiAgbm93PzogKCkgPT4gbnVtYmVyO1xufVxuXG4vKiogT3B0aW9ucyBmb3IgcGxheUJnbSgpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBCZ21QbGF5T3B0aW9ucyB7XG4gIGxvb3A/OiBib29sZWFuO1xuICAvKiogUGVyLXRyYWNrIGdhaW4gbXVsdGlwbGllciBpbiBbMCwgMV0uIERlZmF1bHQgMS4gKi9cbiAgdm9sdW1lPzogbnVtYmVyO1xuICAvKiogT3B0aW9uYWwgZmFkZS1pbi9vdXQgZHVyYXRpb24gaW4gbXMuIERlZmF1bHQgMC4gKi9cbiAgZmFkZU1zPzogbnVtYmVyO1xufVxuXG4vKiogT3B0aW9ucyBmb3IgcGxheVNmeCgpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBTZnhQbGF5T3B0aW9ucyB7XG4gIC8qKiBQZXItcGxheSBnYWluIG11bHRpcGxpZXIgaW4gWzAsIDFdLiBEZWZhdWx0IDEuICovXG4gIHZvbHVtZT86IG51bWJlcjtcbiAgLyoqIEJhc2UgcGxheWJhY2sgcmF0ZS4gRGVmYXVsdCAxLiAqL1xuICByYXRlPzogbnVtYmVyO1xuICAvKiogUmFuZG9tIFx1MDBCMSBwbGF5YmFjayByYXRlIHNwcmVhZCAoZS5nLiAwLjA4IFx1MjE5MiBbcmF0ZS0wLjA4LCByYXRlKzAuMDhdKS4gKi9cbiAgaml0dGVyPzogbnVtYmVyO1xuICAvKiogTWluaW11bSBtcyBiZXR3ZWVuIHBsYXlzIG9mIHRoZSBzYW1lIGtleS4gRGVmYXVsdHMgdG8gYGRlZmF1bHRTZnhNaW5HYXBNc2AuICovXG4gIG1pbkdhcE1zPzogbnVtYmVyO1xufVxuXG4vKiogSGFuZGxlIHJldHVybmVkIGJ5IGNyZWF0ZUF1ZGlvKCkuICovXG5leHBvcnQgaW50ZXJmYWNlIEF1ZGlvTWFuYWdlciB7XG4gIC8qKiBVbmxvY2tlZCBBdWRpb0NvbnRleHQgKG51bGwgYmVmb3JlIGZpcnN0IHVubG9jayBvciB3aGVuIHVuc3VwcG9ydGVkKS4gKi9cbiAgcmVhZG9ubHkgY29udGV4dDogQXVkaW9Db250ZXh0IHwgbnVsbDtcbiAgLyoqIEJHTSBnYWluIGJ1cyBmb3IgY3VzdG9tIHJvdXRpbmcuICovXG4gIHJlYWRvbmx5IGJnbUdhaW46IEdhaW5Ob2RlIHwgbnVsbDtcbiAgLyoqIFNGWCBnYWluIGJ1cyBmb3IgY3VzdG9tIFdlYiBBdWRpbyBzeW50aHMuICovXG4gIHJlYWRvbmx5IHNmeEdhaW46IEdhaW5Ob2RlIHwgbnVsbDtcbiAgLyoqIExhemlseSBjcmVhdGVzIGFuZCByZXN1bWVzIHRoZSBBdWRpb0NvbnRleHQ7IHNhZmUgdG8gY2FsbCByZXBlYXRlZGx5LiAqL1xuICB1bmxvY2soKTogUHJvbWlzZTx2b2lkPjtcbiAgLyoqIFByZWxvYWRzIG5hbWVkIGF1ZGlvIFVSTHMgaW4gcGFyYWxsZWw7IG5ldmVyIHJlamVjdHMgb24gbWlzc2luZyBmaWxlcy4gKi9cbiAgbG9hZChcbiAgICB0cmFja3M6IFJlY29yZDxzdHJpbmcsIHN0cmluZyB8IFVSTD4sXG4gICk6IFByb21pc2U8e2xvYWRlZDogc3RyaW5nW107IGZhaWxlZDogc3RyaW5nW119PjtcbiAgLyoqIFBsYXlzIGEgcHJlbG9hZGVkIGtleSBvciBVUkwgYXMgbG9vcGluZyBCR00uICovXG4gIHBsYXlCZ20oa2V5T3JVcmw6IHN0cmluZywgb3B0aW9ucz86IEJnbVBsYXlPcHRpb25zKTogdm9pZDtcbiAgLyoqIFN0b3BzIGFjdGl2ZSBCR00gKHdpdGggb3B0aW9uYWwgZmFkZS1vdXQgaW4gbXMpLiAqL1xuICBzdG9wQmdtKGZhZGVNcz86IG51bWJlcik6IHZvaWQ7XG4gIC8qKiBQbGF5cyBhIHByZWxvYWRlZCBrZXkgb3IgVVJMIGFzIGEgb25lLXNob3QgU0ZYLiAqL1xuICBwbGF5U2Z4KGtleU9yVXJsOiBzdHJpbmcsIG9wdGlvbnM/OiBTZnhQbGF5T3B0aW9ucyk6IHZvaWQ7XG4gIHNldE11dGVkKG11dGVkOiBib29sZWFuKTogdm9pZDtcbiAgdG9nZ2xlTXV0ZSgpOiBib29sZWFuO1xuICBpc011dGVkKCk6IGJvb2xlYW47XG4gIHNldEJnbVZvbHVtZSh2b2x1bWU6IG51bWJlcik6IHZvaWQ7XG4gIHNldFNmeFZvbHVtZSh2b2x1bWU6IG51bWJlcik6IHZvaWQ7XG4gIC8qKiBTdG9wcyBhdWRpbywgcmVtb3ZlcyBnZXN0dXJlIGxpc3RlbmVycywgYW5kIGNsb3NlcyB0aGUgQXVkaW9Db250ZXh0LiAqL1xuICBkaXNwb3NlKCk6IHZvaWQ7XG59XG5cbmZ1bmN0aW9uIGNsYW1wMDEodjogbnVtYmVyKTogbnVtYmVyIHtcbiAgcmV0dXJuIE51bWJlci5pc0Zpbml0ZSh2KSA/IE1hdGgubWluKDEsIE1hdGgubWF4KDAsIHYpKSA6IDA7XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHJlYWRTYXZlZE11dGUoa2V5OiBzdHJpbmcpOiBQcm9taXNlPGJvb2xlYW4gfCBudWxsPiB7XG4gIGNvbnN0IHZhbCA9IGF3YWl0IGxvYWRTdGF0ZTxib29sZWFuIHwgbnVsbD4oa2V5LCBudWxsKTtcbiAgcmV0dXJuIHR5cGVvZiB2YWwgPT09ICdib29sZWFuJyA/IHZhbCA6IG51bGw7XG59XG5cbmZ1bmN0aW9uIHdyaXRlU2F2ZWRNdXRlKGtleTogc3RyaW5nLCBtdXRlZDogYm9vbGVhbik6IHZvaWQge1xuICB2b2lkIHNhdmVTdGF0ZShrZXksIG11dGVkKTtcbn1cblxuLyoqIENyZWF0ZXMgYW4gZW5naW5lLWFnbm9zdGljIFdlYiBBdWRpbyBtYW5hZ2VyIHdpdGggYXV0b21hdGljIGdlc3R1cmUgdW5sb2NrLiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGNyZWF0ZUF1ZGlvKG9wdGlvbnM6IEF1ZGlvT3B0aW9ucyA9IHt9KTogQXVkaW9NYW5hZ2VyIHtcbiAgbGV0IGJnbVZvbHVtZSA9IGNsYW1wMDEob3B0aW9ucy5iZ21Wb2x1bWUgPz8gMC41KTtcbiAgbGV0IHNmeFZvbHVtZSA9IGNsYW1wMDEob3B0aW9ucy5zZnhWb2x1bWUgPz8gMC44KTtcbiAgbGV0IG11dGVkID0gQm9vbGVhbihvcHRpb25zLm11dGVkID8/IGZhbHNlKTtcbiAgY29uc3QgbXV0ZVN0b3JhZ2VLZXkgPSBvcHRpb25zLm11dGVTdG9yYWdlS2V5O1xuICBjb25zdCBkZWZhdWx0U2Z4TWluR2FwTXMgPSBNYXRoLm1heCgwLCBvcHRpb25zLmRlZmF1bHRTZnhNaW5HYXBNcyA/PyA0MCk7XG4gIGNvbnN0IG5vdyA9IG9wdGlvbnMubm93ID8/ICgoKSA9PiBwZXJmb3JtYW5jZS5ub3coKSk7XG5cbiAgbGV0IGN0eDogQXVkaW9Db250ZXh0IHwgbnVsbCA9IG51bGw7XG4gIGxldCBtYXN0ZXJHYWluOiBHYWluTm9kZSB8IG51bGwgPSBudWxsO1xuICBsZXQgYmdtR2FpbjogR2Fpbk5vZGUgfCBudWxsID0gbnVsbDtcbiAgbGV0IHNmeEdhaW46IEdhaW5Ob2RlIHwgbnVsbCA9IG51bGw7XG4gIGxldCBkaXNwb3NlZCA9IGZhbHNlO1xuICBsZXQgbXV0ZUV4cGxpY2l0bHlTZXQgPSBmYWxzZTtcblxuICBjb25zdCByYXdCeXRlcyA9IG5ldyBNYXA8c3RyaW5nLCBBcnJheUJ1ZmZlcj4oKTtcbiAgY29uc3QgZGVjb2RlZCA9IG5ldyBNYXA8c3RyaW5nLCBBdWRpb0J1ZmZlcj4oKTtcbiAgY29uc3QgcGVuZGluZ0xvYWRzID0gbmV3IE1hcDxzdHJpbmcsIFByb21pc2U8dm9pZD4+KCk7XG4gIGNvbnN0IHJlZ2lzdGVyZWRLZXlzID0gbmV3IFNldDxzdHJpbmc+KCk7XG4gIGNvbnN0IHBlbmRpbmdEZWNvZGVzID0gbmV3IE1hcDxzdHJpbmcsIFByb21pc2U8QXVkaW9CdWZmZXIgfCBudWxsPj4oKTtcbiAgY29uc3QgbGFzdFNmeEF0ID0gbmV3IE1hcDxzdHJpbmcsIG51bWJlcj4oKTtcblxuICBsZXQgY3VycmVudEJnbToge1xuICAgIGtleTogc3RyaW5nO1xuICAgIHNvdXJjZTogQXVkaW9CdWZmZXJTb3VyY2VOb2RlO1xuICAgIGdhaW46IEdhaW5Ob2RlO1xuICB9IHwgbnVsbCA9IG51bGw7XG4gIGxldCBwZW5kaW5nQmdtOiB7a2V5OiBzdHJpbmc7IG9wdHM6IEJnbVBsYXlPcHRpb25zfSB8IG51bGwgPSBudWxsO1xuICBsZXQgbG9hZGluZ0JnbUtleTogc3RyaW5nIHwgbnVsbCA9IG51bGw7XG4gIGxldCBiZ21HZW5lcmF0aW9uID0gMDtcblxuICBpZiAobXV0ZVN0b3JhZ2VLZXkpIHtcbiAgICB2b2lkIHJlYWRTYXZlZE11dGUobXV0ZVN0b3JhZ2VLZXkpLnRoZW4oKHNhdmVkKSA9PiB7XG4gICAgICBpZiAoIWRpc3Bvc2VkICYmICFtdXRlRXhwbGljaXRseVNldCAmJiBzYXZlZCAhPT0gbnVsbCkge1xuICAgICAgICBtdXRlZCA9IHNhdmVkO1xuICAgICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIH1cbiAgICB9KTtcbiAgfVxuXG4gIGZ1bmN0aW9uIHN5bmNHYWlucygpOiB2b2lkIHtcbiAgICBpZiAobWFzdGVyR2FpbikgbWFzdGVyR2Fpbi5nYWluLnZhbHVlID0gbXV0ZWQgPyAwIDogMTtcbiAgICBpZiAoYmdtR2FpbikgYmdtR2Fpbi5nYWluLnZhbHVlID0gYmdtVm9sdW1lO1xuICAgIGlmIChzZnhHYWluKSBzZnhHYWluLmdhaW4udmFsdWUgPSBzZnhWb2x1bWU7XG4gIH1cblxuICBmdW5jdGlvbiBlbnN1cmVDb250ZXh0KCk6IEF1ZGlvQ29udGV4dCB8IG51bGwge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgaWYgKGN0eCkgcmV0dXJuIGN0eDtcbiAgICBjb25zdCBjdG9yID1cbiAgICAgIG9wdGlvbnMuY3JlYXRlQ29udGV4dCA/P1xuICAgICAgKCgpID0+IHtcbiAgICAgICAgY29uc3QgQXVkaW9DdHggPVxuICAgICAgICAgIGdsb2JhbFRoaXMuQXVkaW9Db250ZXh0ID8/XG4gICAgICAgICAgKGdsb2JhbFRoaXMgYXMge3dlYmtpdEF1ZGlvQ29udGV4dD86IHR5cGVvZiBBdWRpb0NvbnRleHR9KVxuICAgICAgICAgICAgLndlYmtpdEF1ZGlvQ29udGV4dDtcbiAgICAgICAgaWYgKCFBdWRpb0N0eCkgdGhyb3cgbmV3IEVycm9yKCdBdWRpb0NvbnRleHQgdW5hdmFpbGFibGUnKTtcbiAgICAgICAgcmV0dXJuIG5ldyBBdWRpb0N0eCgpO1xuICAgICAgfSk7XG4gICAgdHJ5IHtcbiAgICAgIGN0eCA9IGN0b3IoKTtcbiAgICAgIG1hc3RlckdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgYmdtR2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBzZnhHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGJnbUdhaW4uY29ubmVjdChtYXN0ZXJHYWluKTtcbiAgICAgIHNmeEdhaW4uY29ubmVjdChtYXN0ZXJHYWluKTtcbiAgICAgIG1hc3RlckdhaW4uY29ubmVjdChjdHguZGVzdGluYXRpb24pO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgICByZXR1cm4gY3R4O1xuICAgIH0gY2F0Y2gge1xuICAgICAgY3R4ID0gbnVsbDtcbiAgICAgIHJldHVybiBudWxsO1xuICAgIH1cbiAgfVxuXG4gIGFzeW5jIGZ1bmN0aW9uIGZldGNoQnl0ZXModXJsOiBzdHJpbmcgfCBVUkwpOiBQcm9taXNlPEFycmF5QnVmZmVyIHwgbnVsbD4ge1xuICAgIHRyeSB7XG4gICAgICAvLyBQbGFpbiBzdHJpbmcgZmV0Y2goKSB3b3JrcyBpbnNpZGUgdGhlIGJsb2I6IHByZXZpZXcgaWZyYW1lIGJyaWRnZS5cbiAgICAgIGNvbnN0IHJlcyA9IGF3YWl0IGZldGNoKFN0cmluZyh1cmwpKTtcbiAgICAgIGlmICghcmVzLm9rKSByZXR1cm4gbnVsbDtcbiAgICAgIHJldHVybiBhd2FpdCByZXMuYXJyYXlCdWZmZXIoKTtcbiAgICB9IGNhdGNoIHtcbiAgICAgIHJldHVybiBudWxsO1xuICAgIH1cbiAgfVxuXG4gIGFzeW5jIGZ1bmN0aW9uIHJlc29sdmVCdWZmZXIoa2V5T3JVcmw6IHN0cmluZyk6IFByb21pc2U8QXVkaW9CdWZmZXIgfCBudWxsPiB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICBjb25zdCBjYWNoZWQgPSBkZWNvZGVkLmdldChrZXlPclVybCk7XG4gICAgaWYgKGNhY2hlZCkgcmV0dXJuIGNhY2hlZDtcbiAgICBjb25zdCBpbmZsaWdodCA9IHBlbmRpbmdEZWNvZGVzLmdldChrZXlPclVybCk7XG4gICAgaWYgKGluZmxpZ2h0KSByZXR1cm4gaW5mbGlnaHQ7XG5cbiAgICBjb25zdCB0YXNrID0gKGFzeW5jICgpID0+IHtcbiAgICAgIHRyeSB7XG4gICAgICAgIGNvbnN0IHBlbmRpbmdMb2FkID0gcGVuZGluZ0xvYWRzLmdldChrZXlPclVybCk7XG4gICAgICAgIGlmIChwZW5kaW5nTG9hZCkge1xuICAgICAgICAgIGF3YWl0IHBlbmRpbmdMb2FkO1xuICAgICAgICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgICAgICAgY29uc3QgYWZ0ZXJMb2FkID0gZGVjb2RlZC5nZXQoa2V5T3JVcmwpO1xuICAgICAgICAgIGlmIChhZnRlckxvYWQpIHJldHVybiBhZnRlckxvYWQ7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgICAgIGlmICghYXVkaW9DdHgpIHJldHVybiBudWxsO1xuICAgICAgICBsZXQgYnl0ZXMgPSByYXdCeXRlcy5nZXQoa2V5T3JVcmwpO1xuICAgICAgICBpZiAoIWJ5dGVzKSB7XG4gICAgICAgICAgaWYgKHJlZ2lzdGVyZWRLZXlzLmhhcyhrZXlPclVybCkpIHJldHVybiBudWxsO1xuICAgICAgICAgIGNvbnN0IGZldGNoZWQgPSBhd2FpdCBmZXRjaEJ5dGVzKGtleU9yVXJsKTtcbiAgICAgICAgICBpZiAoIWZldGNoZWQgfHwgZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgICAgICAgIGJ5dGVzID0gZmV0Y2hlZDtcbiAgICAgICAgfVxuICAgICAgICAvLyBTbGljZSBzbyBkZWNvZGVBdWRpb0RhdGEgZGV0YWNoaW5nIHRoZSBidWZmZXIgZG9lcyBub3QgY29ycnVwdCBjYWNoZS5cbiAgICAgICAgY29uc3QgYnVmID0gYXdhaXQgYXVkaW9DdHguZGVjb2RlQXVkaW9EYXRhKGJ5dGVzLnNsaWNlKDApKTtcbiAgICAgICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICAgICAgcmF3Qnl0ZXMuZGVsZXRlKGtleU9yVXJsKTtcbiAgICAgICAgZGVjb2RlZC5zZXQoa2V5T3JVcmwsIGJ1Zik7XG4gICAgICAgIHJldHVybiBidWY7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgcmF3Qnl0ZXMuZGVsZXRlKGtleU9yVXJsKTtcbiAgICAgICAgcmV0dXJuIG51bGw7XG4gICAgICB9IGZpbmFsbHkge1xuICAgICAgICBwZW5kaW5nRGVjb2Rlcy5kZWxldGUoa2V5T3JVcmwpO1xuICAgICAgfVxuICAgIH0pKCk7XG4gICAgcGVuZGluZ0RlY29kZXMuc2V0KGtleU9yVXJsLCB0YXNrKTtcbiAgICByZXR1cm4gdGFzaztcbiAgfVxuXG4gIGZ1bmN0aW9uIHN0b3BCZ20oZmFkZU1zID0gMCk6IHZvaWQge1xuICAgIGJnbUdlbmVyYXRpb24rKztcbiAgICBwZW5kaW5nQmdtID0gbnVsbDtcbiAgICBsb2FkaW5nQmdtS2V5ID0gbnVsbDtcbiAgICBpZiAoIWN1cnJlbnRCZ20pIHJldHVybjtcbiAgICBjb25zdCBhY3RpdmUgPSBjdXJyZW50QmdtO1xuICAgIGN1cnJlbnRCZ20gPSBudWxsO1xuICAgIHRyeSB7XG4gICAgICBpZiAoZmFkZU1zID4gMCAmJiBjdHggJiYgYWN0aXZlLmdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSkge1xuICAgICAgICBjb25zdCB0ID0gY3R4LmN1cnJlbnRUaW1lO1xuICAgICAgICBhY3RpdmUuZ2Fpbi5nYWluLmNhbmNlbFNjaGVkdWxlZFZhbHVlcz8uKHQpO1xuICAgICAgICBhY3RpdmUuZ2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lPy4oYWN0aXZlLmdhaW4uZ2Fpbi52YWx1ZSwgdCk7XG4gICAgICAgIGFjdGl2ZS5nYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUoMCwgdCArIGZhZGVNcyAvIDEwMDApO1xuICAgICAgICBhY3RpdmUuc291cmNlLnN0b3AodCArIGZhZGVNcyAvIDEwMDApO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgYWN0aXZlLnNvdXJjZS5zdG9wKCk7XG4gICAgICB9XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBTb3VyY2UgbWF5IGFscmVhZHkgaGF2ZSBlbmRlZC5cbiAgICB9XG4gIH1cblxuICBmdW5jdGlvbiBzdGFydEJnbU5vdyhrZXk6IHN0cmluZywgb3B0czogQmdtUGxheU9wdGlvbnMsIGdlbjogbnVtYmVyKTogdm9pZCB7XG4gICAgbG9hZGluZ0JnbUtleSA9IGtleTtcbiAgICB2b2lkIHJlc29sdmVCdWZmZXIoa2V5KS50aGVuKChidWZmZXIpID0+IHtcbiAgICAgIGlmIChnZW4gPT09IGJnbUdlbmVyYXRpb24gJiYgbG9hZGluZ0JnbUtleSA9PT0ga2V5KSB7XG4gICAgICAgIGxvYWRpbmdCZ21LZXkgPSBudWxsO1xuICAgICAgfVxuICAgICAgaWYgKGRpc3Bvc2VkIHx8IGdlbiAhPT0gYmdtR2VuZXJhdGlvbiB8fCAhYnVmZmVyIHx8ICFjdHggfHwgIWJnbUdhaW4pIHtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgaWYgKGN0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcpIHtcbiAgICAgICAgcGVuZGluZ0JnbSA9IHtrZXksIG9wdHN9O1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBjb25zdCBzb3VyY2UgPSBjdHguY3JlYXRlQnVmZmVyU291cmNlKCk7XG4gICAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGNvbnN0IHRhcmdldFZvbCA9IGNsYW1wMDEob3B0cy52b2x1bWUgPz8gMSk7XG4gICAgICBzb3VyY2UuYnVmZmVyID0gYnVmZmVyO1xuICAgICAgc291cmNlLmxvb3AgPSBvcHRzLmxvb3AgPz8gdHJ1ZTtcbiAgICAgIHNvdXJjZS5jb25uZWN0KGdhaW4pO1xuICAgICAgZ2Fpbi5jb25uZWN0KGJnbUdhaW4pO1xuICAgICAgY29uc3QgZmFkZU1zID0gTWF0aC5tYXgoMCwgb3B0cy5mYWRlTXMgPz8gMCk7XG4gICAgICBpZiAoZmFkZU1zID4gMCAmJiBnYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUpIHtcbiAgICAgICAgY29uc3QgdCA9IGN0eC5jdXJyZW50VGltZTtcbiAgICAgICAgZ2Fpbi5nYWluLnNldFZhbHVlQXRUaW1lPy4oMCwgdCk7XG4gICAgICAgIGdhaW4uZ2Fpbi5saW5lYXJSYW1wVG9WYWx1ZUF0VGltZSh0YXJnZXRWb2wsIHQgKyBmYWRlTXMgLyAxMDAwKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGdhaW4uZ2Fpbi52YWx1ZSA9IHRhcmdldFZvbDtcbiAgICAgIH1cbiAgICAgIHNvdXJjZS5vbmVuZGVkID0gKCkgPT4ge1xuICAgICAgICBpZiAoY3VycmVudEJnbT8uc291cmNlID09PSBzb3VyY2UpIHtcbiAgICAgICAgICBjdXJyZW50QmdtID0gbnVsbDtcbiAgICAgICAgfVxuICAgICAgfTtcbiAgICAgIHNvdXJjZS5zdGFydCgpO1xuICAgICAgY3VycmVudEJnbSA9IHtrZXksIHNvdXJjZSwgZ2Fpbn07XG4gICAgfSk7XG4gIH1cblxuICBmdW5jdGlvbiBwbGF5QmdtKGtleU9yVXJsOiBzdHJpbmcsIG9wdHM6IEJnbVBsYXlPcHRpb25zID0ge30pOiB2b2lkIHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybjtcbiAgICBpZiAoY3VycmVudEJnbT8ua2V5ID09PSBrZXlPclVybCB8fCBsb2FkaW5nQmdtS2V5ID09PSBrZXlPclVybCkgcmV0dXJuO1xuICAgIHN0b3BCZ20ob3B0cy5mYWRlTXMgPz8gMCk7XG4gICAgY29uc3QgZ2VuID0gKytiZ21HZW5lcmF0aW9uO1xuICAgIGNvbnN0IGF1ZGlvQ3R4ID0gZW5zdXJlQ29udGV4dCgpO1xuICAgIGlmICghYXVkaW9DdHggfHwgYXVkaW9DdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnKSB7XG4gICAgICBwZW5kaW5nQmdtID0ge2tleToga2V5T3JVcmwsIG9wdHN9O1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBzdGFydEJnbU5vdyhrZXlPclVybCwgb3B0cywgZ2VuKTtcbiAgfVxuXG4gIGFzeW5jIGZ1bmN0aW9uIHVubG9jaygpOiBQcm9taXNlPHZvaWQ+IHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybjtcbiAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICBpZiAoIWF1ZGlvQ3R4KSByZXR1cm47XG4gICAgaWYgKGF1ZGlvQ3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJykge1xuICAgICAgdHJ5IHtcbiAgICAgICAgYXdhaXQgYXVkaW9DdHgucmVzdW1lKCk7XG4gICAgICB9IGNhdGNoIHtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgIH1cbiAgICBpZiAoYXVkaW9DdHguc3RhdGUgPT09ICdydW5uaW5nJykge1xuICAgICAgYWJvcnQuYWJvcnQoKTtcbiAgICAgIGlmIChwZW5kaW5nQmdtICYmICFkaXNwb3NlZCkge1xuICAgICAgICBjb25zdCB7a2V5LCBvcHRzfSA9IHBlbmRpbmdCZ207XG4gICAgICAgIHBlbmRpbmdCZ20gPSBudWxsO1xuICAgICAgICBzdGFydEJnbU5vdyhrZXksIG9wdHMsIGJnbUdlbmVyYXRpb24pO1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIGNvbnN0IGFib3J0ID0gbmV3IEFib3J0Q29udHJvbGxlcigpO1xuICBjb25zdCB3aW4gPSAoZ2xvYmFsVGhpcyBhcyB7d2luZG93PzogV2luZG93fSkud2luZG93O1xuICBpZiAod2luPy5hZGRFdmVudExpc3RlbmVyKSB7XG4gICAgY29uc3Qgb25HZXN0dXJlID0gKCkgPT4ge1xuICAgICAgdm9pZCB1bmxvY2soKTtcbiAgICB9O1xuICAgIHdpbi5hZGRFdmVudExpc3RlbmVyKCdwb2ludGVyZG93bicsIG9uR2VzdHVyZSwge3NpZ25hbDogYWJvcnQuc2lnbmFsfSk7XG4gICAgd2luLmFkZEV2ZW50TGlzdGVuZXIoJ2tleWRvd24nLCBvbkdlc3R1cmUsIHtzaWduYWw6IGFib3J0LnNpZ25hbH0pO1xuICB9XG5cbiAgcmV0dXJuIHtcbiAgICBnZXQgY29udGV4dCgpIHtcbiAgICAgIHJldHVybiBjdHg7XG4gICAgfSxcbiAgICBnZXQgYmdtR2FpbigpIHtcbiAgICAgIHJldHVybiBiZ21HYWluO1xuICAgIH0sXG4gICAgZ2V0IHNmeEdhaW4oKSB7XG4gICAgICByZXR1cm4gc2Z4R2FpbjtcbiAgICB9LFxuICAgIHVubG9jayxcbiAgICBhc3luYyBsb2FkKHRyYWNrcykge1xuICAgICAgaWYgKGRpc3Bvc2VkKSByZXR1cm4ge2xvYWRlZDogW10sIGZhaWxlZDogT2JqZWN0LmtleXModHJhY2tzKX07XG4gICAgICBjb25zdCBsb2FkZWQ6IHN0cmluZ1tdID0gW107XG4gICAgICBjb25zdCBmYWlsZWQ6IHN0cmluZ1tdID0gW107XG4gICAgICBhd2FpdCBQcm9taXNlLmFsbChcbiAgICAgICAgT2JqZWN0LmVudHJpZXModHJhY2tzKS5tYXAoKFtrZXksIHVybF0pID0+IHtcbiAgICAgICAgICByZWdpc3RlcmVkS2V5cy5hZGQoa2V5KTtcbiAgICAgICAgICBjb25zdCB0YXNrID0gKGFzeW5jICgpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGJ5dGVzID0gYXdhaXQgZmV0Y2hCeXRlcyh1cmwpO1xuICAgICAgICAgICAgaWYgKCFieXRlcyB8fCBkaXNwb3NlZCkge1xuICAgICAgICAgICAgICBmYWlsZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoY3R4KSB7XG4gICAgICAgICAgICAgIHRyeSB7XG4gICAgICAgICAgICAgICAgY29uc3QgYnVmID0gYXdhaXQgY3R4LmRlY29kZUF1ZGlvRGF0YShieXRlcy5zbGljZSgwKSk7XG4gICAgICAgICAgICAgICAgaWYgKGRpc3Bvc2VkKSB7XG4gICAgICAgICAgICAgICAgICBmYWlsZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgICAgIH1cbiAgICAgICAgICAgICAgICBkZWNvZGVkLnNldChrZXksIGJ1Zik7XG4gICAgICAgICAgICAgICAgbG9hZGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgICByZXR1cm47XG4gICAgICAgICAgICAgIH0gY2F0Y2gge1xuICAgICAgICAgICAgICAgIGZhaWxlZC5wdXNoKGtleSk7XG4gICAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICByYXdCeXRlcy5zZXQoa2V5LCBieXRlcyk7XG4gICAgICAgICAgICBsb2FkZWQucHVzaChrZXkpO1xuICAgICAgICAgIH0pKCk7XG4gICAgICAgICAgY29uc3QgdHJhY2tlZCA9IHRhc2suZmluYWxseSgoKSA9PiB7XG4gICAgICAgICAgICBpZiAocGVuZGluZ0xvYWRzLmdldChrZXkpID09PSB0cmFja2VkKSB7XG4gICAgICAgICAgICAgIHBlbmRpbmdMb2Fkcy5kZWxldGUoa2V5KTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9KTtcbiAgICAgICAgICBwZW5kaW5nTG9hZHMuc2V0KGtleSwgdHJhY2tlZCk7XG4gICAgICAgICAgcmV0dXJuIHRyYWNrZWQ7XG4gICAgICAgIH0pLFxuICAgICAgKTtcbiAgICAgIHJldHVybiB7bG9hZGVkLCBmYWlsZWR9O1xuICAgIH0sXG4gICAgcGxheUJnbSxcbiAgICBzdG9wQmdtLFxuICAgIHBsYXlTZngoa2V5T3JVcmwsIG9wdHMgPSB7fSkge1xuICAgICAgaWYgKGRpc3Bvc2VkIHx8IG11dGVkKSByZXR1cm47XG4gICAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICAgIGlmICghYXVkaW9DdHggfHwgYXVkaW9DdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnIHx8ICFzZnhHYWluKSByZXR1cm47XG4gICAgICBjb25zdCBtaW5HYXAgPSBvcHRzLm1pbkdhcE1zID8/IGRlZmF1bHRTZnhNaW5HYXBNcztcbiAgICAgIGNvbnN0IHQgPSBub3coKTtcbiAgICAgIGNvbnN0IHByZXYgPSBsYXN0U2Z4QXQuZ2V0KGtleU9yVXJsKTtcbiAgICAgIGlmIChtaW5HYXAgPiAwICYmIHByZXYgIT09IHVuZGVmaW5lZCAmJiB0IC0gcHJldiA8IG1pbkdhcCkgcmV0dXJuO1xuICAgICAgbGFzdFNmeEF0LnNldChrZXlPclVybCwgdCk7XG5cbiAgICAgIHZvaWQgcmVzb2x2ZUJ1ZmZlcihrZXlPclVybCkudGhlbigoYnVmZmVyKSA9PiB7XG4gICAgICAgIGlmIChkaXNwb3NlZCB8fCBtdXRlZCB8fCAhYnVmZmVyIHx8ICFjdHggfHwgIXNmeEdhaW4pIHJldHVybjtcbiAgICAgICAgY29uc3Qgc291cmNlID0gY3R4LmNyZWF0ZUJ1ZmZlclNvdXJjZSgpO1xuICAgICAgICBjb25zdCBnYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgICAgc291cmNlLmJ1ZmZlciA9IGJ1ZmZlcjtcbiAgICAgICAgY29uc3QgYmFzZVJhdGUgPSBvcHRzLnJhdGUgPz8gMTtcbiAgICAgICAgY29uc3Qgaml0dGVyID0gb3B0cy5qaXR0ZXIgPz8gMDtcbiAgICAgICAgaWYgKHNvdXJjZS5wbGF5YmFja1JhdGUpIHtcbiAgICAgICAgICBzb3VyY2UucGxheWJhY2tSYXRlLnZhbHVlID1cbiAgICAgICAgICAgIGppdHRlciA+IDBcbiAgICAgICAgICAgICAgPyBNYXRoLm1heCgwLjI1LCBiYXNlUmF0ZSArIChNYXRoLnJhbmRvbSgpICogMiAtIDEpICogaml0dGVyKVxuICAgICAgICAgICAgICA6IGJhc2VSYXRlO1xuICAgICAgICB9XG4gICAgICAgIGdhaW4uZ2Fpbi52YWx1ZSA9IGNsYW1wMDEob3B0cy52b2x1bWUgPz8gMSk7XG4gICAgICAgIHNvdXJjZS5jb25uZWN0KGdhaW4pO1xuICAgICAgICBnYWluLmNvbm5lY3Qoc2Z4R2Fpbik7XG4gICAgICAgIHNvdXJjZS5zdGFydCgpO1xuICAgICAgfSk7XG4gICAgfSxcbiAgICBzZXRNdXRlZChuZXh0KSB7XG4gICAgICBtdXRlRXhwbGljaXRseVNldCA9IHRydWU7XG4gICAgICBtdXRlZCA9IEJvb2xlYW4obmV4dCk7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIGlmIChtdXRlU3RvcmFnZUtleSkgd3JpdGVTYXZlZE11dGUobXV0ZVN0b3JhZ2VLZXksIG11dGVkKTtcbiAgICB9LFxuICAgIHRvZ2dsZU11dGUoKSB7XG4gICAgICBtdXRlRXhwbGljaXRseVNldCA9IHRydWU7XG4gICAgICBtdXRlZCA9ICFtdXRlZDtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgICAgaWYgKG11dGVTdG9yYWdlS2V5KSB3cml0ZVNhdmVkTXV0ZShtdXRlU3RvcmFnZUtleSwgbXV0ZWQpO1xuICAgICAgcmV0dXJuIG11dGVkO1xuICAgIH0sXG4gICAgaXNNdXRlZDogKCkgPT4gbXV0ZWQsXG4gICAgc2V0QmdtVm9sdW1lKHZvbHVtZSkge1xuICAgICAgYmdtVm9sdW1lID0gY2xhbXAwMSh2b2x1bWUpO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgfSxcbiAgICBzZXRTZnhWb2x1bWUodm9sdW1lKSB7XG4gICAgICBzZnhWb2x1bWUgPSBjbGFtcDAxKHZvbHVtZSk7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICB9LFxuICAgIGRpc3Bvc2UoKSB7XG4gICAgICBkaXNwb3NlZCA9IHRydWU7XG4gICAgICBzdG9wQmdtKCk7XG4gICAgICBhYm9ydC5hYm9ydCgpO1xuICAgICAgY29uc3QgdG9DbG9zZSA9IGN0eDtcbiAgICAgIGN0eCA9IG51bGw7XG4gICAgICBtYXN0ZXJHYWluID0gbnVsbDtcbiAgICAgIGJnbUdhaW4gPSBudWxsO1xuICAgICAgc2Z4R2FpbiA9IG51bGw7XG4gICAgICB2b2lkIHRvQ2xvc2U/LmNsb3NlPy4oKS5jYXRjaCgoKSA9PiB7fSk7XG4gICAgfSxcbiAgfTtcbn1cbiIsICJpbXBvcnQgeyBjcmVhdGVBdWRpbyB9IGZyb20gJ0BwaWxsb3dmb3J0L3dlYi1raXQvYXVkaW8nO1xuXG5jb25zdCBUUkFDS1M6IFJlY29yZDxzdHJpbmcsIHN0cmluZz4gPSB7XG4gIGJnbTogJ2Fzc2V0cy9hdWRpby9iZ21fcGFyaXMubXAzJyxcbiAgc3RlcDogJ2Fzc2V0cy9hdWRpby9zZnhfc3RlcC53YXYnLFxuICBqdW1wOiAnYXNzZXRzL2F1ZGlvL3NmeF9qdW1wLndhdicsXG4gIGRvZGdlOiAnYXNzZXRzL2F1ZGlvL3NmeF9kb2RnZS53YXYnLFxuICBiYXJrOiAnYXNzZXRzL2F1ZGlvL3NmeF9iYXJrLndhdicsXG4gIGNyb2lzc2FudDogJ2Fzc2V0cy9hdWRpby9zZnhfY3JvaXNzYW50LndhdicsXG4gIGZsb3VyOiAnYXNzZXRzL2F1ZGlvL3NmeF9mbG91cl9wb29mLndhdicsXG4gIHN3aW5nOiAnYXNzZXRzL2F1ZGlvL3NmeF9iYWd1ZXR0ZV9zd2luZy53YXYnLFxuICBoaXQ6ICdhc3NldHMvYXVkaW8vc2Z4X2JhZ3VldHRlX2hpdC53YXYnLFxuICBodXJ0OiAnYXNzZXRzL2F1ZGlvL3NmeF9odXJ0LndhdicsXG4gIHJhdDogJ2Fzc2V0cy9hdWRpby9zZnhfcmF0X3NxdWVhay53YXYnLFxuICBncm9hbjogJ2Fzc2V0cy9hdWRpby9zZnhfem9tYmllX2dyb2FuLndhdicsXG4gIGNyYWZ0OiAnYXNzZXRzL2F1ZGlvL3NmeF9jcmFmdC53YXYnLFxuICBzaXJlbjogJ2Fzc2V0cy9hdWRpby9zZnhfc2lyZW4ud2F2JyxcbiAgbGV2ZWxDbGVhcjogJ2Fzc2V0cy9hdWRpby9zZnhfbGV2ZWxfY2xlYXIud2F2JyxcbiAgdmljdG9yeTogJ2Fzc2V0cy9hdWRpby9zZnhfdmljdG9yeS53YXYnLFxuICBnYW1lb3ZlcjogJ2Fzc2V0cy9hdWRpby9zZnhfZ2FtZW92ZXIud2F2Jyxcbn07XG5cbmV4cG9ydCBjbGFzcyBHYW1lQXVkaW8ge1xuICBwcml2YXRlIG1nciA9IGNyZWF0ZUF1ZGlvKHtcbiAgICBiZ21Wb2x1bWU6IDAuMzQsXG4gICAgc2Z4Vm9sdW1lOiAwLjcyLFxuICAgIG11dGVTdG9yYWdlS2V5OiAnYmFndWV0dGVfYmFya19tdXRlZCcsXG4gICAgZGVmYXVsdFNmeE1pbkdhcE1zOiA0NSxcbiAgfSk7XG4gIHByaXZhdGUgbG9hZGVkID0gZmFsc2U7XG4gIHByaXZhdGUgYmdtUGxheWluZyA9IGZhbHNlO1xuXG4gIGFzeW5jIHByZWxvYWQoKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgaWYgKHRoaXMubG9hZGVkKSByZXR1cm47XG4gICAgdGhpcy5sb2FkZWQgPSB0cnVlO1xuICAgIHRyeSB7XG4gICAgICBhd2FpdCB0aGlzLm1nci5sb2FkKFRSQUNLUyk7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBTYWZlIGZhbGxiYWNrIGlmIGF1ZGlvIGZhaWxzIGluIGhlYWRsZXNzIGVudmlyb25tZW50XG4gICAgfVxuICB9XG5cbiAgdW5sb2NrQW5kU3RhcnRCZ20oKTogdm9pZCB7XG4gICAgdHJ5IHtcbiAgICAgIHRoaXMubWdyLnVubG9jaygpO1xuICAgICAgaWYgKCF0aGlzLmJnbVBsYXlpbmcpIHtcbiAgICAgICAgdGhpcy5iZ21QbGF5aW5nID0gdHJ1ZTtcbiAgICAgICAgdGhpcy5tZ3IucGxheUJnbSgnYmdtJywgeyBsb29wOiB0cnVlLCB2b2x1bWU6IDAuMzQsIGZhZGVNczogNjAwIH0pO1xuICAgICAgfVxuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gSWdub3JlIGF1dG9wbGF5IGVycm9yc1xuICAgIH1cbiAgfVxuXG4gIHBsYXlTZngoXG4gICAga2V5OiBrZXlvZiB0eXBlb2YgVFJBQ0tTLFxuICAgIG9wdHM/OiB7IHZvbHVtZT86IG51bWJlcjsgcmF0ZT86IG51bWJlcjsgaml0dGVyPzogbnVtYmVyOyBtaW5HYXBNcz86IG51bWJlciB9XG4gICk6IHZvaWQge1xuICAgIHRyeSB7XG4gICAgICB0aGlzLm1nci5wbGF5U2Z4KGtleSwgb3B0cyk7XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBJZ25vcmUgYXVkaW8gZXJyb3JzXG4gICAgfVxuICB9XG5cbiAgdG9nZ2xlTXV0ZSgpOiBib29sZWFuIHtcbiAgICB0aGlzLm1nci50b2dnbGVNdXRlKCk7XG4gICAgcmV0dXJuIHRoaXMubWdyLmlzTXV0ZWQoKTtcbiAgfVxuXG4gIGlzTXV0ZWQoKTogYm9vbGVhbiB7XG4gICAgcmV0dXJuIHRoaXMubWdyLmlzTXV0ZWQoKTtcbiAgfVxuXG4gIGRpc3Bvc2UoKTogdm9pZCB7XG4gICAgdGhpcy5tZ3IuZGlzcG9zZSgpO1xuICB9XG59XG4iLCAiaW1wb3J0ICogYXMgVEhSRUUgZnJvbSAndGhyZWUnO1xuaW1wb3J0IHR5cGUgeyBBQUJCLCBFbmVteUtpbmQsIEVuZW15U3Bhd25EZWYsIFBpY2t1cERlZiwgUGlja3VwS2luZCB9IGZyb20gJy4vdHlwZXMnO1xuaW1wb3J0IHsgY2xvbmVDaGFyYWN0ZXIsIGNsb25lUHJvcCwgdHlwZSBMb2FkZWRBc3NldHMgfSBmcm9tICcuL21vZGVscyc7XG5cbi8vIFNoYXJlZCBjb250YWN0LXNoYWRvdyBtYXRlcmlhbCAoZ3JvdW5kZWQgYmxvYiBBTyB1bmRlciBldmVyeSBtb3ZpbmcgY2hhcmFjdGVyKVxuY29uc3QgY29udGFjdFNoYWRvd0dlbyA9IG5ldyBUSFJFRS5QbGFuZUdlb21ldHJ5KDEuMywgMS4zKTtcbmNvbnRhY3RTaGFkb3dHZW8ucm90YXRlWCgtTWF0aC5QSSAvIDIpO1xuY29uc3QgY29udGFjdFNoYWRvd01hdCA9IG5ldyBUSFJFRS5TaGFkZXJNYXRlcmlhbCh7XG4gIHRyYW5zcGFyZW50OiB0cnVlLFxuICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgcG9seWdvbk9mZnNldDogdHJ1ZSxcbiAgcG9seWdvbk9mZnNldEZhY3RvcjogLTEsXG4gIHVuaWZvcm1zOiB7IHVPcGFjaXR5OiB7IHZhbHVlOiAwLjQ1IH0gfSxcbiAgdmVydGV4U2hhZGVyOiBgXG4gICAgdmFyeWluZyB2ZWMyIHZVdjtcbiAgICB2b2lkIG1haW4oKSB7XG4gICAgICB2VXYgPSB1djtcbiAgICAgIGdsX1Bvc2l0aW9uID0gcHJvamVjdGlvbk1hdHJpeCAqIG1vZGVsVmlld01hdHJpeCAqIHZlYzQocG9zaXRpb24sIDEuMCk7XG4gICAgfVxuICBgLFxuICBmcmFnbWVudFNoYWRlcjogYFxuICAgIHVuaWZvcm0gZmxvYXQgdU9wYWNpdHk7XG4gICAgdmFyeWluZyB2ZWMyIHZVdjtcbiAgICB2b2lkIG1haW4oKSB7XG4gICAgICBmbG9hdCBkID0gbGVuZ3RoKHZVdiAtIDAuNSkgKiAyLjA7XG4gICAgICBmbG9hdCBhbHBoYSA9ICgxLjAgLSBzbW9vdGhzdGVwKDAuMTUsIDEuMCwgZCkpICogdU9wYWNpdHk7XG4gICAgICBnbF9GcmFnQ29sb3IgPSB2ZWM0KDAuMDMsIDAuMDQsIDAuMDgsIGFscGhhKTtcbiAgICB9XG4gIGAsXG59KTtcblxuZXhwb3J0IGZ1bmN0aW9uIG1ha2VDb250YWN0U2hhZG93KHNjYWxlID0gMS4wKTogVEhSRUUuTWVzaCB7XG4gIGNvbnN0IG0gPSBuZXcgVEhSRUUuTWVzaChjb250YWN0U2hhZG93R2VvLCBjb250YWN0U2hhZG93TWF0KTtcbiAgbS5zY2FsZS5zZXRTY2FsYXIoc2NhbGUpO1xuICBtLnBvc2l0aW9uLnkgPSAwLjAyNTtcbiAgcmV0dXJuIG07XG59XG5cbi8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbi8vIFZGWCBTWVNURU0gKEZsb3VyIHNtb2tlIGNsb3VkcywgYmFndWV0dGUgd29vZGVuLXNuYXAgY3J1bWJzLCBzcGFya2xlcylcbi8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbmludGVyZmFjZSBQYXJ0aWNsZSB7XG4gIG1lc2g6IFRIUkVFLk1lc2g7XG4gIHZ4OiBudW1iZXI7XG4gIHZ5OiBudW1iZXI7XG4gIHZ6OiBudW1iZXI7XG4gIGxpZmU6IG51bWJlcjtcbiAgbWF4TGlmZTogbnVtYmVyO1xuICBncm93OiBudW1iZXI7XG4gIGdyYXZpdHk6IG51bWJlcjtcbn1cblxuZXhwb3J0IGNsYXNzIFZmeFN5c3RlbSB7XG4gIHJlYWRvbmx5IGdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHByaXZhdGUgcGFydGljbGVzOiBQYXJ0aWNsZVtdID0gW107XG4gIHByaXZhdGUgZmxvdXJHZW8gPSBuZXcgVEhSRUUuU3BoZXJlR2VvbWV0cnkoMC40NSwgOCwgOCk7XG4gIHByaXZhdGUgY3J1bWJHZW8gPSBuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4xMiwgMC4wOCwgMC4xMik7XG4gIHByaXZhdGUgZmxvdXJNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIGNvbG9yOiAweGZiZjhmMCxcbiAgICByb3VnaG5lc3M6IDAuOTUsXG4gICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgb3BhY2l0eTogMC44OCxcbiAgfSk7XG4gIHByaXZhdGUgY3J1bWJNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIGNvbG9yOiAweGUzYTg0YSxcbiAgICByb3VnaG5lc3M6IDAuNjUsXG4gIH0pO1xuICBwcml2YXRlIGhlYWxNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIGNvbG9yOiAweDVjZjJjOCxcbiAgICBlbWlzc2l2ZTogMHgyZWU2YzUsXG4gICAgZW1pc3NpdmVJbnRlbnNpdHk6IDEuOCxcbiAgfSk7XG5cbiAgc3Bhd25GbG91ckJ1cnN0KHg6IG51bWJlciwgeTogbnVtYmVyLCB6OiBudW1iZXIpOiB2b2lkIHtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDE2OyBpKyspIHtcbiAgICAgIGNvbnN0IGFuZyA9IChpIC8gMTYpICogTWF0aC5QSSAqIDIgKyBNYXRoLnJhbmRvbSgpICogMC40O1xuICAgICAgY29uc3Qgc3BkID0gMi4wICsgTWF0aC5yYW5kb20oKSAqIDMuODtcbiAgICAgIGNvbnN0IG1lc2ggPSBuZXcgVEhSRUUuTWVzaCh0aGlzLmZsb3VyR2VvLCB0aGlzLmZsb3VyTWF0KTtcbiAgICAgIG1lc2gucG9zaXRpb24uc2V0KHgsIHkgKyAwLjUsIHopO1xuICAgICAgbWVzaC5zY2FsZS5zZXRTY2FsYXIoMC42ICsgTWF0aC5yYW5kb20oKSAqIDAuNyk7XG4gICAgICB0aGlzLmdyb3VwLmFkZChtZXNoKTtcbiAgICAgIHRoaXMucGFydGljbGVzLnB1c2goe1xuICAgICAgICBtZXNoLFxuICAgICAgICB2eDogTWF0aC5jb3MoYW5nKSAqIHNwZCxcbiAgICAgICAgdnk6IDEuMiArIE1hdGgucmFuZG9tKCkgKiAyLjQsXG4gICAgICAgIHZ6OiBNYXRoLnNpbihhbmcpICogc3BkLFxuICAgICAgICBsaWZlOiAwLFxuICAgICAgICBtYXhMaWZlOiAxLjEgKyBNYXRoLnJhbmRvbSgpICogMC43LFxuICAgICAgICBncm93OiAyLjIsXG4gICAgICAgIGdyYXZpdHk6IC0xLjIsXG4gICAgICB9KTtcbiAgICB9XG4gIH1cblxuICBzcGF3bkJhZ3VldHRlSW1wYWN0KHg6IG51bWJlciwgeTogbnVtYmVyLCB6OiBudW1iZXIpOiB2b2lkIHtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDEyOyBpKyspIHtcbiAgICAgIGNvbnN0IGFuZyA9IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMjtcbiAgICAgIGNvbnN0IHNwZCA9IDMuMCArIE1hdGgucmFuZG9tKCkgKiA0LjU7XG4gICAgICBjb25zdCBtZXNoID0gbmV3IFRIUkVFLk1lc2godGhpcy5jcnVtYkdlbywgdGhpcy5jcnVtYk1hdCk7XG4gICAgICBtZXNoLnBvc2l0aW9uLnNldCh4LCB5ICsgMC45LCB6KTtcbiAgICAgIHRoaXMuZ3JvdXAuYWRkKG1lc2gpO1xuICAgICAgdGhpcy5wYXJ0aWNsZXMucHVzaCh7XG4gICAgICAgIG1lc2gsXG4gICAgICAgIHZ4OiBNYXRoLmNvcyhhbmcpICogc3BkLFxuICAgICAgICB2eTogMi41ICsgTWF0aC5yYW5kb20oKSAqIDMuMCxcbiAgICAgICAgdno6IE1hdGguc2luKGFuZykgKiBzcGQsXG4gICAgICAgIGxpZmU6IDAsXG4gICAgICAgIG1heExpZmU6IDAuNDggKyBNYXRoLnJhbmRvbSgpICogMC4yNSxcbiAgICAgICAgZ3JvdzogLTAuNixcbiAgICAgICAgZ3Jhdml0eTogLTE0LjAsXG4gICAgICB9KTtcbiAgICB9XG4gIH1cblxuICBzcGF3bkhlYWxTcGFya2xlKHg6IG51bWJlciwgeTogbnVtYmVyLCB6OiBudW1iZXIpOiB2b2lkIHtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDEwOyBpKyspIHtcbiAgICAgIGNvbnN0IGFuZyA9IChpIC8gMTApICogTWF0aC5QSSAqIDI7XG4gICAgICBjb25zdCBtZXNoID0gbmV3IFRIUkVFLk1lc2godGhpcy5jcnVtYkdlbywgdGhpcy5oZWFsTWF0KTtcbiAgICAgIG1lc2gucG9zaXRpb24uc2V0KHggKyBNYXRoLmNvcyhhbmcpICogMC40LCB5ICsgMC42LCB6ICsgTWF0aC5zaW4oYW5nKSAqIDAuNCk7XG4gICAgICB0aGlzLmdyb3VwLmFkZChtZXNoKTtcbiAgICAgIHRoaXMucGFydGljbGVzLnB1c2goe1xuICAgICAgICBtZXNoLFxuICAgICAgICB2eDogTWF0aC5jb3MoYW5nKSAqIDEuMSxcbiAgICAgICAgdnk6IDIuNiArIE1hdGgucmFuZG9tKCkgKiAxLjUsXG4gICAgICAgIHZ6OiBNYXRoLnNpbihhbmcpICogMS4xLFxuICAgICAgICBsaWZlOiAwLFxuICAgICAgICBtYXhMaWZlOiAwLjYsXG4gICAgICAgIGdyb3c6IC0wLjUsXG4gICAgICAgIGdyYXZpdHk6IC0xLjAsXG4gICAgICB9KTtcbiAgICB9XG4gIH1cblxuICB1cGRhdGUoZHQ6IG51bWJlcik6IHZvaWQge1xuICAgIGZvciAobGV0IGkgPSB0aGlzLnBhcnRpY2xlcy5sZW5ndGggLSAxOyBpID49IDA7IGktLSkge1xuICAgICAgY29uc3QgcCA9IHRoaXMucGFydGljbGVzW2ldO1xuICAgICAgcC5saWZlICs9IGR0O1xuICAgICAgaWYgKHAubGlmZSA+PSBwLm1heExpZmUpIHtcbiAgICAgICAgdGhpcy5ncm91cC5yZW1vdmUocC5tZXNoKTtcbiAgICAgICAgdGhpcy5wYXJ0aWNsZXMuc3BsaWNlKGksIDEpO1xuICAgICAgICBjb250aW51ZTtcbiAgICAgIH1cbiAgICAgIHAudnkgKz0gcC5ncmF2aXR5ICogZHQ7XG4gICAgICBwLm1lc2gucG9zaXRpb24ueCArPSBwLnZ4ICogZHQ7XG4gICAgICBwLm1lc2gucG9zaXRpb24ueSArPSBwLnZ5ICogZHQ7XG4gICAgICBwLm1lc2gucG9zaXRpb24ueiArPSBwLnZ6ICogZHQ7XG4gICAgICBwLnZ4ICo9IDEgLSBNYXRoLm1pbigwLjksIGR0ICogMi41KTtcbiAgICAgIHAudnogKj0gMSAtIE1hdGgubWluKDAuOSwgZHQgKiAyLjUpO1xuICAgICAgcC5tZXNoLnJvdGF0aW9uLnggKz0gZHQgKiA0O1xuICAgICAgcC5tZXNoLnJvdGF0aW9uLnkgKz0gZHQgKiA1O1xuICAgICAgY29uc3QgdCA9IHAubGlmZSAvIHAubWF4TGlmZTtcbiAgICAgIGNvbnN0IHMgPSBNYXRoLm1heCgwLjA1LCAxLjAgKyBwLmdyb3cgKiB0ICogKDEuMCAtIHQgKiAwLjQpKTtcbiAgICAgIHAubWVzaC5zY2FsZS5zZXRTY2FsYXIocyAqICgxLjAgLSB0ICogMC42NSkpO1xuICAgIH1cbiAgfVxuXG4gIGNsZWFyKCk6IHZvaWQge1xuICAgIGZvciAoY29uc3QgcCBvZiB0aGlzLnBhcnRpY2xlcykge1xuICAgICAgdGhpcy5ncm91cC5yZW1vdmUocC5tZXNoKTtcbiAgICB9XG4gICAgdGhpcy5wYXJ0aWNsZXMubGVuZ3RoID0gMDtcbiAgfVxufVxuXG4vLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG4vLyBGTE9VUiBQUk9KRUNUSUxFXG4vLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG5leHBvcnQgaW50ZXJmYWNlIEZsb3VyUHJvamVjdGlsZSB7XG4gIG1lc2g6IFRIUkVFLk9iamVjdDNEO1xuICB2eDogbnVtYmVyO1xuICB2eTogbnVtYmVyO1xuICB2ejogbnVtYmVyO1xuICBsaWZlOiBudW1iZXI7XG59XG5cbi8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbi8vIFBJQ0tVUCBFTlRJVFlcbi8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbmV4cG9ydCBpbnRlcmZhY2UgUGlja3VwSW5zdGFuY2Uge1xuICBkZWY6IFBpY2t1cERlZjtcbiAgcm9vdDogVEhSRUUuR3JvdXA7XG4gIGNvbGxlY3RlZDogYm9vbGVhbjtcbiAgYmVpbmdGZXRjaGVkOiBib29sZWFuO1xuICByaW5nOiBUSFJFRS5NZXNoO1xufVxuXG5leHBvcnQgZnVuY3Rpb24gY3JlYXRlUGlja3VwSW5zdGFuY2UoYXNzZXRzOiBMb2FkZWRBc3NldHMsIGRlZjogUGlja3VwRGVmKTogUGlja3VwSW5zdGFuY2Uge1xuICBjb25zdCByb290ID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHJvb3QucG9zaXRpb24uc2V0KGRlZi54LCBkZWYueSwgZGVmLnopO1xuXG4gIGxldCBwcm9wTmFtZSA9ICdDcm9pc3NhbnQnO1xuICBsZXQgcmluZ0NvbG9yID0gMHhmZmJkNGE7XG4gIGlmIChkZWYua2luZCA9PT0gJ2Zsb3VyJykge1xuICAgIHByb3BOYW1lID0gJ0Zsb3VyUGFjayc7XG4gICAgcmluZ0NvbG9yID0gMHhmNWViZDY7XG4gIH0gZWxzZSBpZiAoZGVmLmtpbmQgPT09ICdzdXBwbHknKSB7XG4gICAgcHJvcE5hbWUgPSAnRmxvdXJQYWNrJztcbiAgICByaW5nQ29sb3IgPSAweDdkZDNmYztcbiAgfSBlbHNlIGlmIChkZWYua2luZCA9PT0gJ2JhZ3VldHRlJykge1xuICAgIHByb3BOYW1lID0gJ1N0YWxlQmFndWV0dGUnO1xuICAgIHJpbmdDb2xvciA9IDB4ZmY5ZjM4O1xuICB9XG5cbiAgY29uc3QgbWVzaCA9IGNsb25lUHJvcChhc3NldHMsIHByb3BOYW1lKTtcbiAgaWYgKGRlZi5raW5kID09PSAnc3VwcGx5Jykge1xuICAgIG1lc2guc2NhbGUuc2V0U2NhbGFyKDAuNzUpO1xuICB9IGVsc2UgaWYgKGRlZi5raW5kID09PSAnY3JvaXNzYW50Jykge1xuICAgIG1lc2guc2NhbGUuc2V0U2NhbGFyKDEuMzUpO1xuICB9IGVsc2UgaWYgKGRlZi5raW5kID09PSAnYmFndWV0dGUnKSB7XG4gICAgbWVzaC5zY2FsZS5zZXRTY2FsYXIoMS4yNSk7XG4gICAgbWVzaC5yb3RhdGlvbi56ID0gMC42NTtcbiAgfVxuICByb290LmFkZChtZXNoKTtcblxuICBjb25zdCByaW5nID0gbmV3IFRIUkVFLk1lc2goXG4gICAgbmV3IFRIUkVFLlRvcnVzR2VvbWV0cnkoZGVmLmtpbmQgPT09ICdiYWd1ZXR0ZScgPyAwLjcyIDogMC40OCwgMC4wNSwgOCwgMjIpLFxuICAgIG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogcmluZ0NvbG9yLFxuICAgICAgZW1pc3NpdmU6IHJpbmdDb2xvcixcbiAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAxLjUsXG4gICAgfSlcbiAgKTtcbiAgcmluZy5yb3RhdGlvbi54ID0gTWF0aC5QSSAvIDI7XG4gIHJpbmcucG9zaXRpb24ueSA9IC0wLjE1O1xuICByb290LmFkZChyaW5nKTtcblxuICByZXR1cm4geyBkZWYsIHJvb3QsIGNvbGxlY3RlZDogZmFsc2UsIGJlaW5nRmV0Y2hlZDogZmFsc2UsIHJpbmcgfTtcbn1cblxuLy8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PVxuLy8gUExBWUVSIEVOVElUWSAoU3R5bGl6ZWQgQ291cmllcilcbi8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbmV4cG9ydCBjbGFzcyBQbGF5ZXJFbnRpdHkge1xuICByZWFkb25seSByb290ID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHJlYWRvbmx5IG1vZGVsOiBUSFJFRS5Hcm91cDtcbiAgcmVhZG9ubHkgc2hhZG93OiBUSFJFRS5NZXNoO1xuICBwcml2YXRlIHRvcnNvOiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIHByaXZhdGUgaGVhZDogVEhSRUUuT2JqZWN0M0QgfCBudWxsO1xuICBwcml2YXRlIGFybUw6IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgcHJpdmF0ZSBhcm1SOiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIHByaXZhdGUgbGVnTDogVEhSRUUuT2JqZWN0M0QgfCBudWxsO1xuICBwcml2YXRlIGxlZ1I6IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgcHJpdmF0ZSBiYWd1ZXR0ZU1lc2g6IFRIUkVFLk9iamVjdDNEO1xuXG4gIHggPSAwO1xuICB5ID0gMDtcbiAgeiA9IDA7XG4gIHZ4ID0gMDtcbiAgdnkgPSAwO1xuICB2eiA9IDA7XG4gIHlhdyA9IDA7IC8vIDAgPSBmYWNpbmcgLVpcbiAgZ3JvdW5kZWQgPSB0cnVlO1xuICBjb3lvdGVUaW1lciA9IDA7XG5cbiAgaHAgPSAxMDA7XG4gIG1heEhwID0gMTAwO1xuICBpbnZ1bG5UaW1lciA9IDA7XG4gIGRvZGdlVGltZXIgPSAwO1xuICBkb2RnZUNvb2xkb3duID0gMDtcbiAgc3dpbmdUaW1lciA9IDA7XG4gIHN3aW5nQ29vbGRvd24gPSAwO1xuICBzd2luZ0hpdEFwcGxpZWQgPSBmYWxzZTtcbiAgaGFzQmFndWV0dGUgPSBmYWxzZTtcbiAgd2Fsa1BoYXNlID0gMDtcbiAgc3RlcFRpbWVyID0gMDtcblxuICBjb25zdHJ1Y3Rvcihhc3NldHM6IExvYWRlZEFzc2V0cykge1xuICAgIHRoaXMubW9kZWwgPSBjbG9uZUNoYXJhY3Rlcihhc3NldHMuY291cmllciwgdHJ1ZSk7XG4gICAgdGhpcy5yb290LmFkZCh0aGlzLm1vZGVsKTtcbiAgICB0aGlzLnNoYWRvdyA9IG1ha2VDb250YWN0U2hhZG93KDEuMSk7XG4gICAgdGhpcy5yb290LmFkZCh0aGlzLnNoYWRvdyk7XG5cbiAgICB0aGlzLnRvcnNvID0gdGhpcy5tb2RlbC5nZXRPYmplY3RCeU5hbWUoJ1RvcnNvJykgPz8gbnVsbDtcbiAgICB0aGlzLmhlYWQgPSB0aGlzLm1vZGVsLmdldE9iamVjdEJ5TmFtZSgnSGVhZCcpID8/IG51bGw7XG4gICAgdGhpcy5hcm1MID0gdGhpcy5tb2RlbC5nZXRPYmplY3RCeU5hbWUoJ0FybUwnKSA/PyBudWxsO1xuICAgIHRoaXMuYXJtUiA9IHRoaXMubW9kZWwuZ2V0T2JqZWN0QnlOYW1lKCdBcm1SJykgPz8gbnVsbDtcbiAgICB0aGlzLmxlZ0wgPSB0aGlzLm1vZGVsLmdldE9iamVjdEJ5TmFtZSgnTGVnTCcpID8/IG51bGw7XG4gICAgdGhpcy5sZWdSID0gdGhpcy5tb2RlbC5nZXRPYmplY3RCeU5hbWUoJ0xlZ1InKSA/PyBudWxsO1xuXG4gICAgdGhpcy5iYWd1ZXR0ZU1lc2ggPSBjbG9uZVByb3AoYXNzZXRzLCAnU3RhbGVCYWd1ZXR0ZScpO1xuICAgIHRoaXMuYmFndWV0dGVNZXNoLnNjYWxlLnNldFNjYWxhcigxLjA1KTtcbiAgICB0aGlzLmJhZ3VldHRlTWVzaC5yb3RhdGlvbi5zZXQoLU1hdGguUEkgLyAyLCAwLCAwKTtcbiAgICB0aGlzLmJhZ3VldHRlTWVzaC52aXNpYmxlID0gZmFsc2U7XG5cbiAgICBjb25zdCBzb2NrZXQgPSB0aGlzLm1vZGVsLmdldE9iamVjdEJ5TmFtZSgnQmFndWV0dGVTb2NrZXQnKSA/PyB0aGlzLmFybVI7XG4gICAgaWYgKHNvY2tldCkge1xuICAgICAgc29ja2V0LmFkZCh0aGlzLmJhZ3VldHRlTWVzaCk7XG4gICAgfVxuICB9XG5cbiAgcmVzZXQoeDogbnVtYmVyLCB5OiBudW1iZXIsIHo6IG51bWJlciwga2VlcEJhZ3VldHRlOiBib29sZWFuKTogdm9pZCB7XG4gICAgdGhpcy54ID0geDtcbiAgICB0aGlzLnkgPSB5O1xuICAgIHRoaXMueiA9IHo7XG4gICAgdGhpcy52eCA9IDA7XG4gICAgdGhpcy52eSA9IDA7XG4gICAgdGhpcy52eiA9IDA7XG4gICAgdGhpcy55YXcgPSAwO1xuICAgIHRoaXMuZ3JvdW5kZWQgPSB0cnVlO1xuICAgIHRoaXMuZG9kZ2VUaW1lciA9IDA7XG4gICAgdGhpcy5kb2RnZUNvb2xkb3duID0gMDtcbiAgICB0aGlzLnN3aW5nVGltZXIgPSAwO1xuICAgIHRoaXMuc3dpbmdDb29sZG93biA9IDA7XG4gICAgdGhpcy5pbnZ1bG5UaW1lciA9IDA7XG4gICAgdGhpcy5oYXNCYWd1ZXR0ZSA9IGtlZXBCYWd1ZXR0ZTtcbiAgICB0aGlzLmJhZ3VldHRlTWVzaC52aXNpYmxlID0ga2VlcEJhZ3VldHRlO1xuICAgIHRoaXMucm9vdC5wb3NpdGlvbi5zZXQoeCwgeSwgeik7XG4gICAgdGhpcy5tb2RlbC5yb3RhdGlvbi5zZXQoMCwgMCwgMCk7XG4gIH1cblxuICBlcXVpcEJhZ3VldHRlKCk6IHZvaWQge1xuICAgIHRoaXMuaGFzQmFndWV0dGUgPSB0cnVlO1xuICAgIHRoaXMuYmFndWV0dGVNZXNoLnZpc2libGUgPSB0cnVlO1xuICB9XG5cbiAgdHJpZ2dlclN3aW5nKCk6IGJvb2xlYW4ge1xuICAgIGlmICghdGhpcy5oYXNCYWd1ZXR0ZSB8fCB0aGlzLnN3aW5nQ29vbGRvd24gPiAwKSByZXR1cm4gZmFsc2U7XG4gICAgdGhpcy5zd2luZ1RpbWVyID0gMC4yODtcbiAgICB0aGlzLnN3aW5nQ29vbGRvd24gPSAwLjQyO1xuICAgIHRoaXMuc3dpbmdIaXRBcHBsaWVkID0gZmFsc2U7XG4gICAgcmV0dXJuIHRydWU7XG4gIH1cblxuICB0cmlnZ2VyRG9kZ2UoZGlyWDogbnVtYmVyLCBkaXJaOiBudW1iZXIpOiBib29sZWFuIHtcbiAgICBpZiAodGhpcy5kb2RnZUNvb2xkb3duID4gMCkgcmV0dXJuIGZhbHNlO1xuICAgIHRoaXMuZG9kZ2VUaW1lciA9IDAuMzA7XG4gICAgdGhpcy5kb2RnZUNvb2xkb3duID0gMC44NTtcbiAgICB0aGlzLmludnVsblRpbWVyID0gTWF0aC5tYXgodGhpcy5pbnZ1bG5UaW1lciwgMC4zNik7XG4gICAgY29uc3QgbGVuID0gTWF0aC5oeXBvdChkaXJYLCBkaXJaKTtcbiAgICBjb25zdCBmeCA9IGxlbiA+IDAuMSA/IGRpclggLyBsZW4gOiAtTWF0aC5zaW4odGhpcy55YXcpO1xuICAgIGNvbnN0IGZ6ID0gbGVuID4gMC4xID8gZGlyWiAvIGxlbiA6IC1NYXRoLmNvcyh0aGlzLnlhdyk7XG4gICAgdGhpcy52eCA9IGZ4ICogMTMuNTtcbiAgICB0aGlzLnZ6ID0gZnogKiAxMy41O1xuICAgIHRoaXMueWF3ID0gTWF0aC5hdGFuMigtZngsIC1meik7XG4gICAgcmV0dXJuIHRydWU7XG4gIH1cblxuICB1cGRhdGVQaHlzaWNzKFxuICAgIGR0OiBudW1iZXIsXG4gICAgbW92ZVg6IG51bWJlcixcbiAgICBtb3ZlWjogbnVtYmVyLFxuICAgIGp1bXBQcmVzc2VkOiBib29sZWFuLFxuICAgIGNvbGxpZGVyczogQUFCQltdLFxuICAgIG9uU3RlcDogKCkgPT4gdm9pZCxcbiAgICBvbkp1bXA6ICgpID0+IHZvaWRcbiAgKTogdm9pZCB7XG4gICAgdGhpcy5pbnZ1bG5UaW1lciA9IE1hdGgubWF4KDAsIHRoaXMuaW52dWxuVGltZXIgLSBkdCk7XG4gICAgdGhpcy5kb2RnZUNvb2xkb3duID0gTWF0aC5tYXgoMCwgdGhpcy5kb2RnZUNvb2xkb3duIC0gZHQpO1xuICAgIHRoaXMuc3dpbmdDb29sZG93biA9IE1hdGgubWF4KDAsIHRoaXMuc3dpbmdDb29sZG93biAtIGR0KTtcbiAgICBpZiAodGhpcy5zd2luZ1RpbWVyID4gMCkgdGhpcy5zd2luZ1RpbWVyID0gTWF0aC5tYXgoMCwgdGhpcy5zd2luZ1RpbWVyIC0gZHQpO1xuXG4gICAgY29uc3Qgc3BlZWQgPSA3LjQ7XG4gICAgaWYgKHRoaXMuZG9kZ2VUaW1lciA+IDApIHtcbiAgICAgIHRoaXMuZG9kZ2VUaW1lciA9IE1hdGgubWF4KDAsIHRoaXMuZG9kZ2VUaW1lciAtIGR0KTtcbiAgICB9IGVsc2Uge1xuICAgICAgY29uc3QgbGVuID0gTWF0aC5oeXBvdChtb3ZlWCwgbW92ZVopO1xuICAgICAgY29uc3QgdHggPSBsZW4gPiAwLjA1ID8gKG1vdmVYIC8gbGVuKSAqIHNwZWVkIDogMDtcbiAgICAgIGNvbnN0IHR6ID0gbGVuID4gMC4wNSA/IChtb3ZlWiAvIGxlbikgKiBzcGVlZCA6IDA7XG4gICAgICBjb25zdCBhY2NlbCA9IHRoaXMuZ3JvdW5kZWQgPyAxNiA6IDk7XG4gICAgICB0aGlzLnZ4ICs9ICh0eCAtIHRoaXMudngpICogTWF0aC5taW4oMSwgZHQgKiBhY2NlbCk7XG4gICAgICB0aGlzLnZ6ICs9ICh0eiAtIHRoaXMudnopICogTWF0aC5taW4oMSwgZHQgKiBhY2NlbCk7XG4gICAgICBpZiAobGVuID4gMC4xKSB7XG4gICAgICAgIGNvbnN0IHRhcmdldFlhdyA9IE1hdGguYXRhbjIoLXR4LCAtdHopO1xuICAgICAgICBsZXQgZGlmZiA9IHRhcmdldFlhdyAtIHRoaXMueWF3O1xuICAgICAgICB3aGlsZSAoZGlmZiA+IE1hdGguUEkpIGRpZmYgLT0gTWF0aC5QSSAqIDI7XG4gICAgICAgIHdoaWxlIChkaWZmIDwgLU1hdGguUEkpIGRpZmYgKz0gTWF0aC5QSSAqIDI7XG4gICAgICAgIHRoaXMueWF3ICs9IGRpZmYgKiBNYXRoLm1pbigxLCBkdCAqIDE0KTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBpZiAodGhpcy5ncm91bmRlZCkge1xuICAgICAgdGhpcy5jb3lvdGVUaW1lciA9IDAuMTI7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuY295b3RlVGltZXIgPSBNYXRoLm1heCgwLCB0aGlzLmNveW90ZVRpbWVyIC0gZHQpO1xuICAgIH1cblxuICAgIGlmIChqdW1wUHJlc3NlZCAmJiB0aGlzLmNveW90ZVRpbWVyID4gMCkge1xuICAgICAgdGhpcy52eSA9IDkuMjtcbiAgICAgIHRoaXMuZ3JvdW5kZWQgPSBmYWxzZTtcbiAgICAgIHRoaXMuY295b3RlVGltZXIgPSAwO1xuICAgICAgb25KdW1wKCk7XG4gICAgfVxuXG4gICAgdGhpcy52eSAtPSAyNC4wICogZHQ7XG5cbiAgICAvLyBNb3ZlICYgcmVzb2x2ZSBBQUJCIGNvbGxpc2lvbnNcbiAgICBjb25zdCByID0gMC40MjtcbiAgICBjb25zdCBoID0gMS43NTtcblxuICAgIHRoaXMueCArPSB0aGlzLnZ4ICogZHQ7XG4gICAgZm9yIChjb25zdCBjIG9mIGNvbGxpZGVycykge1xuICAgICAgaWYgKHRoaXMueSArIDAuMTUgPCBjLm1heFkgJiYgdGhpcy55ICsgaCA+IGMubWluWSAmJiB0aGlzLnogKyByID4gYy5taW5aICYmIHRoaXMueiAtIHIgPCBjLm1heFopIHtcbiAgICAgICAgaWYgKHRoaXMueCArIHIgPiBjLm1pblggJiYgdGhpcy54IC0gciA8IGMubWF4WCkge1xuICAgICAgICAgIGlmICh0aGlzLnZ4ID4gMCkgdGhpcy54ID0gYy5taW5YIC0gcjtcbiAgICAgICAgICBlbHNlIGlmICh0aGlzLnZ4IDwgMCkgdGhpcy54ID0gYy5tYXhYICsgcjtcbiAgICAgICAgICB0aGlzLnZ4ID0gMDtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIHRoaXMueiArPSB0aGlzLnZ6ICogZHQ7XG4gICAgZm9yIChjb25zdCBjIG9mIGNvbGxpZGVycykge1xuICAgICAgaWYgKHRoaXMueSArIDAuMTUgPCBjLm1heFkgJiYgdGhpcy55ICsgaCA+IGMubWluWSAmJiB0aGlzLnggKyByID4gYy5taW5YICYmIHRoaXMueCAtIHIgPCBjLm1heFgpIHtcbiAgICAgICAgaWYgKHRoaXMueiArIHIgPiBjLm1pblogJiYgdGhpcy56IC0gciA8IGMubWF4Wikge1xuICAgICAgICAgIGlmICh0aGlzLnZ6ID4gMCkgdGhpcy56ID0gYy5taW5aIC0gcjtcbiAgICAgICAgICBlbHNlIGlmICh0aGlzLnZ6IDwgMCkgdGhpcy56ID0gYy5tYXhaICsgcjtcbiAgICAgICAgICB0aGlzLnZ6ID0gMDtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIHRoaXMueSArPSB0aGlzLnZ5ICogZHQ7XG4gICAgdGhpcy5ncm91bmRlZCA9IGZhbHNlO1xuICAgIGZvciAoY29uc3QgYyBvZiBjb2xsaWRlcnMpIHtcbiAgICAgIGlmICh0aGlzLnggKyByID4gYy5taW5YICYmIHRoaXMueCAtIHIgPCBjLm1heFggJiYgdGhpcy56ICsgciA+IGMubWluWiAmJiB0aGlzLnogLSByIDwgYy5tYXhaKSB7XG4gICAgICAgIGlmICh0aGlzLnZ5IDw9IDAgJiYgdGhpcy55IDw9IGMubWF4WSAmJiB0aGlzLnkgPj0gYy5tYXhZIC0gMC44NSkge1xuICAgICAgICAgIHRoaXMueSA9IGMubWF4WTtcbiAgICAgICAgICB0aGlzLnZ5ID0gMDtcbiAgICAgICAgICB0aGlzLmdyb3VuZGVkID0gdHJ1ZTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIC8vIFByb2NlZHVyYWwgUGl4YXItaW5zcGlyZWQgc25hcHB5IHNxdWFzaC1hbmQtc3RyZXRjaCBhbmltYXRpb25cbiAgICBjb25zdCBoU3BlZWQgPSBNYXRoLmh5cG90KHRoaXMudngsIHRoaXMudnopO1xuICAgIGlmICh0aGlzLmdyb3VuZGVkICYmIGhTcGVlZCA+IDAuNiAmJiB0aGlzLmRvZGdlVGltZXIgPD0gMCkge1xuICAgICAgdGhpcy53YWxrUGhhc2UgKz0gZHQgKiBoU3BlZWQgKiAxLjY1O1xuICAgICAgdGhpcy5zdGVwVGltZXIgLT0gZHQ7XG4gICAgICBpZiAodGhpcy5zdGVwVGltZXIgPD0gMCkge1xuICAgICAgICB0aGlzLnN0ZXBUaW1lciA9IDAuMjg7XG4gICAgICAgIG9uU3RlcCgpO1xuICAgICAgfVxuICAgIH0gZWxzZSBpZiAodGhpcy5ncm91bmRlZCkge1xuICAgICAgdGhpcy53YWxrUGhhc2UgKz0gZHQgKiAyLjI7XG4gICAgfVxuXG4gICAgY29uc3Qgc3RyaWRlID0gdGhpcy5ncm91bmRlZCA/IE1hdGgubWluKDEsIGhTcGVlZCAvIDYuNSkgOiAwLjI1O1xuICAgIGNvbnN0IHN3aW5nID0gTWF0aC5zaW4odGhpcy53YWxrUGhhc2UpICogMC43OCAqIHN0cmlkZTtcbiAgICBpZiAodGhpcy5sZWdMKSB0aGlzLmxlZ0wucm90YXRpb24ueCA9IHN3aW5nO1xuICAgIGlmICh0aGlzLmxlZ1IpIHRoaXMubGVnUi5yb3RhdGlvbi54ID0gLXN3aW5nO1xuICAgIGlmICh0aGlzLmFybUwpIHRoaXMuYXJtTC5yb3RhdGlvbi54ID0gLXN3aW5nICogMC44NTtcblxuICAgIGlmICh0aGlzLmFybVIpIHtcbiAgICAgIGlmICh0aGlzLnN3aW5nVGltZXIgPiAwKSB7XG4gICAgICAgIGNvbnN0IHAgPSAxLjAgLSB0aGlzLnN3aW5nVGltZXIgLyAwLjI4O1xuICAgICAgICAvLyBFbmVyZ2V0aWMgaG9yaXpvbnRhbC9vdmVyaGVhZCBiYWd1ZXR0ZSB3aGFjayFcbiAgICAgICAgdGhpcy5hcm1SLnJvdGF0aW9uLnggPSAtMS42ICsgTWF0aC5zaW4ocCAqIE1hdGguUEkpICogMi4yO1xuICAgICAgICB0aGlzLmFybVIucm90YXRpb24ueiA9IC0wLjM1ICsgTWF0aC5jb3MocCAqIE1hdGguUEkpICogMC45O1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgdGhpcy5hcm1SLnJvdGF0aW9uLnggPSB0aGlzLmhhc0JhZ3VldHRlID8gLTAuNDUgKyBzd2luZyAqIDAuNDUgOiBzd2luZyAqIDAuODU7XG4gICAgICAgIHRoaXMuYXJtUi5yb3RhdGlvbi56ID0gMDtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBpZiAodGhpcy50b3Jzbykge1xuICAgICAgdGhpcy50b3Jzby5wb3NpdGlvbi55ID0gMC44NSArIE1hdGguYWJzKE1hdGguc2luKHRoaXMud2Fsa1BoYXNlKSkgKiAwLjA3ICogc3RyaWRlO1xuICAgICAgdGhpcy50b3Jzby5yb3RhdGlvbi54ID0gc3RyaWRlICogMC4xNDtcbiAgICAgIHRoaXMudG9yc28ucm90YXRpb24ueSA9IHRoaXMuc3dpbmdUaW1lciA+IDAgPyBNYXRoLnNpbigoMSAtIHRoaXMuc3dpbmdUaW1lciAvIDAuMjgpICogTWF0aC5QSSkgKiAwLjU1IDogMDtcbiAgICB9XG4gICAgaWYgKHRoaXMuaGVhZCkge1xuICAgICAgdGhpcy5oZWFkLnJvdGF0aW9uLnkgPSBNYXRoLnNpbih0aGlzLndhbGtQaGFzZSAqIDAuNSkgKiAwLjA4O1xuICAgIH1cblxuICAgIC8vIERvZGdlLXJvbGwgc29tZXJzYXVsdCB0aWx0ICsgc3F1YXNoLXN0cmV0Y2hcbiAgICBpZiAodGhpcy5kb2RnZVRpbWVyID4gMCkge1xuICAgICAgY29uc3QgZHAgPSAxLjAgLSB0aGlzLmRvZGdlVGltZXIgLyAwLjMwO1xuICAgICAgdGhpcy5tb2RlbC5yb3RhdGlvbi5zZXQoLWRwICogTWF0aC5QSSAqIDIsIHRoaXMueWF3LCAwKTtcbiAgICAgIHRoaXMubW9kZWwuc2NhbGUuc2V0KDEuMTIsIDAuODYsIDEuMTIpO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLm1vZGVsLnJvdGF0aW9uLnNldCgwLCB0aGlzLnlhdywgMCk7XG4gICAgICBjb25zdCBqdW1wU3RyZXRjaCA9IHRoaXMuZ3JvdW5kZWQgPyAxLjAgOiAxLjAgKyBNYXRoLm1pbigwLjE0LCBNYXRoLmFicyh0aGlzLnZ5KSAqIDAuMDE1KTtcbiAgICAgIHRoaXMubW9kZWwuc2NhbGUuc2V0KDEgLyBNYXRoLnNxcnQoanVtcFN0cmV0Y2gpLCBqdW1wU3RyZXRjaCwgMSAvIE1hdGguc3FydChqdW1wU3RyZXRjaCkpO1xuICAgIH1cblxuICAgIC8vIEJyaWVmIGZsYXNoIGR1cmluZyBpbnZ1bG5lcmFiaWxpdHlcbiAgICBjb25zdCBibGluayA9IHRoaXMuaW52dWxuVGltZXIgPiAwICYmIHRoaXMuZG9kZ2VUaW1lciA8PSAwICYmIE1hdGguZmxvb3IodGhpcy5pbnZ1bG5UaW1lciAqIDE4KSAlIDIgPT09IDA7XG4gICAgdGhpcy5tb2RlbC52aXNpYmxlID0gIWJsaW5rO1xuXG4gICAgdGhpcy5yb290LnBvc2l0aW9uLnNldCh0aGlzLngsIHRoaXMueSwgdGhpcy56KTtcbiAgICB0aGlzLnNoYWRvdy5wb3NpdGlvbi55ID0gTWF0aC5tYXgoMC4wMjUsIC10aGlzLnkgKyAwLjAyNSk7XG4gIH1cbn1cblxuLy8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PVxuLy8gRE9HIFNJREVLSUNLIChcIkJpc2N1aXRcIilcbi8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbmV4cG9ydCBjbGFzcyBEb2dFbnRpdHkge1xuICByZWFkb25seSByb290ID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHJlYWRvbmx5IG1vZGVsOiBUSFJFRS5Hcm91cDtcbiAgcHJpdmF0ZSB0YWlsOiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIHByaXZhdGUgaGVhZDogVEhSRUUuT2JqZWN0M0QgfCBudWxsO1xuICBwcml2YXRlIG1vdXRoU29ja2V0OiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIHByaXZhdGUgbGVnczogQXJyYXk8VEhSRUUuT2JqZWN0M0QgfCBudWxsPjtcblxuICB4ID0gMS40O1xuICB5ID0gMDtcbiAgeiA9IDEuMDtcbiAgeWF3ID0gMDtcbiAgc3RhdGU6ICdmb2xsb3cnIHwgJ2ZldGNoaW5nJyB8ICdyZXR1cm5pbmcnID0gJ2ZvbGxvdyc7XG4gIHRhcmdldFBpY2t1cDogUGlja3VwSW5zdGFuY2UgfCBudWxsID0gbnVsbDtcbiAgY2FycmllZE1lc2g6IFRIUkVFLk9iamVjdDNEIHwgbnVsbCA9IG51bGw7XG4gIHBoYXNlID0gMDtcbiAgYmFya0hvcCA9IDA7XG5cbiAgY29uc3RydWN0b3IocHJpdmF0ZSBhc3NldHM6IExvYWRlZEFzc2V0cykge1xuICAgIHRoaXMubW9kZWwgPSBjbG9uZUNoYXJhY3Rlcihhc3NldHMuZG9nLCBmYWxzZSk7XG4gICAgdGhpcy5yb290LmFkZCh0aGlzLm1vZGVsKTtcbiAgICB0aGlzLnJvb3QuYWRkKG1ha2VDb250YWN0U2hhZG93KDAuODUpKTtcblxuICAgIHRoaXMudGFpbCA9IHRoaXMubW9kZWwuZ2V0T2JqZWN0QnlOYW1lKCdUYWlsJykgPz8gbnVsbDtcbiAgICB0aGlzLmhlYWQgPSB0aGlzLm1vZGVsLmdldE9iamVjdEJ5TmFtZSgnSGVhZCcpID8/IG51bGw7XG4gICAgdGhpcy5tb3V0aFNvY2tldCA9IHRoaXMubW9kZWwuZ2V0T2JqZWN0QnlOYW1lKCdNb3V0aFNvY2tldCcpID8/IHRoaXMuaGVhZDtcbiAgICB0aGlzLmxlZ3MgPSBbXG4gICAgICB0aGlzLm1vZGVsLmdldE9iamVjdEJ5TmFtZSgnTGVnRkwnKSA/PyBudWxsLFxuICAgICAgdGhpcy5tb2RlbC5nZXRPYmplY3RCeU5hbWUoJ0xlZ0ZSJykgPz8gbnVsbCxcbiAgICAgIHRoaXMubW9kZWwuZ2V0T2JqZWN0QnlOYW1lKCdMZWdCTCcpID8/IG51bGwsXG4gICAgICB0aGlzLm1vZGVsLmdldE9iamVjdEJ5TmFtZSgnTGVnQlInKSA/PyBudWxsLFxuICAgIF07XG4gIH1cblxuICByZXNldCh4OiBudW1iZXIsIHk6IG51bWJlciwgejogbnVtYmVyKTogdm9pZCB7XG4gICAgdGhpcy54ID0geDtcbiAgICB0aGlzLnkgPSB5O1xuICAgIHRoaXMueiA9IHo7XG4gICAgdGhpcy55YXcgPSAwO1xuICAgIHRoaXMuc3RhdGUgPSAnZm9sbG93JztcbiAgICB0aGlzLnRhcmdldFBpY2t1cCA9IG51bGw7XG4gICAgdGhpcy5jbGVhckNhcnJpZWQoKTtcbiAgICB0aGlzLnJvb3QucG9zaXRpb24uc2V0KHgsIHksIHopO1xuICB9XG5cbiAgcHJpdmF0ZSBjbGVhckNhcnJpZWQoKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuY2FycmllZE1lc2ggJiYgdGhpcy5jYXJyaWVkTWVzaC5wYXJlbnQpIHtcbiAgICAgIHRoaXMuY2FycmllZE1lc2gucGFyZW50LnJlbW92ZSh0aGlzLmNhcnJpZWRNZXNoKTtcbiAgICB9XG4gICAgdGhpcy5jYXJyaWVkTWVzaCA9IG51bGw7XG4gIH1cblxuICBzZW5kVG9GZXRjaChwaWNrdXA6IFBpY2t1cEluc3RhbmNlKTogdm9pZCB7XG4gICAgdGhpcy5zdGF0ZSA9ICdmZXRjaGluZyc7XG4gICAgdGhpcy50YXJnZXRQaWNrdXAgPSBwaWNrdXA7XG4gICAgcGlja3VwLmJlaW5nRmV0Y2hlZCA9IHRydWU7XG4gICAgdGhpcy5iYXJrSG9wID0gMC4yNTtcbiAgfVxuXG4gIHVwZGF0ZShcbiAgICBkdDogbnVtYmVyLFxuICAgIHBsYXllclg6IG51bWJlcixcbiAgICBwbGF5ZXJZOiBudW1iZXIsXG4gICAgcGxheWVyWjogbnVtYmVyLFxuICAgIG9uRGVsaXZlcjogKGtpbmQ6IFBpY2t1cEtpbmQpID0+IHZvaWRcbiAgKTogdm9pZCB7XG4gICAgdGhpcy5waGFzZSArPSBkdCAqIDExO1xuICAgIGlmICh0aGlzLmJhcmtIb3AgPiAwKSB0aGlzLmJhcmtIb3AgPSBNYXRoLm1heCgwLCB0aGlzLmJhcmtIb3AgLSBkdCk7XG5cbiAgICBsZXQgdHggPSBwbGF5ZXJYICsgMS41O1xuICAgIGxldCB0eSA9IHBsYXllclk7XG4gICAgbGV0IHR6ID0gcGxheWVyWiArIDEuMjtcbiAgICBsZXQgbW92ZVNwZWVkID0gNy42O1xuXG4gICAgaWYgKHRoaXMuc3RhdGUgPT09ICdmZXRjaGluZycgJiYgdGhpcy50YXJnZXRQaWNrdXApIHtcbiAgICAgIHR4ID0gdGhpcy50YXJnZXRQaWNrdXAuZGVmLng7XG4gICAgICB0eSA9IE1hdGgubWF4KDAsIHRoaXMudGFyZ2V0UGlja3VwLmRlZi55IC0gMC4yNSk7XG4gICAgICB0eiA9IHRoaXMudGFyZ2V0UGlja3VwLmRlZi56O1xuICAgICAgbW92ZVNwZWVkID0gMTAuNTtcbiAgICB9IGVsc2UgaWYgKHRoaXMuc3RhdGUgPT09ICdyZXR1cm5pbmcnKSB7XG4gICAgICB0eCA9IHBsYXllclg7XG4gICAgICB0eSA9IHBsYXllclk7XG4gICAgICB0eiA9IHBsYXllclo7XG4gICAgICBtb3ZlU3BlZWQgPSAxMC41O1xuICAgIH1cblxuICAgIGNvbnN0IGR4ID0gdHggLSB0aGlzLng7XG4gICAgY29uc3QgZHogPSB0eiAtIHRoaXMuejtcbiAgICBjb25zdCBkaXN0ID0gTWF0aC5oeXBvdChkeCwgZHopO1xuXG4gICAgbGV0IG1vdmluZyA9IGZhbHNlO1xuICAgIGNvbnN0IHN0b3BEaXN0ID0gdGhpcy5zdGF0ZSA9PT0gJ2ZvbGxvdycgPyAxLjMgOiAwLjc1O1xuICAgIGlmIChkaXN0ID4gc3RvcERpc3QpIHtcbiAgICAgIG1vdmluZyA9IHRydWU7XG4gICAgICBjb25zdCBzdGVwID0gTWF0aC5taW4oZGlzdCwgbW92ZVNwZWVkICogZHQpO1xuICAgICAgdGhpcy54ICs9IChkeCAvIGRpc3QpICogc3RlcDtcbiAgICAgIHRoaXMueiArPSAoZHogLyBkaXN0KSAqIHN0ZXA7XG4gICAgICB0aGlzLnlhdyA9IE1hdGguYXRhbjIoLWR4LCAtZHopO1xuICAgIH1cblxuICAgIC8vIEFyYyBqdW1wIHdoZW4gY3Jvc3Npbmcgd2F0ZXIgb3IgYmFycmljYWRlcyBkdXJpbmcgZmV0Y2gvcmV0dXJuIVxuICAgIGNvbnN0IGp1bXBBcmMgPSB0aGlzLnN0YXRlICE9PSAnZm9sbG93JyA/IE1hdGguc2luKE1hdGgubWluKDEsIGRpc3QgLyA2KSAqIE1hdGguUEkpICogMS4xNSA6IDA7XG4gICAgY29uc3QgaG9wID0gdGhpcy5iYXJrSG9wID4gMCA/IE1hdGguc2luKCh0aGlzLmJhcmtIb3AgLyAwLjI1KSAqIE1hdGguUEkpICogMC40NSA6IDA7XG4gICAgdGhpcy55ICs9ICh0eSArIGp1bXBBcmMgKyBob3AgLSB0aGlzLnkpICogTWF0aC5taW4oMSwgZHQgKiAxMik7XG5cbiAgICBpZiAodGhpcy5zdGF0ZSA9PT0gJ2ZldGNoaW5nJyAmJiB0aGlzLnRhcmdldFBpY2t1cCAmJiBkaXN0IDw9IDAuODUpIHtcbiAgICAgIC8vIEdyYWIgdGhlIHBpY2t1cCBpbiBCaXNjdWl0J3MgbW91dGghXG4gICAgICB0aGlzLnRhcmdldFBpY2t1cC5jb2xsZWN0ZWQgPSB0cnVlO1xuICAgICAgdGhpcy50YXJnZXRQaWNrdXAucm9vdC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLmNsZWFyQ2FycmllZCgpO1xuICAgICAgY29uc3QgcHJvcE5hbWUgPSB0aGlzLnRhcmdldFBpY2t1cC5kZWYua2luZCA9PT0gJ2Nyb2lzc2FudCcgPyAnQ3JvaXNzYW50JyA6ICdGbG91clBhY2snO1xuICAgICAgdGhpcy5jYXJyaWVkTWVzaCA9IGNsb25lUHJvcCh0aGlzLmFzc2V0cywgcHJvcE5hbWUpO1xuICAgICAgdGhpcy5jYXJyaWVkTWVzaC5zY2FsZS5zZXRTY2FsYXIoMC42NSk7XG4gICAgICBpZiAodGhpcy5tb3V0aFNvY2tldCkge1xuICAgICAgICB0aGlzLm1vdXRoU29ja2V0LmFkZCh0aGlzLmNhcnJpZWRNZXNoKTtcbiAgICAgIH1cbiAgICAgIHRoaXMuc3RhdGUgPSAncmV0dXJuaW5nJztcbiAgICB9IGVsc2UgaWYgKHRoaXMuc3RhdGUgPT09ICdyZXR1cm5pbmcnICYmIGRpc3QgPD0gMS4zNSkge1xuICAgICAgY29uc3Qga2luZCA9IHRoaXMudGFyZ2V0UGlja3VwPy5kZWYua2luZCA/PyAnY3JvaXNzYW50JztcbiAgICAgIHRoaXMuY2xlYXJDYXJyaWVkKCk7XG4gICAgICB0aGlzLnRhcmdldFBpY2t1cCA9IG51bGw7XG4gICAgICB0aGlzLnN0YXRlID0gJ2ZvbGxvdyc7XG4gICAgICB0aGlzLmJhcmtIb3AgPSAwLjI1O1xuICAgICAgb25EZWxpdmVyKGtpbmQpO1xuICAgIH1cblxuICAgIC8vIEFuaW1hdGUgd2FnZ2luZyB0YWlsICYgYm91bmN5IGxlZ3NcbiAgICBpZiAodGhpcy50YWlsKSB7XG4gICAgICB0aGlzLnRhaWwucm90YXRpb24ueiA9IE1hdGguc2luKHRoaXMucGhhc2UgKiAxLjgpICogMC41NTtcbiAgICB9XG4gICAgY29uc3QgbGVnQW1wID0gbW92aW5nID8gMC42NSA6IDAuMDU7XG4gICAgaWYgKHRoaXMubGVnc1swXSkgdGhpcy5sZWdzWzBdLnJvdGF0aW9uLnggPSBNYXRoLnNpbih0aGlzLnBoYXNlKSAqIGxlZ0FtcDtcbiAgICBpZiAodGhpcy5sZWdzWzFdKSB0aGlzLmxlZ3NbMV0ucm90YXRpb24ueCA9IC1NYXRoLnNpbih0aGlzLnBoYXNlKSAqIGxlZ0FtcDtcbiAgICBpZiAodGhpcy5sZWdzWzJdKSB0aGlzLmxlZ3NbMl0ucm90YXRpb24ueCA9IC1NYXRoLnNpbih0aGlzLnBoYXNlKSAqIGxlZ0FtcDtcbiAgICBpZiAodGhpcy5sZWdzWzNdKSB0aGlzLmxlZ3NbM10ucm90YXRpb24ueCA9IE1hdGguc2luKHRoaXMucGhhc2UpICogbGVnQW1wO1xuXG4gICAgdGhpcy5tb2RlbC5yb3RhdGlvbi55ID0gdGhpcy55YXc7XG4gICAgdGhpcy5yb290LnBvc2l0aW9uLnNldCh0aGlzLngsIHRoaXMueSwgdGhpcy56KTtcbiAgfVxufVxuXG4vLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG4vLyBFTkVNWSBFTlRJVFkgKE11dGFudCBSYXQsIFpvbWJpZSBDaGVmLCBab21iaWUgTWFpbG1hbilcbi8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbmV4cG9ydCBjbGFzcyBFbmVteUVudGl0eSB7XG4gIHJlYWRvbmx5IHJvb3QgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgcmVhZG9ubHkgbW9kZWw6IFRIUkVFLkdyb3VwO1xuICByZWFkb25seSBraW5kOiBFbmVteUtpbmQ7XG4gIHByaXZhdGUgc3Bhd25YOiBudW1iZXI7XG4gIHByaXZhdGUgc3Bhd25aOiBudW1iZXI7XG4gIHByaXZhdGUgcGF0cm9sUmFkaXVzOiBudW1iZXI7XG4gIHByaXZhdGUgbWF0czogVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWxbXSA9IFtdO1xuICBwcml2YXRlIG9yaWdFbWlzc2l2ZTogVEhSRUUuQ29sb3JbXSA9IFtdO1xuICBwcml2YXRlIG9yaWdFbWlzc2l2ZUludDogbnVtYmVyW10gPSBbXTtcblxuICBwcml2YXRlIGxlZ0w6IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgcHJpdmF0ZSBsZWdSOiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIHByaXZhdGUgYXJtTDogVEhSRUUuT2JqZWN0M0QgfCBudWxsO1xuICBwcml2YXRlIGFybVI6IFRIUkVFLk9iamVjdDNEIHwgbnVsbDtcbiAgcHJpdmF0ZSB0YWlsOiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG5cbiAgeDogbnVtYmVyO1xuICB5OiBudW1iZXI7XG4gIHo6IG51bWJlcjtcbiAgdnggPSAwO1xuICB2eiA9IDA7XG4gIHlhdyA9IDA7XG4gIGhwOiBudW1iZXI7XG4gIG1heEhwOiBudW1iZXI7XG4gIGFsaXZlID0gdHJ1ZTtcbiAgYmxpbmRUaW1lciA9IDA7XG4gIGhpdEZsYXNoID0gMDtcbiAgYXR0YWNrQ29vbGRvd24gPSAwO1xuICBwaGFzZSA9IE1hdGgucmFuZG9tKCkgKiBNYXRoLlBJICogMjtcbiAgcGF0cm9sQW5nbGUgPSBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDI7XG4gIGRlZmVhdFRpbWVyID0gMDtcblxuICBjb25zdHJ1Y3Rvcihhc3NldHM6IExvYWRlZEFzc2V0cywgZGVmOiBFbmVteVNwYXduRGVmKSB7XG4gICAgdGhpcy5raW5kID0gZGVmLmtpbmQ7XG4gICAgdGhpcy54ID0gZGVmLng7XG4gICAgdGhpcy55ID0gZGVmLnk7XG4gICAgdGhpcy56ID0gZGVmLno7XG4gICAgdGhpcy5zcGF3blggPSBkZWYueDtcbiAgICB0aGlzLnNwYXduWiA9IGRlZi56O1xuICAgIHRoaXMucGF0cm9sUmFkaXVzID0gZGVmLnBhdHJvbFJhZGl1cztcblxuICAgIGNvbnN0IHByb3RvID1cbiAgICAgIGRlZi5raW5kID09PSAncmF0JyA/IGFzc2V0cy5yYXQgOiBkZWYua2luZCA9PT0gJ2NoZWYnID8gYXNzZXRzLmNoZWYgOiBhc3NldHMubWFpbG1hbjtcbiAgICB0aGlzLm1vZGVsID0gY2xvbmVDaGFyYWN0ZXIocHJvdG8sIHRydWUpO1xuICAgIHRoaXMucm9vdC5hZGQodGhpcy5tb2RlbCk7XG4gICAgdGhpcy5yb290LmFkZChtYWtlQ29udGFjdFNoYWRvdyhkZWYua2luZCA9PT0gJ3JhdCcgPyAwLjc1IDogMS4wNSkpO1xuXG4gICAgdGhpcy5tb2RlbC50cmF2ZXJzZSgob2JqKSA9PiB7XG4gICAgICBpZiAob2JqIGluc3RhbmNlb2YgVEhSRUUuTWVzaCAmJiBvYmoubWF0ZXJpYWwgaW5zdGFuY2VvZiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCkge1xuICAgICAgICB0aGlzLm1hdHMucHVzaChvYmoubWF0ZXJpYWwpO1xuICAgICAgICB0aGlzLm9yaWdFbWlzc2l2ZS5wdXNoKG9iai5tYXRlcmlhbC5lbWlzc2l2ZS5jbG9uZSgpKTtcbiAgICAgICAgdGhpcy5vcmlnRW1pc3NpdmVJbnQucHVzaChvYmoubWF0ZXJpYWwuZW1pc3NpdmVJbnRlbnNpdHkpO1xuICAgICAgfVxuICAgIH0pO1xuXG4gICAgdGhpcy5sZWdMID0gdGhpcy5tb2RlbC5nZXRPYmplY3RCeU5hbWUoJ0xlZ0wnKSA/PyBudWxsO1xuICAgIHRoaXMubGVnUiA9IHRoaXMubW9kZWwuZ2V0T2JqZWN0QnlOYW1lKCdMZWdSJykgPz8gbnVsbDtcbiAgICB0aGlzLmFybUwgPSB0aGlzLm1vZGVsLmdldE9iamVjdEJ5TmFtZSgnQXJtTCcpID8/IG51bGw7XG4gICAgdGhpcy5hcm1SID0gdGhpcy5tb2RlbC5nZXRPYmplY3RCeU5hbWUoJ0FybVInKSA/PyBudWxsO1xuICAgIHRoaXMudGFpbCA9IHRoaXMubW9kZWwuZ2V0T2JqZWN0QnlOYW1lKCdUYWlsJykgPz8gbnVsbDtcblxuICAgIHRoaXMubWF4SHAgPSBkZWYua2luZCA9PT0gJ3JhdCcgPyAyNSA6IGRlZi5raW5kID09PSAnY2hlZicgPyA1MCA6IDQwO1xuICAgIHRoaXMuaHAgPSB0aGlzLm1heEhwO1xuICAgIHRoaXMucm9vdC5wb3NpdGlvbi5zZXQodGhpcy54LCB0aGlzLnksIHRoaXMueik7XG4gIH1cblxuICBhcHBseUJsaW5kKGR1cmF0aW9uID0gNS4wKTogdm9pZCB7XG4gICAgaWYgKCF0aGlzLmFsaXZlKSByZXR1cm47XG4gICAgdGhpcy5ibGluZFRpbWVyID0gTWF0aC5tYXgodGhpcy5ibGluZFRpbWVyLCBkdXJhdGlvbik7XG4gIH1cblxuICB0YWtlRGFtYWdlKGFtb3VudDogbnVtYmVyLCBrbm9ja1g6IG51bWJlciwga25vY2taOiBudW1iZXIpOiBib29sZWFuIHtcbiAgICBpZiAoIXRoaXMuYWxpdmUpIHJldHVybiBmYWxzZTtcbiAgICB0aGlzLmhwIC09IGFtb3VudDtcbiAgICB0aGlzLmhpdEZsYXNoID0gMC4yMjtcbiAgICB0aGlzLnZ4ID0ga25vY2tYO1xuICAgIHRoaXMudnogPSBrbm9ja1o7XG4gICAgaWYgKHRoaXMuaHAgPD0gMCkge1xuICAgICAgdGhpcy5hbGl2ZSA9IGZhbHNlO1xuICAgICAgdGhpcy5kZWZlYXRUaW1lciA9IDAuNTU7XG4gICAgICByZXR1cm4gdHJ1ZTtcbiAgICB9XG4gICAgcmV0dXJuIGZhbHNlO1xuICB9XG5cbiAgdXBkYXRlKFxuICAgIGR0OiBudW1iZXIsXG4gICAgcGxheWVyWDogbnVtYmVyLFxuICAgIHBsYXllclo6IG51bWJlcixcbiAgICBjb2xsaWRlcnM6IEFBQkJbXSxcbiAgICBvbkhpdFBsYXllcjogKGRtZzogbnVtYmVyKSA9PiB2b2lkXG4gICk6IHZvaWQge1xuICAgIGlmICghdGhpcy5hbGl2ZSkge1xuICAgICAgaWYgKHRoaXMuZGVmZWF0VGltZXIgPiAwKSB7XG4gICAgICAgIHRoaXMuZGVmZWF0VGltZXIgPSBNYXRoLm1heCgwLCB0aGlzLmRlZmVhdFRpbWVyIC0gZHQpO1xuICAgICAgICB0aGlzLnggKz0gdGhpcy52eCAqIGR0O1xuICAgICAgICB0aGlzLnogKz0gdGhpcy52eiAqIGR0O1xuICAgICAgICB0aGlzLm1vZGVsLnJvdGF0aW9uLnggPSBNYXRoLm1pbihNYXRoLlBJIC8gMiwgKDEgLSB0aGlzLmRlZmVhdFRpbWVyIC8gMC41NSkgKiAoTWF0aC5QSSAvIDIpKTtcbiAgICAgICAgdGhpcy5tb2RlbC5zY2FsZS5zZXRTY2FsYXIoTWF0aC5tYXgoMC4wMSwgdGhpcy5kZWZlYXRUaW1lciAvIDAuNTUpKTtcbiAgICAgICAgdGhpcy5yb290LnBvc2l0aW9uLnNldCh0aGlzLngsIHRoaXMueSwgdGhpcy56KTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHRoaXMucm9vdC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB9XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgdGhpcy5hdHRhY2tDb29sZG93biA9IE1hdGgubWF4KDAsIHRoaXMuYXR0YWNrQ29vbGRvd24gLSBkdCk7XG4gICAgdGhpcy5oaXRGbGFzaCA9IE1hdGgubWF4KDAsIHRoaXMuaGl0Rmxhc2ggLSBkdCk7XG4gICAgaWYgKHRoaXMuYmxpbmRUaW1lciA+IDApIHRoaXMuYmxpbmRUaW1lciA9IE1hdGgubWF4KDAsIHRoaXMuYmxpbmRUaW1lciAtIGR0KTtcblxuICAgIC8vIFVwZGF0ZSBmbG91ci1jb3ZlcmVkIHdoaXRlIGVtaXNzaXZlIHRpbnQgb3IgaGl0IGZsYXNoICh1bmlmb3JtL3Byb3BlcnR5IG9ubHksIG5vIHNoYWRlciByZWNvbXBpbGUhKVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdGhpcy5tYXRzLmxlbmd0aDsgaSsrKSB7XG4gICAgICBjb25zdCBtID0gdGhpcy5tYXRzW2ldO1xuICAgICAgaWYgKHRoaXMuaGl0Rmxhc2ggPiAwKSB7XG4gICAgICAgIG0uZW1pc3NpdmUuc2V0SGV4KDB4ZmY1MjMyKTtcbiAgICAgICAgbS5lbWlzc2l2ZUludGVuc2l0eSA9IDAuOTtcbiAgICAgIH0gZWxzZSBpZiAodGhpcy5ibGluZFRpbWVyID4gMCkge1xuICAgICAgICBtLmVtaXNzaXZlLnNldEhleCgweGY2ZjNlYSk7XG4gICAgICAgIG0uZW1pc3NpdmVJbnRlbnNpdHkgPSAwLjY1O1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgbS5lbWlzc2l2ZS5jb3B5KHRoaXMub3JpZ0VtaXNzaXZlW2ldKTtcbiAgICAgICAgbS5lbWlzc2l2ZUludGVuc2l0eSA9IHRoaXMub3JpZ0VtaXNzaXZlSW50W2ldO1xuICAgICAgfVxuICAgIH1cblxuICAgIGNvbnN0IGR4ID0gcGxheWVyWCAtIHRoaXMueDtcbiAgICBjb25zdCBkeiA9IHBsYXllclogLSB0aGlzLno7XG4gICAgY29uc3QgZGlzdFRvUGxheWVyID0gTWF0aC5oeXBvdChkeCwgZHopO1xuXG4gICAgY29uc3QgY2hhc2VTcGVlZCA9IHRoaXMua2luZCA9PT0gJ3JhdCcgPyA1LjIgOiB0aGlzLmtpbmQgPT09ICdjaGVmJyA/IDMuNSA6IDQuMDtcbiAgICBjb25zdCBkZXRlY3RSYW5nZSA9IHRoaXMua2luZCA9PT0gJ3JhdCcgPyAxNC41IDogMTMuMDtcbiAgICBjb25zdCBhdHRhY2tSYW5nZSA9IHRoaXMua2luZCA9PT0gJ3JhdCcgPyAxLjE1IDogMS40NTtcbiAgICBjb25zdCBkYW1hZ2UgPSB0aGlzLmtpbmQgPT09ICdyYXQnID8gMTAgOiB0aGlzLmtpbmQgPT09ICdjaGVmJyA/IDE4IDogMTQ7XG5cbiAgICBpZiAodGhpcy5ibGluZFRpbWVyID4gMCkge1xuICAgICAgLy8gQmxpbmRlZCBieSBmbG91ciEgV29iYmxlIGluIHBsYWNlIGNvdWdoaW5nXG4gICAgICB0aGlzLnBoYXNlICs9IGR0ICogMTA7XG4gICAgICB0aGlzLnZ4ICo9IDEgLSBNYXRoLm1pbigxLCBkdCAqIDYpO1xuICAgICAgdGhpcy52eiAqPSAxIC0gTWF0aC5taW4oMSwgZHQgKiA2KTtcbiAgICAgIHRoaXMubW9kZWwucm90YXRpb24ueiA9IE1hdGguc2luKHRoaXMucGhhc2UpICogMC4yNDtcbiAgICAgIHRoaXMueWF3ICs9IGR0ICogMi4yO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLm1vZGVsLnJvdGF0aW9uLnogPSAwO1xuICAgICAgbGV0IHR4ID0gMDtcbiAgICAgIGxldCB0eiA9IDA7XG4gICAgICBpZiAoZGlzdFRvUGxheWVyIDwgZGV0ZWN0UmFuZ2UpIHtcbiAgICAgICAgaWYgKGRpc3RUb1BsYXllciA+IGF0dGFja1JhbmdlICogMC44KSB7XG4gICAgICAgICAgdHggPSAoZHggLyBkaXN0VG9QbGF5ZXIpICogY2hhc2VTcGVlZDtcbiAgICAgICAgICB0eiA9IChkeiAvIGRpc3RUb1BsYXllcikgKiBjaGFzZVNwZWVkO1xuICAgICAgICB9XG4gICAgICAgIHRoaXMueWF3ID0gTWF0aC5hdGFuMigtZHgsIC1keik7XG4gICAgICAgIGlmIChkaXN0VG9QbGF5ZXIgPD0gYXR0YWNrUmFuZ2UgJiYgdGhpcy5hdHRhY2tDb29sZG93biA8PSAwKSB7XG4gICAgICAgICAgdGhpcy5hdHRhY2tDb29sZG93biA9IDEuMTU7XG4gICAgICAgICAgb25IaXRQbGF5ZXIoZGFtYWdlKTtcbiAgICAgICAgfVxuICAgICAgfSBlbHNlIHtcbiAgICAgICAgLy8gR2VudGxlIHBhdHJvbCBhcm91bmQgc3Bhd25cbiAgICAgICAgdGhpcy5wYXRyb2xBbmdsZSArPSBkdCAqIDAuNztcbiAgICAgICAgY29uc3QgcHggPSB0aGlzLnNwYXduWCArIE1hdGguY29zKHRoaXMucGF0cm9sQW5nbGUpICogdGhpcy5wYXRyb2xSYWRpdXMgKiAwLjU7XG4gICAgICAgIGNvbnN0IHB6ID0gdGhpcy5zcGF3blogKyBNYXRoLnNpbih0aGlzLnBhdHJvbEFuZ2xlKSAqIHRoaXMucGF0cm9sUmFkaXVzICogMC41O1xuICAgICAgICBjb25zdCBwZHggPSBweCAtIHRoaXMueDtcbiAgICAgICAgY29uc3QgcGR6ID0gcHogLSB0aGlzLno7XG4gICAgICAgIGNvbnN0IHBkaXN0ID0gTWF0aC5oeXBvdChwZHgsIHBkeik7XG4gICAgICAgIGlmIChwZGlzdCA+IDAuMykge1xuICAgICAgICAgIHR4ID0gKHBkeCAvIHBkaXN0KSAqIChjaGFzZVNwZWVkICogMC40NSk7XG4gICAgICAgICAgdHogPSAocGR6IC8gcGRpc3QpICogKGNoYXNlU3BlZWQgKiAwLjQ1KTtcbiAgICAgICAgICB0aGlzLnlhdyA9IE1hdGguYXRhbjIoLXBkeCwgLXBkeik7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIHRoaXMudnggKz0gKHR4IC0gdGhpcy52eCkgKiBNYXRoLm1pbigxLCBkdCAqIDcpO1xuICAgICAgdGhpcy52eiArPSAodHogLSB0aGlzLnZ6KSAqIE1hdGgubWluKDEsIGR0ICogNyk7XG4gICAgfVxuXG4gICAgLy8gTW92ZSB3aXRoIHNpbXBsZSB3YWxsIGNsYW1waW5nXG4gICAgY29uc3QgciA9IHRoaXMua2luZCA9PT0gJ3JhdCcgPyAwLjM2IDogMC40ODtcbiAgICBjb25zdCBuZXh0WCA9IHRoaXMueCArIHRoaXMudnggKiBkdDtcbiAgICBjb25zdCBuZXh0WiA9IHRoaXMueiArIHRoaXMudnogKiBkdDtcbiAgICBsZXQgYmxvY2tlZFggPSBmYWxzZTtcbiAgICBsZXQgYmxvY2tlZFogPSBmYWxzZTtcbiAgICBmb3IgKGNvbnN0IGMgb2YgY29sbGlkZXJzKSB7XG4gICAgICBpZiAoYy5pc1dhbGthYmxlICYmIGMubWF4WSA8PSAwLjEpIGNvbnRpbnVlO1xuICAgICAgaWYgKHRoaXMueSArIDAuMTUgPCBjLm1heFkgJiYgdGhpcy55ICsgMS41ID4gYy5taW5ZKSB7XG4gICAgICAgIGlmIChuZXh0WCArIHIgPiBjLm1pblggJiYgbmV4dFggLSByIDwgYy5tYXhYICYmIHRoaXMueiArIHIgPiBjLm1pblogJiYgdGhpcy56IC0gciA8IGMubWF4Wikge1xuICAgICAgICAgIGJsb2NrZWRYID0gdHJ1ZTtcbiAgICAgICAgfVxuICAgICAgICBpZiAodGhpcy54ICsgciA+IGMubWluWCAmJiB0aGlzLnggLSByIDwgYy5tYXhYICYmIG5leHRaICsgciA+IGMubWluWiAmJiBuZXh0WiAtIHIgPCBjLm1heFopIHtcbiAgICAgICAgICBibG9ja2VkWiA9IHRydWU7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKCFibG9ja2VkWCkgdGhpcy54ID0gbmV4dFg7XG4gICAgaWYgKCFibG9ja2VkWikgdGhpcy56ID0gbmV4dFo7XG5cbiAgICAvLyBBbmltYXRlIHNoYW1ibGluZyAvIHNjdXJyeWluZ1xuICAgIGNvbnN0IHNwZCA9IE1hdGguaHlwb3QodGhpcy52eCwgdGhpcy52eik7XG4gICAgdGhpcy5waGFzZSArPSBkdCAqICgzLjUgKyBzcGQgKiAxLjYpO1xuICAgIGNvbnN0IHN3ID0gTWF0aC5zaW4odGhpcy5waGFzZSkgKiBNYXRoLm1pbigwLjg1LCBzcGQgKiAwLjIyKTtcbiAgICBpZiAodGhpcy5sZWdMKSB0aGlzLmxlZ0wucm90YXRpb24ueCA9IHN3O1xuICAgIGlmICh0aGlzLmxlZ1IpIHRoaXMubGVnUi5yb3RhdGlvbi54ID0gLXN3O1xuICAgIGlmICh0aGlzLmFybUwpIHRoaXMuYXJtTC5yb3RhdGlvbi54ID0gTWF0aC5zaW4odGhpcy5waGFzZSkgKiAwLjI4O1xuICAgIGlmICh0aGlzLmFybVIpIHRoaXMuYXJtUi5yb3RhdGlvbi54ID0gLU1hdGguc2luKHRoaXMucGhhc2UpICogMC4yODtcbiAgICBpZiAodGhpcy50YWlsKSB0aGlzLnRhaWwucm90YXRpb24ueiA9IE1hdGguc2luKHRoaXMucGhhc2UgKiAxLjQpICogMC40NTtcblxuICAgIHRoaXMubW9kZWwucm90YXRpb24ueSA9IHRoaXMueWF3O1xuICAgIHRoaXMucm9vdC5wb3NpdGlvbi5zZXQodGhpcy54LCB0aGlzLnksIHRoaXMueik7XG4gIH1cbn1cbiIsICJpbXBvcnQgKiBhcyBUSFJFRSBmcm9tICd0aHJlZSc7XG5pbXBvcnQgeyBHTFRGTG9hZGVyIH0gZnJvbSAndGhyZWUvYWRkb25zL2xvYWRlcnMvR0xURkxvYWRlci5qcyc7XG5cbmV4cG9ydCBpbnRlcmZhY2UgTG9hZGVkQXNzZXRzIHtcbiAgY291cmllcjogVEhSRUUuR3JvdXA7XG4gIGRvZzogVEhSRUUuR3JvdXA7XG4gIHJhdDogVEhSRUUuR3JvdXA7XG4gIGNoZWY6IFRIUkVFLkdyb3VwO1xuICBtYWlsbWFuOiBUSFJFRS5Hcm91cDtcbiAgZG9jdG9yOiBUSFJFRS5Hcm91cDtcbiAgcHJvcHM6IE1hcDxzdHJpbmcsIFRIUkVFLk9iamVjdDNEPjtcbiAgdGV4dHVyZXM6IHtcbiAgICBzZXdlclN0b25lOiBUSFJFRS5UZXh0dXJlO1xuICAgIHBhcmlzQ29iYmxlOiBUSFJFRS5UZXh0dXJlO1xuICAgIGNhZmVQbGFzdGVyOiBUSFJFRS5UZXh0dXJlO1xuICB9O1xufVxuXG5mdW5jdGlvbiBlbmFibGVTaGFkb3dzKHJvb3Q6IFRIUkVFLk9iamVjdDNEKTogdm9pZCB7XG4gIHJvb3QudHJhdmVyc2UoKG9iaikgPT4ge1xuICAgIGlmIChvYmogaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICBvYmouY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICBvYmoucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgfVxuICB9KTtcbn1cblxuZnVuY3Rpb24gbG9hZFJlcGVhdFRleHR1cmUobG9hZGVyOiBUSFJFRS5UZXh0dXJlTG9hZGVyLCB1cmw6IHN0cmluZywgcng6IG51bWJlciwgcnk6IG51bWJlcik6IFRIUkVFLlRleHR1cmUge1xuICBjb25zdCB0ZXggPSBsb2FkZXIubG9hZCh1cmwpO1xuICB0ZXguY29sb3JTcGFjZSA9IFRIUkVFLlNSR0JDb2xvclNwYWNlO1xuICB0ZXgud3JhcFMgPSBUSFJFRS5SZXBlYXRXcmFwcGluZztcbiAgdGV4LndyYXBUID0gVEhSRUUuUmVwZWF0V3JhcHBpbmc7XG4gIHRleC5yZXBlYXQuc2V0KHJ4LCByeSk7XG4gIHRleC5hbmlzb3Ryb3B5ID0gNDtcbiAgcmV0dXJuIHRleDtcbn1cblxuZXhwb3J0IGFzeW5jIGZ1bmN0aW9uIGxvYWRBbGxBc3NldHMoKTogUHJvbWlzZTxMb2FkZWRBc3NldHM+IHtcbiAgY29uc3QgZ2x0ZkxvYWRlciA9IG5ldyBHTFRGTG9hZGVyKCk7XG4gIGNvbnN0IHRleExvYWRlciA9IG5ldyBUSFJFRS5UZXh0dXJlTG9hZGVyKCk7XG5cbiAgY29uc3QgW2NvdXJpZXJHLCBkb2dHLCByYXRHLCBjaGVmRywgbWFpbG1hbkcsIGRvY3RvckcsIHByb3BzR10gPSBhd2FpdCBQcm9taXNlLmFsbChbXG4gICAgZ2x0ZkxvYWRlci5sb2FkQXN5bmMoJ2Fzc2V0cy9tb2RlbHMvY291cmllci5nbGInKSxcbiAgICBnbHRmTG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL21vZGVscy9kb2cuZ2xiJyksXG4gICAgZ2x0ZkxvYWRlci5sb2FkQXN5bmMoJ2Fzc2V0cy9tb2RlbHMvbXV0YW50X3JhdC5nbGInKSxcbiAgICBnbHRmTG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL21vZGVscy96b21iaWVfY2hlZi5nbGInKSxcbiAgICBnbHRmTG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL21vZGVscy96b21iaWVfbWFpbG1hbi5nbGInKSxcbiAgICBnbHRmTG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL21vZGVscy9kb2N0b3IuZ2xiJyksXG4gICAgZ2x0ZkxvYWRlci5sb2FkQXN5bmMoJ2Fzc2V0cy9tb2RlbHMvcHJvcHMuZ2xiJyksXG4gIF0pO1xuXG4gIGNvbnN0IHByb3BzID0gbmV3IE1hcDxzdHJpbmcsIFRIUkVFLk9iamVjdDNEPigpO1xuICBmb3IgKGNvbnN0IGNoaWxkIG9mIHByb3BzRy5zY2VuZS5jaGlsZHJlbikge1xuICAgIC8vIFJlc2V0IGVhY2ggcHJvcCdzIGxvY2FsIHBvc2l0aW9uIHRvIG9yaWdpbiBzbyBjbG9uZXMgc3Bhd24gYXQgKDAsMCwwKVxuICAgIGNvbnN0IHdyYXBwZXIgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICB3cmFwcGVyLm5hbWUgPSBjaGlsZC5uYW1lO1xuICAgIGNvbnN0IGNsb25lZCA9IGNoaWxkLmNsb25lKHRydWUpO1xuICAgIGNsb25lZC5wb3NpdGlvbi5zZXQoMCwgMCwgMCk7XG4gICAgZW5hYmxlU2hhZG93cyhjbG9uZWQpO1xuICAgIHdyYXBwZXIuYWRkKGNsb25lZCk7XG4gICAgcHJvcHMuc2V0KGNoaWxkLm5hbWUsIHdyYXBwZXIpO1xuICB9XG5cbiAgZm9yIChjb25zdCBnIG9mIFtjb3VyaWVyRywgZG9nRywgcmF0RywgY2hlZkcsIG1haWxtYW5HLCBkb2N0b3JHXSkge1xuICAgIGVuYWJsZVNoYWRvd3MoZy5zY2VuZSk7XG4gIH1cblxuICBjb25zdCB0ZXh0dXJlcyA9IHtcbiAgICBzZXdlclN0b25lOiBsb2FkUmVwZWF0VGV4dHVyZSh0ZXhMb2FkZXIsICdhc3NldHMvdGV4dHVyZXMvc2V3ZXJfc3RvbmUucG5nJywgMiwgMiksXG4gICAgcGFyaXNDb2JibGU6IGxvYWRSZXBlYXRUZXh0dXJlKHRleExvYWRlciwgJ2Fzc2V0cy90ZXh0dXJlcy9wYXJpc19jb2JibGUucG5nJywgNiwgMTgpLFxuICAgIGNhZmVQbGFzdGVyOiBsb2FkUmVwZWF0VGV4dHVyZSh0ZXhMb2FkZXIsICdhc3NldHMvdGV4dHVyZXMvY2FmZV9wbGFzdGVyLnBuZycsIDQsIDIpLFxuICB9O1xuXG4gIHJldHVybiB7XG4gICAgY291cmllcjogY291cmllckcuc2NlbmUsXG4gICAgZG9nOiBkb2dHLnNjZW5lLFxuICAgIHJhdDogcmF0Ry5zY2VuZSxcbiAgICBjaGVmOiBjaGVmRy5zY2VuZSxcbiAgICBtYWlsbWFuOiBtYWlsbWFuRy5zY2VuZSxcbiAgICBkb2N0b3I6IGRvY3Rvckcuc2NlbmUsXG4gICAgcHJvcHMsXG4gICAgdGV4dHVyZXMsXG4gIH07XG59XG5cbmV4cG9ydCBmdW5jdGlvbiBjbG9uZVByb3AoYXNzZXRzOiBMb2FkZWRBc3NldHMsIG5hbWU6IHN0cmluZyk6IFRIUkVFLk9iamVjdDNEIHtcbiAgY29uc3Qgc3JjID0gYXNzZXRzLnByb3BzLmdldChuYW1lKTtcbiAgaWYgKCFzcmMpIHtcbiAgICByZXR1cm4gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIH1cbiAgcmV0dXJuIHNyYy5jbG9uZSh0cnVlKTtcbn1cblxuLyoqXG4gKiBDbG9uZXMgYSBjaGFyYWN0ZXIgR0xCIGFuZCBjcmVhdGVzIGluZGVwZW5kZW50IG1hdGVyaWFsIGluc3RhbmNlcyBpZiByZXF1ZXN0ZWRcbiAqIChmb3IgZmxvdXItZHVzdCB0aW50aW5nIG9yIGhpdCBmbGFzaCB3aXRob3V0IG11dGF0aW5nIHNoYXJlZCBwcm90b3R5cGVzKS5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIGNsb25lQ2hhcmFjdGVyKHNyYzogVEhSRUUuR3JvdXAsIGNsb25lTWF0ZXJpYWxzID0gZmFsc2UpOiBUSFJFRS5Hcm91cCB7XG4gIGNvbnN0IGNsb25lID0gc3JjLmNsb25lKHRydWUpO1xuICBpZiAoY2xvbmVNYXRlcmlhbHMpIHtcbiAgICBjbG9uZS50cmF2ZXJzZSgob2JqKSA9PiB7XG4gICAgICBpZiAob2JqIGluc3RhbmNlb2YgVEhSRUUuTWVzaCkge1xuICAgICAgICBpZiAoQXJyYXkuaXNBcnJheShvYmoubWF0ZXJpYWwpKSB7XG4gICAgICAgICAgb2JqLm1hdGVyaWFsID0gb2JqLm1hdGVyaWFsLm1hcCgobSkgPT4gbS5jbG9uZSgpKTtcbiAgICAgICAgfSBlbHNlIGlmIChvYmoubWF0ZXJpYWwpIHtcbiAgICAgICAgICBvYmoubWF0ZXJpYWwgPSBvYmoubWF0ZXJpYWwuY2xvbmUoKTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH0pO1xuICB9XG4gIHJldHVybiBjbG9uZTtcbn1cbiIsICJpbXBvcnQgdHlwZSB7IEdhbWVTY3JlZW4sIEh1ZFNuYXBzaG90IH0gZnJvbSAnLi90eXBlcyc7XG5cbmV4cG9ydCBpbnRlcmZhY2UgSHVkQ2FsbGJhY2tzIHtcbiAgb25TdGFydDogKCkgPT4gdm9pZDtcbiAgb25SZXN1bWU6ICgpID0+IHZvaWQ7XG4gIG9uUmVzdGFydDogKCkgPT4gdm9pZDtcbiAgb25OZXh0TGV2ZWw6ICgpID0+IHZvaWQ7XG4gIG9uUGF1c2VUb2dnbGU6ICgpID0+IHZvaWQ7XG4gIG9uTXV0ZVRvZ2dsZTogKCkgPT4gdm9pZDtcbiAgb25DcmFmdENsaWNrOiAoKSA9PiB2b2lkO1xufVxuXG5leHBvcnQgY2xhc3MgSHVkQ29udHJvbGxlciB7XG4gIHByaXZhdGUgdWlMYXllciA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd1aS1sYXllcicpITtcbiAgcHJpdmF0ZSBocEZpbGwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHAtZmlsbCcpITtcbiAgcHJpdmF0ZSBocFRleHQgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHAtdGV4dCcpITtcbiAgcHJpdmF0ZSBmbG91ckJhZGdlID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2Zsb3VyLWJhZGdlJykhO1xuICBwcml2YXRlIHN1cHBseUJhZGdlID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3N1cHBseS1iYWRnZScpITtcbiAgcHJpdmF0ZSBiYWd1ZXR0ZUJhZGdlID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2JhZ3VldHRlLWJhZGdlJykhO1xuICBwcml2YXRlIGN0cmxCYWd1ZXR0ZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdjdHJsLWJhZ3VldHRlJykhO1xuICBwcml2YXRlIGxldmVsVGFnID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2xldmVsLXRhZycpITtcbiAgcHJpdmF0ZSBvYmplY3RpdmVUZXh0ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ29iamVjdGl2ZS10ZXh0JykhO1xuICBwcml2YXRlIGFsZXJ0QmFubmVyID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2FsZXJ0LWJhbm5lcicpITtcbiAgcHJpdmF0ZSBjb250ZXh0UHJvbXB0ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2NvbnRleHQtcHJvbXB0JykhO1xuICBwcml2YXRlIGJ0blN0YXJ0ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi1zdGFydCcpIGFzIEhUTUxCdXR0b25FbGVtZW50O1xuICBwcml2YXRlIGJ0bk11dGUgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLW11dGUnKSBhcyBIVE1MQnV0dG9uRWxlbWVudDtcbiAgcHJpdmF0ZSBidG5DcmFmdCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tY3JhZnQnKSBhcyBIVE1MQnV0dG9uRWxlbWVudDtcblxuICBwcml2YXRlIG92ZXJsYXlzOiBSZWNvcmQ8RXhjbHVkZTxHYW1lU2NyZWVuLCAncGxheWluZyc+LCBIVE1MRWxlbWVudD4gPSB7XG4gICAgdGl0bGU6IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdvdmVybGF5LXRpdGxlJykhLFxuICAgIHBhdXNlZDogZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ292ZXJsYXktcGF1c2UnKSEsXG4gICAgdHJhbnNpdGlvbjogZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ292ZXJsYXktdHJhbnNpdGlvbicpISxcbiAgICBnYW1lb3ZlcjogZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ292ZXJsYXktZ2FtZW92ZXInKSEsXG4gICAgdmljdG9yeTogZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ292ZXJsYXktdmljdG9yeScpISxcbiAgfTtcblxuICBwcml2YXRlIGdvU2NvcmUgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ28tc2NvcmUnKSE7XG4gIHByaXZhdGUgZ29MZXZlbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnby1sZXZlbCcpITtcbiAgcHJpdmF0ZSB2aWNTY29yZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd2aWMtc2NvcmUnKSE7XG4gIHByaXZhdGUgdmljQ3JvaXNzYW50cyA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd2aWMtY3JvaXNzYW50cycpITtcblxuICBwcml2YXRlIGxhc3RTY3JlZW46IEdhbWVTY3JlZW4gfCBudWxsID0gbnVsbDtcblxuICBjb25zdHJ1Y3RvcihjYWxsYmFja3M6IEh1ZENhbGxiYWNrcykge1xuICAgIHRoaXMuYnRuU3RhcnQuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICBpZiAodGhpcy5idG5TdGFydC5nZXRBdHRyaWJ1dGUoJ2RhdGEtZ2F0ZScpID09PSAnbG9hZGluZycpIHJldHVybjtcbiAgICAgIGNhbGxiYWNrcy5vblN0YXJ0KCk7XG4gICAgfSk7XG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi1yZXN1bWUnKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCBjYWxsYmFja3Mub25SZXN1bWUpO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tcmVzdGFydC1wYXVzZScpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsIGNhbGxiYWNrcy5vblJlc3RhcnQpO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tbmV4dC1sZXZlbCcpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsIGNhbGxiYWNrcy5vbk5leHRMZXZlbCk7XG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi1yZXRyeScpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsIGNhbGxiYWNrcy5vblJlc3RhcnQpO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tcGxheS1hZ2FpbicpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsIGNhbGxiYWNrcy5vblJlc3RhcnQpO1xuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tcGF1c2UnKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCBjYWxsYmFja3Mub25QYXVzZVRvZ2dsZSk7XG4gICAgdGhpcy5idG5NdXRlLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgY2FsbGJhY2tzLm9uTXV0ZVRvZ2dsZSk7XG4gICAgdGhpcy5idG5DcmFmdC5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsIGNhbGxiYWNrcy5vbkNyYWZ0Q2xpY2spO1xuICB9XG5cbiAgc2V0UmVhZHkoKTogdm9pZCB7XG4gICAgdGhpcy5idG5TdGFydC50ZXh0Q29udGVudCA9ICdQbGF5JztcbiAgICB0aGlzLmJ0blN0YXJ0LnNldEF0dHJpYnV0ZSgnZGF0YS1nYXRlJywgJ3JlYWR5Jyk7XG4gIH1cblxuICB1cGRhdGUoc25hcDogSHVkU25hcHNob3QpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5sYXN0U2NyZWVuICE9PSBzbmFwLnNjcmVlbikge1xuICAgICAgdGhpcy5sYXN0U2NyZWVuID0gc25hcC5zY3JlZW47XG4gICAgICB0aGlzLnVpTGF5ZXIuc3R5bGUuZGlzcGxheSA9IHNuYXAuc2NyZWVuID09PSAncGxheWluZycgfHwgc25hcC5zY3JlZW4gPT09ICdwYXVzZWQnID8gJ2ZsZXgnIDogJ25vbmUnO1xuICAgICAgZm9yIChjb25zdCBba2V5LCBlbF0gb2YgT2JqZWN0LmVudHJpZXModGhpcy5vdmVybGF5cykpIHtcbiAgICAgICAgZWwuY2xhc3NMaXN0LnRvZ2dsZSgnaGlkZGVuJywga2V5ICE9PSBzbmFwLnNjcmVlbik7XG4gICAgICB9XG4gICAgICBpZiAoc25hcC5zY3JlZW4gPT09ICdnYW1lb3ZlcicpIHtcbiAgICAgICAgdGhpcy5nb1Njb3JlLnRleHRDb250ZW50ID0gU3RyaW5nKHNuYXAuc2NvcmUpO1xuICAgICAgICB0aGlzLmdvTGV2ZWwudGV4dENvbnRlbnQgPSBTdHJpbmcoc25hcC5sZXZlbCk7XG4gICAgICB9IGVsc2UgaWYgKHNuYXAuc2NyZWVuID09PSAndmljdG9yeScpIHtcbiAgICAgICAgdGhpcy52aWNTY29yZS50ZXh0Q29udGVudCA9IFN0cmluZyhzbmFwLnNjb3JlKTtcbiAgICAgICAgdGhpcy52aWNDcm9pc3NhbnRzLnRleHRDb250ZW50ID0gU3RyaW5nKHNuYXAuY3JvaXNzYW50cyk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgY29uc3QgaHBQY3QgPSBNYXRoLm1heCgwLCBNYXRoLm1pbigxMDAsIE1hdGgucm91bmQoKHNuYXAuaHAgLyBzbmFwLm1heEhwKSAqIDEwMCkpKTtcbiAgICB0aGlzLmhwRmlsbC5zdHlsZS53aWR0aCA9IGAke2hwUGN0fSVgO1xuICAgIHRoaXMuaHBUZXh0LnRleHRDb250ZW50ID0gU3RyaW5nKE1hdGguY2VpbChzbmFwLmhwKSk7XG4gICAgdGhpcy5mbG91ckJhZGdlLnRleHRDb250ZW50ID0gYEZsb3VyOiAke3NuYXAuZmxvdXJQYWNrc31gO1xuICAgIHRoaXMuc3VwcGx5QmFkZ2UudGV4dENvbnRlbnQgPSBgU2NyYXBzOiAke3NuYXAuc3VwcGxpZXN9LzJgO1xuICAgIHRoaXMuYmFndWV0dGVCYWRnZS5zdHlsZS5kaXNwbGF5ID0gc25hcC5oYXNCYWd1ZXR0ZSA/ICdpbmxpbmUtZmxleCcgOiAnbm9uZSc7XG4gICAgdGhpcy5jdHJsQmFndWV0dGUuc3R5bGUuZGlzcGxheSA9IHNuYXAuaGFzQmFndWV0dGUgPyAnaW5saW5lJyA6ICdub25lJztcbiAgICB0aGlzLmJ0bkNyYWZ0LnN0eWxlLmRpc3BsYXkgPSBzbmFwLmNhbkNyYWZ0ID8gJ2lubGluZS1mbGV4JyA6ICdub25lJztcblxuICAgIHRoaXMubGV2ZWxUYWcudGV4dENvbnRlbnQgPSBzbmFwLmxldmVsTmFtZTtcbiAgICB0aGlzLm9iamVjdGl2ZVRleHQudGV4dENvbnRlbnQgPSBzbmFwLm9iamVjdGl2ZTtcbiAgICB0aGlzLmJ0bk11dGUudGV4dENvbnRlbnQgPSBzbmFwLm11dGVkID8gJ1NGWCBPZmYnIDogJ1NGWCBPbic7XG5cbiAgICBpZiAoc25hcC5jb250ZXh0UHJvbXB0KSB7XG4gICAgICB0aGlzLmNvbnRleHRQcm9tcHQudGV4dENvbnRlbnQgPSBzbmFwLmNvbnRleHRQcm9tcHQ7XG4gICAgICB0aGlzLmNvbnRleHRQcm9tcHQuY2xhc3NMaXN0LmFkZCgndmlzaWJsZScpO1xuICAgIH0gZWxzZSB7XG4gICAgICB0aGlzLmNvbnRleHRQcm9tcHQuY2xhc3NMaXN0LnJlbW92ZSgndmlzaWJsZScpO1xuICAgIH1cblxuICAgIGlmIChzbmFwLmFsZXJ0VGV4dCkge1xuICAgICAgdGhpcy5hbGVydEJhbm5lci50ZXh0Q29udGVudCA9IHNuYXAuYWxlcnRUZXh0O1xuICAgICAgdGhpcy5hbGVydEJhbm5lci5jbGFzc0xpc3QuYWRkKCd2aXNpYmxlJyk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuYWxlcnRCYW5uZXIuY2xhc3NMaXN0LnJlbW92ZSgndmlzaWJsZScpO1xuICAgIH1cbiAgfVxufVxuIiwgImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcbmltcG9ydCB0eXBlIHsgQUFCQiwgRW5lbXlTcGF3bkRlZiwgTGV2ZWxDb25maWcsIFBpY2t1cERlZiB9IGZyb20gJy4vdHlwZXMnO1xuaW1wb3J0IHsgY2xvbmVDaGFyYWN0ZXIsIGNsb25lUHJvcCwgdHlwZSBMb2FkZWRBc3NldHMgfSBmcm9tICcuL21vZGVscyc7XG5cbmZ1bmN0aW9uIGNyZWF0ZVNreURvbWUoemVuaXRoSGV4OiBzdHJpbmcsIGhvcml6b25IZXg6IHN0cmluZywgZ3JvdW5kSGV4OiBzdHJpbmcpOiBUSFJFRS5NZXNoIHtcbiAgY29uc3QgZ2VvID0gbmV3IFRIUkVFLlNwaGVyZUdlb21ldHJ5KDE4MCwgMjQsIDE2KTtcbiAgY29uc3QgbWF0ID0gbmV3IFRIUkVFLlNoYWRlck1hdGVyaWFsKHtcbiAgICBzaWRlOiBUSFJFRS5CYWNrU2lkZSxcbiAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICB1bmlmb3Jtczoge1xuICAgICAgdVplbml0aDogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKHplbml0aEhleCkgfSxcbiAgICAgIHVIb3Jpem9uOiB7IHZhbHVlOiBuZXcgVEhSRUUuQ29sb3IoaG9yaXpvbkhleCkgfSxcbiAgICAgIHVHcm91bmQ6IHsgdmFsdWU6IG5ldyBUSFJFRS5Db2xvcihncm91bmRIZXgpIH0sXG4gICAgfSxcbiAgICB2ZXJ0ZXhTaGFkZXI6IGBcbiAgICAgIHZhcnlpbmcgdmVjMyB2V29ybGREaXI7XG4gICAgICB2b2lkIG1haW4oKSB7XG4gICAgICAgIHZlYzQgd3AgPSBtb2RlbE1hdHJpeCAqIHZlYzQocG9zaXRpb24sIDEuMCk7XG4gICAgICAgIHZXb3JsZERpciA9IG5vcm1hbGl6ZShtYXQzKG1vZGVsTWF0cml4KSAqIHBvc2l0aW9uKTtcbiAgICAgICAgZ2xfUG9zaXRpb24gPSBwcm9qZWN0aW9uTWF0cml4ICogdmlld01hdHJpeCAqIHdwO1xuICAgICAgfVxuICAgIGAsXG4gICAgZnJhZ21lbnRTaGFkZXI6IGBcbiAgICAgIHVuaWZvcm0gdmVjMyB1WmVuaXRoO1xuICAgICAgdW5pZm9ybSB2ZWMzIHVIb3Jpem9uO1xuICAgICAgdW5pZm9ybSB2ZWMzIHVHcm91bmQ7XG4gICAgICB2YXJ5aW5nIHZlYzMgdldvcmxkRGlyO1xuICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICBmbG9hdCBoID0gY2xhbXAodldvcmxkRGlyLnksIC0xLjAsIDEuMCk7XG4gICAgICAgIHZlYzMgY29sID0gaCA+PSAwLjBcbiAgICAgICAgICA/IG1peCh1SG9yaXpvbiwgdVplbml0aCwgcG93KG1heChoLCAxZS00KSwgMC41NSkpXG4gICAgICAgICAgOiBtaXgodUhvcml6b24sIHVHcm91bmQsIHBvdyhtYXgoLWgsIDFlLTQpLCAwLjQ1KSk7XG4gICAgICAgIGdsX0ZyYWdDb2xvciA9IHZlYzQoY29sLCAxLjApO1xuICAgICAgICAjaW5jbHVkZSA8dG9uZW1hcHBpbmdfZnJhZ21lbnQ+XG4gICAgICAgICNpbmNsdWRlIDxjb2xvcnNwYWNlX2ZyYWdtZW50PlxuICAgICAgfVxuICAgIGAsXG4gIH0pO1xuICByZXR1cm4gbmV3IFRIUkVFLk1lc2goZ2VvLCBtYXQpO1xufVxuXG5mdW5jdGlvbiBjcmVhdGVXYXRlck1hdGVyaWFsKCk6IHsgbWF0OiBUSFJFRS5TaGFkZXJNYXRlcmlhbDsgdVRpbWU6IHsgdmFsdWU6IG51bWJlciB9IH0ge1xuICBjb25zdCB1VGltZSA9IHsgdmFsdWU6IDAgfTtcbiAgY29uc3QgbWF0ID0gbmV3IFRIUkVFLlNoYWRlck1hdGVyaWFsKHtcbiAgICB0cmFuc3BhcmVudDogZmFsc2UsXG4gICAgdW5pZm9ybXM6IHtcbiAgICAgIHVUaW1lLFxuICAgICAgdURlZXA6IHsgdmFsdWU6IG5ldyBUSFJFRS5Db2xvcignIzEzM2EzZCcpIH0sXG4gICAgICB1U2hhbGxvdzogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKCcjMjc3MjZhJykgfSxcbiAgICAgIHVGb2FtOiB7IHZhbHVlOiBuZXcgVEhSRUUuQ29sb3IoJyM3ZGU4Y2YnKSB9LFxuICAgIH0sXG4gICAgdmVydGV4U2hhZGVyOiBgXG4gICAgICB1bmlmb3JtIGZsb2F0IHVUaW1lO1xuICAgICAgdmFyeWluZyB2ZWMyIHZVdjtcbiAgICAgIHZvaWQgbWFpbigpIHtcbiAgICAgICAgdlV2ID0gdXY7XG4gICAgICAgIHZlYzMgcCA9IHBvc2l0aW9uO1xuICAgICAgICBwLnogKz0gc2luKHAueCAqIDEuNCArIHVUaW1lICogMi4yKSAqIDAuMDQgKyBjb3MocC55ICogMC42IC0gdVRpbWUgKiAxLjgpICogMC4wNDtcbiAgICAgICAgZ2xfUG9zaXRpb24gPSBwcm9qZWN0aW9uTWF0cml4ICogbW9kZWxWaWV3TWF0cml4ICogdmVjNChwLCAxLjApO1xuICAgICAgfVxuICAgIGAsXG4gICAgZnJhZ21lbnRTaGFkZXI6IGBcbiAgICAgIHVuaWZvcm0gZmxvYXQgdVRpbWU7XG4gICAgICB1bmlmb3JtIHZlYzMgdURlZXA7XG4gICAgICB1bmlmb3JtIHZlYzMgdVNoYWxsb3c7XG4gICAgICB1bmlmb3JtIHZlYzMgdUZvYW07XG4gICAgICB2YXJ5aW5nIHZlYzIgdlV2O1xuICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICBmbG9hdCB3MSA9IHNpbih2VXYueCAqIDE4LjAgKyB1VGltZSAqIDIuMCArIHNpbih2VXYueSAqIDI4LjAgLSB1VGltZSAqIDEuNSkpO1xuICAgICAgICBmbG9hdCB3MiA9IGNvcyh2VXYueSAqIDQyLjAgLSB1VGltZSAqIDMuMSArIHZVdi54ICogOC4wKTtcbiAgICAgICAgZmxvYXQgYmxlbmQgPSBjbGFtcCgwLjUgKyAwLjM1ICogdzEgKyAwLjIgKiB3MiwgMC4wLCAxLjApO1xuICAgICAgICB2ZWMzIGNvbCA9IG1peCh1RGVlcCwgdVNoYWxsb3csIGJsZW5kKTtcbiAgICAgICAgZmxvYXQgZm9hbSA9IHNtb290aHN0ZXAoMC44NCwgMC45NiwgYmxlbmQpO1xuICAgICAgICBjb2wgPSBtaXgoY29sLCB1Rm9hbSwgZm9hbSAqIDAuNDUpO1xuICAgICAgICBnbF9GcmFnQ29sb3IgPSB2ZWM0KGNvbCwgMS4wKTtcbiAgICAgICAgI2luY2x1ZGUgPHRvbmVtYXBwaW5nX2ZyYWdtZW50PlxuICAgICAgICAjaW5jbHVkZSA8Y29sb3JzcGFjZV9mcmFnbWVudD5cbiAgICAgIH1cbiAgICBgLFxuICB9KTtcbiAgcmV0dXJuIHsgbWF0LCB1VGltZSB9O1xufVxuXG5mdW5jdGlvbiBhZGRCb3goXG4gIHBhcmVudDogVEhSRUUuR3JvdXAsXG4gIGNvbGxpZGVyczogQUFCQltdLFxuICB3OiBudW1iZXIsXG4gIGg6IG51bWJlcixcbiAgZDogbnVtYmVyLFxuICB4OiBudW1iZXIsXG4gIHk6IG51bWJlcixcbiAgejogbnVtYmVyLFxuICBtYXQ6IFRIUkVFLk1hdGVyaWFsLFxuICBvcHRzPzogeyBjb2xsaWRlPzogYm9vbGVhbjsgd2Fsa2FibGU/OiBib29sZWFuOyBzaGFkb3c/OiBib29sZWFuIH1cbik6IFRIUkVFLk1lc2gge1xuICBjb25zdCBtZXNoID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KHcsIGgsIGQpLCBtYXQpO1xuICBtZXNoLnBvc2l0aW9uLnNldCh4LCB5LCB6KTtcbiAgbWVzaC5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgbWVzaC5jYXN0U2hhZG93ID0gb3B0cz8uc2hhZG93ID8/IHRydWU7XG4gIHBhcmVudC5hZGQobWVzaCk7XG4gIGlmIChvcHRzPy5jb2xsaWRlICE9PSBmYWxzZSkge1xuICAgIGNvbGxpZGVycy5wdXNoKHtcbiAgICAgIG1pblg6IHggLSB3IC8gMixcbiAgICAgIG1heFg6IHggKyB3IC8gMixcbiAgICAgIG1pblk6IHkgLSBoIC8gMixcbiAgICAgIG1heFk6IHkgKyBoIC8gMixcbiAgICAgIG1pblo6IHogLSBkIC8gMixcbiAgICAgIG1heFo6IHogKyBkIC8gMixcbiAgICAgIGlzV2Fsa2FibGU6IG9wdHM/LndhbGthYmxlID8/IHRydWUsXG4gICAgfSk7XG4gIH1cbiAgcmV0dXJuIG1lc2g7XG59XG5cbmZ1bmN0aW9uIGJ1aWxkUGFyaXNUb3dlclNpbGhvdWV0dGUoKTogVEhSRUUuR3JvdXAge1xuICBjb25zdCBnID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIGNvbnN0IGlyb25NYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIGNvbG9yOiAweDNiMmMzYixcbiAgICByb3VnaG5lc3M6IDAuNyxcbiAgICBtZXRhbG5lc3M6IDAuNCxcbiAgICBlbWlzc2l2ZTogMHgyNjE0MjAsXG4gICAgZW1pc3NpdmVJbnRlbnNpdHk6IDAuMzUsXG4gIH0pO1xuICAvLyBGb3VyIHRhcGVyZWQgbGVncyBtZWV0aW5nIGF0IGRlY2sgMSAmIDIsIHJpc2luZyB0byBzcGlyZVxuICBmb3IgKGNvbnN0IHN4IG9mIFstMSwgMV0pIHtcbiAgICBmb3IgKGNvbnN0IHN6IG9mIFstMSwgMV0pIHtcbiAgICAgIGNvbnN0IGxlZyA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgyLjIsIDI0LCAyLjIpLCBpcm9uTWF0KTtcbiAgICAgIGxlZy5wb3NpdGlvbi5zZXQoc3ggKiA3LjUsIDExLCBzeiAqIDcuNSk7XG4gICAgICBsZWcucm90YXRpb24ueiA9IHN4ICogMC4yNDtcbiAgICAgIGxlZy5yb3RhdGlvbi54ID0gLXN6ICogMC4yNDtcbiAgICAgIGcuYWRkKGxlZyk7XG4gICAgfVxuICB9XG4gIGNvbnN0IGRlY2sxID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KDEzLCAxLjgsIDEzKSwgaXJvbk1hdCk7XG4gIGRlY2sxLnBvc2l0aW9uLnNldCgwLCAyMSwgMCk7XG4gIGcuYWRkKGRlY2sxKTtcblxuICBjb25zdCBtaWQgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQ3lsaW5kZXJHZW9tZXRyeSgyLjIsIDUuMiwgMjIsIDQpLCBpcm9uTWF0KTtcbiAgbWlkLnJvdGF0aW9uLnkgPSBNYXRoLlBJIC8gNDtcbiAgbWlkLnBvc2l0aW9uLnNldCgwLCAzMiwgMCk7XG4gIGcuYWRkKG1pZCk7XG5cbiAgY29uc3QgZGVjazIgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoNi44LCAxLjQsIDYuOCksIGlyb25NYXQpO1xuICBkZWNrMi5wb3NpdGlvbi5zZXQoMCwgNDIsIDApO1xuICBnLmFkZChkZWNrMik7XG5cbiAgY29uc3Qgc3BpcmUgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQ29uZUdlb21ldHJ5KDIuNCwgMjgsIDQpLCBpcm9uTWF0KTtcbiAgc3BpcmUucm90YXRpb24ueSA9IE1hdGguUEkgLyA0O1xuICBzcGlyZS5wb3NpdGlvbi5zZXQoMCwgNTYsIDApO1xuICBnLmFkZChzcGlyZSk7XG5cbiAgY29uc3QgYmVhY29uID0gbmV3IFRIUkVFLk1lc2goXG4gICAgbmV3IFRIUkVFLlNwaGVyZUdlb21ldHJ5KDAuOSwgMTAsIDEwKSxcbiAgICBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4ZmZkMjdkLFxuICAgICAgZW1pc3NpdmU6IDB4ZmZiODRhLFxuICAgICAgZW1pc3NpdmVJbnRlbnNpdHk6IDIuMCxcbiAgICB9KVxuICApO1xuICBiZWFjb24ucG9zaXRpb24uc2V0KDAsIDcwLjUsIDApO1xuICBnLmFkZChiZWFjb24pO1xuICByZXR1cm4gZztcbn1cblxuLy8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PVxuLy8gTEVWRUwgMTogUEFSSVMgU0VXRVJTXG4vLyA9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09XG5leHBvcnQgZnVuY3Rpb24gYnVpbGRMZXZlbDEoYXNzZXRzOiBMb2FkZWRBc3NldHMpOiBMZXZlbENvbmZpZyB7XG4gIGNvbnN0IHJvb3QgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgcm9vdC5uYW1lID0gJ0xldmVsMV9QYXJpc1Nld2Vycyc7XG4gIGNvbnN0IGNvbGxpZGVyczogQUFCQltdID0gW107XG4gIGNvbnN0IGhhemFyZHM6IEFBQkJbXSA9IFtdO1xuICBjb25zdCB3YXRlclVuaWZvcm1zOiBBcnJheTx7IHZhbHVlOiBudW1iZXIgfT4gPSBbXTtcblxuICBjb25zdCBzdG9uZVRleCA9IGFzc2V0cy50ZXh0dXJlcy5zZXdlclN0b25lLmNsb25lKCk7XG4gIHN0b25lVGV4Lm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgc3RvbmVUZXgucmVwZWF0LnNldCgzLCAyOCk7XG5cbiAgY29uc3Qgd2FsbFRleCA9IGFzc2V0cy50ZXh0dXJlcy5zZXdlclN0b25lLmNsb25lKCk7XG4gIHdhbGxUZXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuICB3YWxsVGV4LnJlcGVhdC5zZXQoMjIsIDMpO1xuXG4gIGNvbnN0IHdhbGt3YXlNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIG1hcDogc3RvbmVUZXgsXG4gICAgY29sb3I6IDB4OWFhNDlhLFxuICAgIHJvdWdobmVzczogMC43OCxcbiAgICBtZXRhbG5lc3M6IDAuMDUsXG4gIH0pO1xuICBjb25zdCB3YWxsTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICBtYXA6IHdhbGxUZXgsXG4gICAgY29sb3I6IDB4NmY3Yzc4LFxuICAgIHJvdWdobmVzczogMC44NSxcbiAgfSk7XG4gIGNvbnN0IGFyY2hNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIGNvbG9yOiAweDRjNTg1YSxcbiAgICByb3VnaG5lc3M6IDAuODIsXG4gIH0pO1xuICBjb25zdCBicmlkZ2VNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIGNvbG9yOiAweDdiNTYzOCxcbiAgICByb3VnaG5lc3M6IDAuNzIsXG4gIH0pO1xuICBjb25zdCBpcm9uTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICBjb2xvcjogMHgyYTMxMzgsXG4gICAgcm91Z2huZXNzOiAwLjQ1LFxuICAgIG1ldGFsbmVzczogMC43LFxuICB9KTtcblxuICAvLyBVbmRlcmdyb3VuZCBtb29keSB2YXVsdCBza3kgZG9tZVxuICByb290LmFkZChjcmVhdGVTa3lEb21lKCcjMTYyNjMyJywgJyMyNjNmNDQnLCAnIzEwMTgxZicpKTtcblxuICAvLyBNYWluIHdhbGthYmxlIGxlZnQgJiByaWdodCBzZXdlciBzdG9uZSBsZWRnZXMgKHo6ICs4IHRvIC0xMTgpXG4gIC8vIExlZnQgd2Fsa3dheTogeCBmcm9tIC03LjUgdG8gLTIuMlxuICBhZGRCb3gocm9vdCwgY29sbGlkZXJzLCA1LjMsIDEuNCwgMTI2LCAtNC44NSwgLTAuNywgLTU1LCB3YWxrd2F5TWF0LCB7IHdhbGthYmxlOiB0cnVlLCBzaGFkb3c6IGZhbHNlIH0pO1xuICAvLyBSaWdodCB3YWxrd2F5OiB4IGZyb20gKzIuMiB0byArNy41XG4gIGFkZEJveChyb290LCBjb2xsaWRlcnMsIDUuMywgMS40LCAxMjYsIDQuODUsIC0wLjcsIC01NSwgd2Fsa3dheU1hdCwgeyB3YWxrYWJsZTogdHJ1ZSwgc2hhZG93OiBmYWxzZSB9KTtcblxuICAvLyBDZW50cmFsIHNld2VyIHdhdGVyIGNoYW5uZWwgKHggZnJvbSAtMi4yIHRvICsyLjIsIGJlbG93IHdhbGt3YXlzKVxuICBjb25zdCB7IG1hdDogd2F0ZXJNYXQsIHVUaW1lIH0gPSBjcmVhdGVXYXRlck1hdGVyaWFsKCk7XG4gIHdhdGVyVW5pZm9ybXMucHVzaCh1VGltZSk7XG4gIGNvbnN0IHdhdGVyUGxhbmUgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSg0LjYsIDEyOCwgMTIsIDY0KSwgd2F0ZXJNYXQpO1xuICB3YXRlclBsYW5lLnJvdGF0aW9uLnggPSAtTWF0aC5QSSAvIDI7XG4gIHdhdGVyUGxhbmUucG9zaXRpb24uc2V0KDAsIC0wLjc1LCAtNTUpO1xuICByb290LmFkZCh3YXRlclBsYW5lKTtcblxuICAvLyBTdGFydGluZyBzdG9uZSBwbGF0Zm9ybSBicmlkZ2luZyBib3RoIHNpZGVzICh6OiArOCB0byAtOClcbiAgYWRkQm94KHJvb3QsIGNvbGxpZGVycywgMTUuMCwgMS40LCAxNiwgMCwgLTAuNywgMCwgd2Fsa3dheU1hdCwgeyB3YWxrYWJsZTogdHJ1ZSwgc2hhZG93OiBmYWxzZSB9KTtcblxuICAvLyBJbnRhY3Qgc3RvbmUgY3Jvc3NpbmdzIGFjcm9zcyB0aGUgc2V3ZXIgY2FuYWxcbiAgYWRkQm94KHJvb3QsIGNvbGxpZGVycywgNS4yLCAwLjUsIDQuNCwgMCwgLTAuMjUsIC0yNCwgYnJpZGdlTWF0LCB7IHdhbGthYmxlOiB0cnVlIH0pO1xuICBhZGRCb3gocm9vdCwgY29sbGlkZXJzLCA1LjIsIDAuNSwgNC40LCAwLCAtMC4yNSwgLTU4LCBicmlkZ2VNYXQsIHsgd2Fsa2FibGU6IHRydWUgfSk7XG4gIGFkZEJveChyb290LCBjb2xsaWRlcnMsIDUuMiwgMC41LCA0LjQsIDAsIC0wLjI1LCAtODgsIGJyaWRnZU1hdCwgeyB3YWxrYWJsZTogdHJ1ZSB9KTtcblxuICAvLyBCcm9rZW4gYnJpZGdlIGdhcCBhdCB6ID0gLTQyIChsZWZ0IHN0dWIgJiByaWdodCBzdHViIHdpdGggYW4gaXNvbGF0ZWQgdHJlYXN1cmUgcGVkZXN0YWwgYWNyb3NzIHdhdGVyIGZvciBCaXNjdWl0ISlcbiAgYWRkQm94KHJvb3QsIGNvbGxpZGVycywgMS42LCAwLjQsIDMuMCwgLTEuNiwgLTAuMiwgLTQyLCBicmlkZ2VNYXQsIHsgd2Fsa2FibGU6IHRydWUgfSk7XG4gIGFkZEJveChyb290LCBjb2xsaWRlcnMsIDEuNiwgMC40LCAzLjAsIDEuNiwgLTAuMiwgLTQyLCBicmlkZ2VNYXQsIHsgd2Fsa2FibGU6IHRydWUgfSk7XG4gIC8vIElzb2xhdGVkIGlzbGFuZCBwZWRlc3RhbCBpbiB0aGUgd2F0ZXIgYXQgeiA9IC00MiAoQmlzY3VpdCBsZWFwcyBoZXJlIHRvIGZldGNoISlcbiAgYWRkQm94KHJvb3QsIGNvbGxpZGVycywgMi4yLCAxLjQsIDIuMiwgMCwgLTAuNSwgLTM2LCBhcmNoTWF0LCB7IGNvbGxpZGU6IGZhbHNlIH0pO1xuXG4gIC8vIEdvYWwgcGxhdGZvcm0gYXQgZmFyIGVuZCAoejogLTEwMiB0byAtMTE4KVxuICBhZGRCb3gocm9vdCwgY29sbGlkZXJzLCAxNS4wLCAxLjQsIDE2LCAwLCAtMC43LCAtMTEwLCB3YWxrd2F5TWF0LCB7IHdhbGthYmxlOiB0cnVlLCBzaGFkb3c6IGZhbHNlIH0pO1xuXG4gIC8vIFNpZGUgd2FsbHMgKGxlZnQgeD0tOC4yLCByaWdodCB4PSs4LjIpICYgYmFjay9mcm9udCB3YWxscyAoYmFjayB3YWxsIGZhciBiZWhpbmQgY2FtZXJhIGF0IHo9KzE4KVxuICBhZGRCb3gocm9vdCwgY29sbGlkZXJzLCAxLjQsIDkuMCwgMTQwLCAtOC4yLCAzLjgsIC01MCwgd2FsbE1hdCwgeyB3YWxrYWJsZTogZmFsc2UgfSk7XG4gIGFkZEJveChyb290LCBjb2xsaWRlcnMsIDEuNCwgOS4wLCAxNDAsIDguMiwgMy44LCAtNTAsIHdhbGxNYXQsIHsgd2Fsa2FibGU6IGZhbHNlIH0pO1xuICBhZGRCb3gocm9vdCwgY29sbGlkZXJzLCAxOC4wLCA5LjAsIDEuNiwgMCwgMy44LCAxOC41LCB3YWxsTWF0LCB7IHdhbGthYmxlOiBmYWxzZSB9KTtcbiAgYWRkQm94KHJvb3QsIGNvbGxpZGVycywgMTguMCwgOS4wLCAxLjYsIDAsIDMuOCwgLTExOC41LCB3YWxsTWF0LCB7IHdhbGthYmxlOiBmYWxzZSB9KTtcbiAgLy8gSW52aXNpYmxlIHBsYXllciByZWFyIGJvdW5kYXJ5IHNvIHBsYXllciBzdGF5cyBpbiBmcm9udCBvZiBzcGF3biB3aGlsZSBjYW1lcmEgaGFzIGNsZWFyIHNpZ2h0bGluZVxuICBjb2xsaWRlcnMucHVzaCh7IG1pblg6IC05LCBtYXhYOiA5LCBtaW5ZOiAtMiwgbWF4WTogNiwgbWluWjogNy4wLCBtYXhaOiA4LjUsIGlzV2Fsa2FibGU6IGZhbHNlIH0pO1xuXG4gIC8vIFRpZ2h0IElyb24gR3JhdGUgQWxjb3ZlIG9uIHRoZSByaWdodCB3YWxsIGF0IHogPSAtNzQgKEJpc2N1aXQgc3F1ZWV6ZXMgdW5kZXIgdGhlIGdyYXRlIHRvIGZldGNoISlcbiAgY29uc3QgZ3JhdGVHcm91cCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICBncmF0ZUdyb3VwLnBvc2l0aW9uLnNldCg3LjM1LCAwLCAtNzQpO1xuICBmb3IgKGxldCBpID0gLTM7IGkgPD0gMzsgaSsrKSB7XG4gICAgY29uc3QgYmFyID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkN5bGluZGVyR2VvbWV0cnkoMC4wNiwgMC4wNiwgMi40LCA4KSwgaXJvbk1hdCk7XG4gICAgYmFyLnBvc2l0aW9uLnNldCgwLCAxLjQ1LCBpICogMC4zMik7XG4gICAgZ3JhdGVHcm91cC5hZGQoYmFyKTtcbiAgfVxuICBjb25zdCBncmF0ZVRvcCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjI1LCAwLjIyLCAyLjQpLCBpcm9uTWF0KTtcbiAgZ3JhdGVUb3AucG9zaXRpb24uc2V0KDAsIDIuNiwgMCk7XG4gIGdyYXRlR3JvdXAuYWRkKGdyYXRlVG9wKTtcbiAgcm9vdC5hZGQoZ3JhdGVHcm91cCk7XG5cbiAgLy8gVmF1bHRlZCBzdG9uZSBhcmNoZXMgKyB3YXJtIHdhbGwgbGFudGVybnMgZXZlcnkgMTQgdW5pdHNcbiAgY29uc3QgYXJjaEdlbyA9IG5ldyBUSFJFRS5Ub3J1c0dlb21ldHJ5KDguMSwgMC42NSwgOCwgMjIsIE1hdGguUEkpO1xuICBmb3IgKGxldCB6ID0gLTQ7IHogPj0gLTExMjsgeiAtPSAxNCkge1xuICAgIGNvbnN0IGFyY2ggPSBuZXcgVEhSRUUuTWVzaChhcmNoR2VvLCBhcmNoTWF0KTtcbiAgICBhcmNoLnBvc2l0aW9uLnNldCgwLCAyLjgsIHopO1xuICAgIGFyY2gucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgcm9vdC5hZGQoYXJjaCk7XG5cbiAgICAvLyBXYWxsIGxhbnRlcm5zIGFsdGVybmF0aW5nIHNpZGVzXG4gICAgY29uc3QgbGFtcEwgPSBjbG9uZVByb3AoYXNzZXRzLCAnU2V3ZXJMYW1wJyk7XG4gICAgbGFtcEwucG9zaXRpb24uc2V0KC03LjQsIDIuNiwgeik7XG4gICAgbGFtcEwucm90YXRpb24ueSA9IE1hdGguUEkgLyAyO1xuICAgIHJvb3QuYWRkKGxhbXBMKTtcblxuICAgIGNvbnN0IGxhbXBSID0gY2xvbmVQcm9wKGFzc2V0cywgJ1Nld2VyTGFtcCcpO1xuICAgIGxhbXBSLnBvc2l0aW9uLnNldCg3LjQsIDIuNiwgeik7XG4gICAgbGFtcFIucm90YXRpb24ueSA9IC1NYXRoLlBJIC8gMjtcbiAgICByb290LmFkZChsYW1wUik7XG4gIH1cblxuICAvLyBDcmF0ZXMgJiBzZXdlciBjb3ZlciBvYnN0YWNsZXMgYWxvbmcgd2Fsa3dheXNcbiAgY29uc3QgY3JhdGVQb3NpdGlvbnM6IEFycmF5PFtudW1iZXIsIG51bWJlcl0+ID0gW1xuICAgIFstNS44LCAtMTVdLFxuICAgIFs1LjYsIC0yOV0sXG4gICAgWy01LjUsIC01MV0sXG4gICAgWzUuNCwgLTY3XSxcbiAgICBbLTUuNiwgLTgyXSxcbiAgICBbNS4yLCAtOTZdLFxuICBdO1xuICBmb3IgKGNvbnN0IFtjeCwgY3pdIG9mIGNyYXRlUG9zaXRpb25zKSB7XG4gICAgY29uc3QgY3JhdGUgPSBjbG9uZVByb3AoYXNzZXRzLCAnQ3JhdGUnKTtcbiAgICBjcmF0ZS5wb3NpdGlvbi5zZXQoY3gsIDAsIGN6KTtcbiAgICByb290LmFkZChjcmF0ZSk7XG4gICAgY29sbGlkZXJzLnB1c2goe1xuICAgICAgbWluWDogY3ggLSAwLjUsXG4gICAgICBtYXhYOiBjeCArIDAuNSxcbiAgICAgIG1pblk6IDAsXG4gICAgICBtYXhZOiAwLjksXG4gICAgICBtaW5aOiBjeiAtIDAuNSxcbiAgICAgIG1heFo6IGN6ICsgMC41LFxuICAgICAgaXNXYWxrYWJsZTogdHJ1ZSxcbiAgICB9KTtcbiAgfVxuXG4gIC8vIEV4aXQgQ2FmZSBQaXBlICsgSXJvbiBMYWRkZXIgYXQgeiA9IC0xMTFcbiAgY29uc3QgZXhpdEdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIGV4aXRHcm91cC5wb3NpdGlvbi5zZXQoMCwgMCwgLTExMSk7XG4gIGNvbnN0IHBpcGUgPSBuZXcgVEhSRUUuTWVzaChcbiAgICBuZXcgVEhSRUUuQ3lsaW5kZXJHZW9tZXRyeSgyLjEsIDIuMSwgNC42LCAxOCwgMSwgdHJ1ZSksXG4gICAgbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4M2I0OTRmLCByb3VnaG5lc3M6IDAuNSwgbWV0YWxuZXNzOiAwLjYsIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUgfSlcbiAgKTtcbiAgcGlwZS5wb3NpdGlvbi5zZXQoMCwgNC44LCAwKTtcbiAgZXhpdEdyb3VwLmFkZChwaXBlKTtcblxuICBjb25zdCBnbG93UmluZyA9IG5ldyBUSFJFRS5NZXNoKFxuICAgIG5ldyBUSFJFRS5Ub3J1c0dlb21ldHJ5KDIuMCwgMC4xNCwgMTAsIDI4KSxcbiAgICBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgICAgY29sb3I6IDB4NWNmMmM4LFxuICAgICAgZW1pc3NpdmU6IDB4MmVlNmM1LFxuICAgICAgZW1pc3NpdmVJbnRlbnNpdHk6IDIuMCxcbiAgICB9KVxuICApO1xuICBnbG93UmluZy5yb3RhdGlvbi54ID0gTWF0aC5QSSAvIDI7XG4gIGdsb3dSaW5nLnBvc2l0aW9uLnNldCgwLCAwLjEyLCAwKTtcbiAgZXhpdEdyb3VwLmFkZChnbG93UmluZyk7XG5cbiAgLy8gSXJvbiBsYWRkZXIgbGVhZGluZyB1cCBpbnRvIHRoZSBjYWZlIHBpcGVcbiAgZm9yIChjb25zdCBzeCBvZiBbLTAuNDUsIDAuNDVdKSB7XG4gICAgY29uc3QgcmFpbCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KDAuMDUsIDAuMDUsIDUuNCwgOCksIGlyb25NYXQpO1xuICAgIHJhaWwucG9zaXRpb24uc2V0KHN4LCAyLjcsIC0wLjgpO1xuICAgIGV4aXRHcm91cC5hZGQocmFpbCk7XG4gIH1cbiAgZm9yIChsZXQgcnkgPSAwLjU7IHJ5IDw9IDUuMDsgcnkgKz0gMC41NSkge1xuICAgIGNvbnN0IHJ1bmcgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQ3lsaW5kZXJHZW9tZXRyeSgwLjA0LCAwLjA0LCAwLjksIDgpLCBpcm9uTWF0KTtcbiAgICBydW5nLnJvdGF0aW9uLnogPSBNYXRoLlBJIC8gMjtcbiAgICBydW5nLnBvc2l0aW9uLnNldCgwLCByeSwgLTAuOCk7XG4gICAgZXhpdEdyb3VwLmFkZChydW5nKTtcbiAgfVxuICByb290LmFkZChleGl0R3JvdXApO1xuXG4gIC8vIFdhdGVyIGhhemFyZCBBQUJCIChmYWxsaW5nIGludG8gc2V3ZXIgd2F0ZXIgcHVzaGVzIHlvdSBiYWNrIHRvIG5lYXJlc3QgbGVkZ2Ugd2l0aCBtaW5vciBkYW1hZ2UpXG4gIGhhemFyZHMucHVzaCh7XG4gICAgbWluWDogLTIuMTUsXG4gICAgbWF4WDogMi4xNSxcbiAgICBtaW5ZOiAtMi4wLFxuICAgIG1heFk6IC0wLjM1LFxuICAgIG1pblo6IC0xMDIsXG4gICAgbWF4WjogLTgsXG4gICAgaXNIYXphcmQ6IHRydWUsXG4gIH0pO1xuXG4gIGNvbnN0IHBpY2t1cHM6IFBpY2t1cERlZltdID0gW1xuICAgIHsgaWQ6ICdsMV9mbG91cl8xJywga2luZDogJ2Zsb3VyJywgeDogLTQuMiwgeTogMC4zNSwgejogLTEyIH0sXG4gICAgeyBpZDogJ2wxX3N1cHBseV8xJywga2luZDogJ3N1cHBseScsIHg6IDQuNSwgeTogMC4zNSwgejogLTE4IH0sXG4gICAgeyBpZDogJ2wxX2Nyb2lzc2FudF8xJywga2luZDogJ2Nyb2lzc2FudCcsIHg6IC00LjgsIHk6IDAuMzUsIHo6IC0zMCB9LFxuICAgIC8vIEFjcm9zcyB0aGUgd2F0ZXIgb24gdGhlIGlzb2xhdGVkIHN0b25lIGlzbGFuZCBcdTIwMTQgQmlzY3VpdCBsZWFwcyBhY3Jvc3MgdG8gZmV0Y2ghXG4gICAge1xuICAgICAgaWQ6ICdsMV9kb2dfY3JvaXNzYW50JyxcbiAgICAgIGtpbmQ6ICdjcm9pc3NhbnQnLFxuICAgICAgeDogMCxcbiAgICAgIHk6IDAuNTUsXG4gICAgICB6OiAtMzYsXG4gICAgICBkb2dGZXRjaE9ubHk6IHRydWUsXG4gICAgICBmZXRjaEhpbnQ6ICdQcmVzcyBbRV0gXHUyMDE0IFNlbmQgQmlzY3VpdCBhY3Jvc3MgdGhlIHdhdGVyIGdhcCEnLFxuICAgIH0sXG4gICAgeyBpZDogJ2wxX3N1cHBseV8yJywga2luZDogJ3N1cHBseScsIHg6IDQuNiwgeTogMC4zNSwgejogLTQ4IH0sXG4gICAgeyBpZDogJ2wxX2Zsb3VyXzInLCBraW5kOiAnZmxvdXInLCB4OiAtNC42LCB5OiAwLjM1LCB6OiAtNjQgfSxcbiAgICAvLyBCZWhpbmQgdGhlIHRpZ2h0IGlyb24gZ3JhdGUgXHUyMDE0IEJpc2N1aXQgc3F1ZWV6ZXMgdGhyb3VnaCB0byBmZXRjaCFcbiAgICB7XG4gICAgICBpZDogJ2wxX2RvZ19mbG91cicsXG4gICAgICBraW5kOiAnZmxvdXInLFxuICAgICAgeDogNy4wNSxcbiAgICAgIHk6IDAuMzUsXG4gICAgICB6OiAtNzQsXG4gICAgICBkb2dGZXRjaE9ubHk6IHRydWUsXG4gICAgICBmZXRjaEhpbnQ6ICdQcmVzcyBbRV0gXHUyMDE0IFNlbmQgQmlzY3VpdCBpbnRvIHRoZSBzZXdlciBncmF0ZSEnLFxuICAgIH0sXG4gICAgeyBpZDogJ2wxX2Nyb2lzc2FudF8yJywga2luZDogJ2Nyb2lzc2FudCcsIHg6IDQuNCwgeTogMC4zNSwgejogLTg0IH0sXG4gICAgeyBpZDogJ2wxX3N1cHBseV8zJywga2luZDogJ3N1cHBseScsIHg6IC00LjUsIHk6IDAuMzUsIHo6IC05NSB9LFxuICBdO1xuXG4gIGNvbnN0IGVuZW1pZXM6IEVuZW15U3Bhd25EZWZbXSA9IFtcbiAgICB7IGtpbmQ6ICdyYXQnLCB4OiAtNC40LCB5OiAwLCB6OiAtMjAsIHBhdHJvbFJhZGl1czogMy41IH0sXG4gICAgeyBraW5kOiAncmF0JywgeDogNC40LCB5OiAwLCB6OiAtMjgsIHBhdHJvbFJhZGl1czogMy41IH0sXG4gICAgeyBraW5kOiAnY2hlZicsIHg6IC00LjYsIHk6IDAsIHo6IC00NiwgcGF0cm9sUmFkaXVzOiAzLjAgfSxcbiAgICB7IGtpbmQ6ICdtYWlsbWFuJywgeDogNC42LCB5OiAwLCB6OiAtNTYsIHBhdHJvbFJhZGl1czogMy41IH0sXG4gICAgeyBraW5kOiAncmF0JywgeDogLTQuMiwgeTogMCwgejogLTcwLCBwYXRyb2xSYWRpdXM6IDQuMCB9LFxuICAgIHsga2luZDogJ2NoZWYnLCB4OiA0LjYsIHk6IDAsIHo6IC03OCwgcGF0cm9sUmFkaXVzOiAzLjIgfSxcbiAgICB7IGtpbmQ6ICdtYWlsbWFuJywgeDogLTQuNSwgeTogMCwgejogLTkyLCBwYXRyb2xSYWRpdXM6IDMuNSB9LFxuICAgIHsga2luZDogJ3JhdCcsIHg6IDMuNSwgeTogMCwgejogLTEwMywgcGF0cm9sUmFkaXVzOiAzLjUgfSxcbiAgXTtcblxuICByZXR1cm4ge1xuICAgIGxldmVsTnVtYmVyOiAxLFxuICAgIG5hbWU6ICdMVkwgMTogUEFSSVMgU0VXRVJTJyxcbiAgICBvYmplY3RpdmVUZXh0OiAnUmVhY2ggdGhlIGNhZmUgcGlwZSBsYWRkZXInLFxuICAgIHNwYXduOiB7IHg6IDAsIHk6IDAuMSwgejogMi41IH0sXG4gICAgZ29hbDogeyB4OiAwLCB5OiAwLCB6OiAtMTExLCByYWRpdXM6IDMuMCB9LFxuICAgIGNvbGxpZGVycyxcbiAgICBoYXphcmRzLFxuICAgIHBpY2t1cHMsXG4gICAgZW5lbWllcyxcbiAgICB3YXRlclVuaWZvcm1zLFxuICAgIGV4aXRCZWFjb246IGdsb3dSaW5nLFxuICAgIHJvb3QsXG4gIH07XG59XG5cbi8vID09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT1cbi8vIExFVkVMIDI6IENBRkUgUElQRVMgJiBBTExFWVxuLy8gPT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PVxuZXhwb3J0IGZ1bmN0aW9uIGJ1aWxkTGV2ZWwyKGFzc2V0czogTG9hZGVkQXNzZXRzKTogTGV2ZWxDb25maWcge1xuICBjb25zdCByb290ID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIHJvb3QubmFtZSA9ICdMZXZlbDJfQ2FmZUFsbGV5JztcbiAgY29uc3QgY29sbGlkZXJzOiBBQUJCW10gPSBbXTtcbiAgY29uc3QgaGF6YXJkczogQUFCQltdID0gW107XG4gIGNvbnN0IHdhdGVyVW5pZm9ybXM6IEFycmF5PHsgdmFsdWU6IG51bWJlciB9PiA9IFtdO1xuXG4gIGNvbnN0IGNvYmJsZVRleCA9IGFzc2V0cy50ZXh0dXJlcy5wYXJpc0NvYmJsZS5jbG9uZSgpO1xuICBjb2JibGVUZXgubmVlZHNVcGRhdGUgPSB0cnVlO1xuICBjb2JibGVUZXgucmVwZWF0LnNldCg2LCAyOCk7XG5cbiAgY29uc3QgcGxhc3RlclRleCA9IGFzc2V0cy50ZXh0dXJlcy5jYWZlUGxhc3Rlci5jbG9uZSgpO1xuICBwbGFzdGVyVGV4Lm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgcGxhc3RlclRleC5yZXBlYXQuc2V0KDE0LCAyKTtcblxuICBjb25zdCBncm91bmRNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIG1hcDogY29iYmxlVGV4LFxuICAgIGNvbG9yOiAweGQ4YzhiNixcbiAgICByb3VnaG5lc3M6IDAuODIsXG4gIH0pO1xuICBjb25zdCBmYWNhZGVNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIG1hcDogcGxhc3RlclRleCxcbiAgICBjb2xvcjogMHhlNmNkYjAsXG4gICAgcm91Z2huZXNzOiAwLjc4LFxuICB9KTtcbiAgY29uc3QgYXduaW5nUmVkID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4YjkyYjI3LCByb3VnaG5lc3M6IDAuNjUgfSk7XG4gIGNvbnN0IGlyb25NYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHgyODJkMzgsIHJvdWdobmVzczogMC40NSwgbWV0YWxuZXNzOiAwLjcyIH0pO1xuICBjb25zdCByb29mTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4Mzg0MzU5LCByb3VnaG5lc3M6IDAuNyB9KTtcblxuICAvLyBXYXJtIFBhcmlzaWFuIHN1bnNldCAvIGdvbGRlbi1ob3VyIGR1c2sgc2t5IGRvbWUhXG4gIHJvb3QuYWRkKGNyZWF0ZVNreURvbWUoJyMyMzMyNWMnLCAnI2U2OGM1NycsICcjMmIyNDM0JykpO1xuXG4gIC8vIERpc3RhbnQgRWlmZmVsLWluc3BpcmVkIFBhcmlzaWFuIGlyb24gdG93ZXIgc2lsaG91ZXR0ZSByaXNpbmcgYWJvdmUgdGhlIHNreWxpbmUhXG4gIGNvbnN0IHRvd2VyID0gYnVpbGRQYXJpc1Rvd2VyU2lsaG91ZXR0ZSgpO1xuICB0b3dlci5wb3NpdGlvbi5zZXQoMTYsIC0yLCAtMTYyKTtcbiAgcm9vdC5hZGQodG93ZXIpO1xuXG4gIC8vIE1haW4gY29iYmxlc3RvbmUgY2FmZSBjb3VydHlhcmQgJiBQYXJpc2lhbiBhbGxleSAoeDogLTEwIHRvICsxMCwgejogKzE4IHRvIC0xMTgpXG4gIGFkZEJveChyb290LCBjb2xsaWRlcnMsIDIwLCAxLjQsIDEzNiwgMCwgLTAuNywgLTUwLCBncm91bmRNYXQsIHsgd2Fsa2FibGU6IHRydWUsIHNoYWRvdzogZmFsc2UgfSk7XG5cbiAgLy8gR2lhbnQgc2V3ZXIgZW1lcmdlbmNlIHBpcGUgb24gbGVmdCBzaWRlIG9mIHNwYXduIGNvdXJ0eWFyZCAoeiA9ICsyLjUsIHggPSAtNi41KSBzbyBjYW1lcmEgdmlldyBpcyAxMDAlIGNsZWFyXG4gIGNvbnN0IGVudHJ5UGlwZSA9IG5ldyBUSFJFRS5NZXNoKFxuICAgIG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KDIuMCwgMi4wLCA0LjAsIDE4LCAxLCB0cnVlKSxcbiAgICBpcm9uTWF0XG4gICk7XG4gIGVudHJ5UGlwZS5yb3RhdGlvbi56ID0gTWF0aC5QSSAvIDI7XG4gIGVudHJ5UGlwZS5wb3NpdGlvbi5zZXQoLTguMiwgMS45LCAxLjgpO1xuICByb290LmFkZChlbnRyeVBpcGUpO1xuXG4gIC8vIFBhcmlzaWFuIEJpc3RybyBGYWNhZGVzIGxpbmluZyBsZWZ0ICh4ID0gLTEwLjgpIGFuZCByaWdodCAoeCA9ICsxMC44KSwgYmFjayB3YWxsIGZhciBiZWhpbmQgY2FtZXJhIGF0IHo9KzIwXG4gIGFkZEJveChyb290LCBjb2xsaWRlcnMsIDEuOCwgMTAuNSwgMTQwLCAtMTAuOCwgNC44LCAtNTAsIGZhY2FkZU1hdCwgeyB3YWxrYWJsZTogZmFsc2UgfSk7XG4gIGFkZEJveChyb290LCBjb2xsaWRlcnMsIDEuOCwgMTAuNSwgMTQwLCAxMC44LCA0LjgsIC01MCwgZmFjYWRlTWF0LCB7IHdhbGthYmxlOiBmYWxzZSB9KTtcbiAgYWRkQm94KHJvb3QsIGNvbGxpZGVycywgMjMsIDguMCwgMS42LCAwLCAzLjYsIDIwLjAsIGZhY2FkZU1hdCwgeyB3YWxrYWJsZTogZmFsc2UgfSk7XG4gIGFkZEJveChyb290LCBjb2xsaWRlcnMsIDIzLCA4LjAsIDEuNiwgMCwgMy42LCAtMTE4LjUsIGZhY2FkZU1hdCwgeyB3YWxrYWJsZTogZmFsc2UgfSk7XG4gIC8vIEludmlzaWJsZSByZWFyIGJvdW5kYXJ5IGF0IHo9KzYuNVxuICBjb2xsaWRlcnMucHVzaCh7IG1pblg6IC0xMSwgbWF4WDogMTEsIG1pblk6IC0yLCBtYXhZOiA2LCBtaW5aOiA2LjUsIG1heFo6IDguMCwgaXNXYWxrYWJsZTogZmFsc2UgfSk7XG5cbiAgLy8gTWFuc2FyZCByb29mcyAmIHJlZCBjYWZlIGF3bmluZ3MgYWxvbmcgdGhlIHN0cmVldFxuICBmb3IgKGxldCB6ID0gLTY7IHogPj0gLTk4OyB6IC09IDE4KSB7XG4gICAgY29uc3QgYXduaW5nTCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgyLjgsIDAuMjQsIDYuOCksIGF3bmluZ1JlZCk7XG4gICAgYXduaW5nTC5wb3NpdGlvbi5zZXQoLTguNiwgMy41LCB6KTtcbiAgICBhd25pbmdMLnJvdGF0aW9uLnogPSAtMC4yNjtcbiAgICBhd25pbmdMLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgIHJvb3QuYWRkKGF3bmluZ0wpO1xuXG4gICAgY29uc3QgYXduaW5nUiA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgyLjgsIDAuMjQsIDYuOCksIGF3bmluZ1JlZCk7XG4gICAgYXduaW5nUi5wb3NpdGlvbi5zZXQoOC42LCAzLjUsIHogLSA2KTtcbiAgICBhd25pbmdSLnJvdGF0aW9uLnogPSAwLjI2O1xuICAgIGF3bmluZ1IuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgcm9vdC5hZGQoYXduaW5nUik7XG5cbiAgICAvLyBXYXJtIHN0cmVldGxhbXBcbiAgICBjb25zdCBsYW1wID0gY2xvbmVQcm9wKGFzc2V0cywgJ1Nld2VyTGFtcCcpO1xuICAgIGxhbXAucG9zaXRpb24uc2V0KC05LjcsIDQuMiwgeiArIDUpO1xuICAgIGxhbXAucm90YXRpb24ueSA9IE1hdGguUEkgLyAyO1xuICAgIHJvb3QuYWRkKGxhbXApO1xuXG4gICAgY29uc3QgbWFuc2FyZEwgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMi40LCAyLjQsIDE2KSwgcm9vZk1hdCk7XG4gICAgbWFuc2FyZEwucG9zaXRpb24uc2V0KC0xMC44LCAxMC44LCB6KTtcbiAgICByb290LmFkZChtYW5zYXJkTCk7XG4gICAgY29uc3QgbWFuc2FyZFIgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMi40LCAyLjQsIDE2KSwgcm9vZk1hdCk7XG4gICAgbWFuc2FyZFIucG9zaXRpb24uc2V0KDEwLjgsIDEwLjgsIHopO1xuICAgIHJvb3QuYWRkKG1hbnNhcmRSKTtcbiAgfVxuXG4gIC8vIEJpc3RybyBjb3VudGVyIG5lYXIgc3Bhd24gKHogPSAtMTApIGhvbGRpbmcgdGhlIGdsZWFtaW5nIFN0YWxlIEJhZ3VldHRlIVxuICBjb25zdCBjb3VudGVyVGFibGUgPSBjbG9uZVByb3AoYXNzZXRzLCAnQ2FmZVRhYmxlJyk7XG4gIGNvdW50ZXJUYWJsZS5wb3NpdGlvbi5zZXQoMCwgMCwgLTEwKTtcbiAgcm9vdC5hZGQoY291bnRlclRhYmxlKTtcblxuICAvLyBTY2F0dGVyZWQgY2FmZSB0YWJsZXMgJiBjcmF0ZXMgZm9yIGNvdmVyL2NvbWJhdCB3ZWF2aW5nXG4gIGNvbnN0IHRhYmxlQ29vcmRzOiBBcnJheTxbbnVtYmVyLCBudW1iZXJdPiA9IFtcbiAgICBbLTUuNiwgLTE4XSxcbiAgICBbNS44LCAtMjRdLFxuICAgIFstNC44LCAtMzhdLFxuICAgIFs1LjIsIC01Ml0sXG4gICAgWy01LjgsIC02OF0sXG4gICAgWzUuNiwgLTgwXSxcbiAgICBbLTQuNiwgLTkyXSxcbiAgXTtcbiAgZm9yIChjb25zdCBbdHgsIHR6XSBvZiB0YWJsZUNvb3Jkcykge1xuICAgIGNvbnN0IHRibCA9IGNsb25lUHJvcChhc3NldHMsICdDYWZlVGFibGUnKTtcbiAgICB0YmwucG9zaXRpb24uc2V0KHR4LCAwLCB0eik7XG4gICAgcm9vdC5hZGQodGJsKTtcbiAgICBjb2xsaWRlcnMucHVzaCh7XG4gICAgICBtaW5YOiB0eCAtIDAuNjUsXG4gICAgICBtYXhYOiB0eCArIDAuNjUsXG4gICAgICBtaW5ZOiAwLFxuICAgICAgbWF4WTogMC44NSxcbiAgICAgIG1pblo6IHR6IC0gMC42NSxcbiAgICAgIG1heFo6IHR6ICsgMC42NSxcbiAgICAgIGlzV2Fsa2FibGU6IHRydWUsXG4gICAgfSk7XG4gIH1cblxuICAvLyBDb2xsYXBzZWQgc3RyZWV0IGZpc3N1cmUgLyBmbG9vZGVkIGNhZmUgZHJhaW4gYXQgeiA9IC00OCAoeDogKzIuOCB0byArOS41KSB3aXRoIGlzb2xhdGVkIGNyb2lzc2FudCBmb3IgQmlzY3VpdCFcbiAgY29uc3QgeyBtYXQ6IHB1ZGRsZU1hdCwgdVRpbWUgfSA9IGNyZWF0ZVdhdGVyTWF0ZXJpYWwoKTtcbiAgd2F0ZXJVbmlmb3Jtcy5wdXNoKHVUaW1lKTtcbiAgY29uc3QgcHVkZGxlID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLlBsYW5lR2VvbWV0cnkoNS41LCA2LjAsIDgsIDgpLCBwdWRkbGVNYXQpO1xuICBwdWRkbGUucm90YXRpb24ueCA9IC1NYXRoLlBJIC8gMjtcbiAgcHVkZGxlLnBvc2l0aW9uLnNldCg2LjUsIDAuMDMsIC00Nik7XG4gIHJvb3QuYWRkKHB1ZGRsZSk7XG5cbiAgLy8gRmVuY2UgYmFycmljYWRlIGJsb2NraW5nIHBsYXllciBmcm9tIGRpcmVjdGx5IHdhbGtpbmcgaW50byB0aGUgY2FmZSBhbGxleSBub29rIGF0IHg9KzguMiwgej0tNDZcbiAgY29uc3Qgbm9va0JhcnJpY2FkZSA9IGNsb25lUHJvcChhc3NldHMsICdCYXJyaWNhZGUnKTtcbiAgbm9va0JhcnJpY2FkZS5wb3NpdGlvbi5zZXQoNS40LCAwLCAtNDYpO1xuICBub29rQmFycmljYWRlLnJvdGF0aW9uLnkgPSBNYXRoLlBJIC8gMjtcbiAgcm9vdC5hZGQobm9va0JhcnJpY2FkZSk7XG4gIGNvbGxpZGVycy5wdXNoKHtcbiAgICBtaW5YOiA0LjksXG4gICAgbWF4WDogNS45LFxuICAgIG1pblk6IDAsXG4gICAgbWF4WTogMS40LFxuICAgIG1pblo6IC00Ny4yLFxuICAgIG1heFo6IC00NC44LFxuICAgIGlzV2Fsa2FibGU6IGZhbHNlLFxuICB9KTtcblxuICAvLyBTdXJ2aXZvciBDYW1wIEJhcnJpY2FkZXMgJiBNZWRpY2FsIFRlbnQgYXQgdGhlIGVuZCBvZiBMZXZlbCAyICh6ID0gLTEwOClcbiAgY29uc3QgY2FtcEdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gIGNhbXBHcm91cC5wb3NpdGlvbi5zZXQoMCwgMCwgLTEwOCk7XG5cbiAgZm9yIChjb25zdCBieCBvZiBbLTYuNSwgLTQuMCwgNC4wLCA2LjVdKSB7XG4gICAgY29uc3QgYmFyID0gY2xvbmVQcm9wKGFzc2V0cywgJ0JhcnJpY2FkZScpO1xuICAgIGJhci5wb3NpdGlvbi5zZXQoYngsIDAsIDQuMCk7XG4gICAgY2FtcEdyb3VwLmFkZChiYXIpO1xuICAgIGNvbGxpZGVycy5wdXNoKHtcbiAgICAgIG1pblg6IGJ4IC0gMS4xLFxuICAgICAgbWF4WDogYnggKyAxLjEsXG4gICAgICBtaW5ZOiAwLFxuICAgICAgbWF4WTogMS40LFxuICAgICAgbWluWjogLTEwNC41LFxuICAgICAgbWF4WjogLTEwMy40LFxuICAgICAgaXNXYWxrYWJsZTogZmFsc2UsXG4gICAgfSk7XG4gIH1cblxuICAvLyBNZWRpY2FsIENhbXAgQmVhY29uIFJpbmcgJiBCYW5uZXJcbiAgY29uc3QgY2FtcFJpbmcgPSBuZXcgVEhSRUUuTWVzaChcbiAgICBuZXcgVEhSRUUuVG9ydXNHZW9tZXRyeSgyLjYsIDAuMTQsIDEwLCAzMiksXG4gICAgbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgIGNvbG9yOiAweDVjZjJjOCxcbiAgICAgIGVtaXNzaXZlOiAweDJlZTZjNSxcbiAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAyLjAsXG4gICAgfSlcbiAgKTtcbiAgY2FtcFJpbmcucm90YXRpb24ueCA9IE1hdGguUEkgLyAyO1xuICBjYW1wUmluZy5wb3NpdGlvbi5zZXQoMCwgMC4xLCAwKTtcbiAgY2FtcEdyb3VwLmFkZChjYW1wUmluZyk7XG5cbiAgLy8gTWVkaWNhbCBDcm9zcyBTaWduIGFib3ZlIHRoZSBjYW1wXG4gIGNvbnN0IHNpZ25CYWNrID0gbmV3IFRIUkVFLk1lc2goXG4gICAgbmV3IFRIUkVFLkJveEdlb21ldHJ5KDMuMiwgMi4yLCAwLjIyKSxcbiAgICBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHhmNmYzZWIsIHJvdWdobmVzczogMC40NSB9KVxuICApO1xuICBzaWduQmFjay5wb3NpdGlvbi5zZXQoMCwgNC40LCAtMy41KTtcbiAgY2FtcEdyb3VwLmFkZChzaWduQmFjayk7XG5cbiAgY29uc3QgY3Jvc3NNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIGNvbG9yOiAweGU2Mzk0NixcbiAgICBlbWlzc2l2ZTogMHhkNjI4MjgsXG4gICAgZW1pc3NpdmVJbnRlbnNpdHk6IDAuNyxcbiAgfSk7XG4gIGNvbnN0IGNyb3NzViA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgwLjQ2LCAxLjQsIDAuMjgpLCBjcm9zc01hdCk7XG4gIGNyb3NzVi5wb3NpdGlvbi5zZXQoMCwgNC40LCAtMy40NSk7XG4gIGNvbnN0IGNyb3NzSCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgxLjQsIDAuNDYsIDAuMjgpLCBjcm9zc01hdCk7XG4gIGNyb3NzSC5wb3NpdGlvbi5zZXQoMCwgNC40LCAtMy40NSk7XG4gIGNhbXBHcm91cC5hZGQoY3Jvc3NWLCBjcm9zc0gpO1xuXG4gIC8vIERvY3RvciBOUEMgd2F2aW5nIGF0IHRoZSBzdXJ2aXZvciBjYW1wIVxuICBjb25zdCBkb2N0b3IgPSBjbG9uZUNoYXJhY3Rlcihhc3NldHMuZG9jdG9yLCBmYWxzZSk7XG4gIGRvY3Rvci5wb3NpdGlvbi5zZXQoMCwgMCwgLTEuMik7XG4gIGRvY3Rvci5yb3RhdGlvbi55ID0gTWF0aC5QSTsgLy8gZmFjZSB0b3dhcmQgaW5jb21pbmcgcGxheWVyICgrWilcbiAgY2FtcEdyb3VwLmFkZChkb2N0b3IpO1xuXG4gIHJvb3QuYWRkKGNhbXBHcm91cCk7XG5cbiAgY29uc3QgcGlja3VwczogUGlja3VwRGVmW10gPSBbXG4gICAgLy8gSWNvbmljIFN0YWxlIEJhZ3VldHRlIHJpZ2h0IG5lYXIgdGhlIHN0YXJ0IG9uIHRoZSBjYWZlIGJpc3RybyB0YWJsZSFcbiAgICB7IGlkOiAnbDJfYmFndWV0dGUnLCBraW5kOiAnYmFndWV0dGUnLCB4OiAwLCB5OiAxLjAsIHo6IC0xMCB9LFxuICAgIHsgaWQ6ICdsMl9mbG91cl8xJywga2luZDogJ2Zsb3VyJywgeDogLTUuNSwgeTogMC4zNSwgejogLTIyIH0sXG4gICAgeyBpZDogJ2wyX2Nyb2lzc2FudF8xJywga2luZDogJ2Nyb2lzc2FudCcsIHg6IDUuNSwgeTogMC4zNSwgejogLTMyIH0sXG4gICAgeyBpZDogJ2wyX3N1cHBseV8xJywga2luZDogJ3N1cHBseScsIHg6IC00LjAsIHk6IDAuMzUsIHo6IC00MiB9LFxuICAgIC8vIEJlaGluZCB0aGUgZmxvb2RlZCBjYWZlIGJhcnJpY2FkZSBcdTIwMTQgQmlzY3VpdCBsZWFwcyBvdmVyIHRvIGZldGNoIVxuICAgIHtcbiAgICAgIGlkOiAnbDJfZG9nX2Nyb2lzc2FudCcsXG4gICAgICBraW5kOiAnY3JvaXNzYW50JyxcbiAgICAgIHg6IDguMixcbiAgICAgIHk6IDAuMzUsXG4gICAgICB6OiAtNDYsXG4gICAgICBkb2dGZXRjaE9ubHk6IHRydWUsXG4gICAgICBmZXRjaEhpbnQ6ICdQcmVzcyBbRV0gXHUyMDE0IFNlbmQgQmlzY3VpdCBvdmVyIHRoZSBiYXJyaWNhZGUhJyxcbiAgICB9LFxuICAgIHsgaWQ6ICdsMl9zdXBwbHlfMicsIGtpbmQ6ICdzdXBwbHknLCB4OiAtNi4yLCB5OiAwLjM1LCB6OiAtNjAgfSxcbiAgICB7IGlkOiAnbDJfZmxvdXJfMicsIGtpbmQ6ICdmbG91cicsIHg6IDUuMCwgeTogMC4zNSwgejogLTcyIH0sXG4gICAgeyBpZDogJ2wyX2Nyb2lzc2FudF8yJywga2luZDogJ2Nyb2lzc2FudCcsIHg6IC01LjIsIHk6IDAuMzUsIHo6IC04NiB9LFxuICBdO1xuXG4gIGNvbnN0IGVuZW1pZXM6IEVuZW15U3Bhd25EZWZbXSA9IFtcbiAgICB7IGtpbmQ6ICdjaGVmJywgeDogLTMuMiwgeTogMCwgejogLTI0LCBwYXRyb2xSYWRpdXM6IDQuMCB9LFxuICAgIHsga2luZDogJ3JhdCcsIHg6IDMuOCwgeTogMCwgejogLTMwLCBwYXRyb2xSYWRpdXM6IDQuNSB9LFxuICAgIHsga2luZDogJ21haWxtYW4nLCB4OiAtMi4wLCB5OiAwLCB6OiAtNDQsIHBhdHJvbFJhZGl1czogNC4yIH0sXG4gICAgeyBraW5kOiAnY2hlZicsIHg6IDMuNCwgeTogMCwgejogLTU2LCBwYXRyb2xSYWRpdXM6IDQuMCB9LFxuICAgIHsga2luZDogJ3JhdCcsIHg6IC00LjIsIHk6IDAsIHo6IC02NCwgcGF0cm9sUmFkaXVzOiA0LjUgfSxcbiAgICB7IGtpbmQ6ICdtYWlsbWFuJywgeDogMi41LCB5OiAwLCB6OiAtNzYsIHBhdHJvbFJhZGl1czogNC4yIH0sXG4gICAgeyBraW5kOiAnY2hlZicsIHg6IC0zLjAsIHk6IDAsIHo6IC04OCwgcGF0cm9sUmFkaXVzOiA0LjAgfSxcbiAgICB7IGtpbmQ6ICdtYWlsbWFuJywgeDogMy4yLCB5OiAwLCB6OiAtOTQsIHBhdHJvbFJhZGl1czogNC4wIH0sXG4gIF07XG5cbiAgcmV0dXJuIHtcbiAgICBsZXZlbE51bWJlcjogMixcbiAgICBuYW1lOiAnTFZMIDI6IENBRkUgUElQRVMgJiBBTExFWScsXG4gICAgb2JqZWN0aXZlVGV4dDogJ0dyYWIgdGhlIFN0YWxlIEJhZ3VldHRlICYgcmVhY2ggdGhlIERvY3RvciEnLFxuICAgIHNwYXduOiB7IHg6IDAsIHk6IDAuMSwgejogMS41IH0sXG4gICAgZ29hbDogeyB4OiAwLCB5OiAwLCB6OiAtMTA4LCByYWRpdXM6IDMuOCB9LFxuICAgIGNvbGxpZGVycyxcbiAgICBoYXphcmRzLFxuICAgIHBpY2t1cHMsXG4gICAgZW5lbWllcyxcbiAgICB3YXRlclVuaWZvcm1zLFxuICAgIGRvY3RvclJvb3Q6IGRvY3RvcixcbiAgICBleGl0QmVhY29uOiBjYW1wUmluZyxcbiAgICByb290LFxuICB9O1xufVxuIiwgImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcblxuZXhwb3J0IGludGVyZmFjZSBXYXJtdXBPcHRpb25zIHtcbiAgcmVuZGVyZXI6IFRIUkVFLldlYkdMUmVuZGVyZXI7XG4gIHNjZW5lOiBUSFJFRS5TY2VuZTtcbiAgY2FtZXJhOiBUSFJFRS5DYW1lcmE7XG4gIGRlZmVycmVkT2JqZWN0cz86IFRIUkVFLk9iamVjdDNEW107XG4gIHRleHR1cmVzPzogVEhSRUUuVGV4dHVyZVtdO1xufVxuXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gd2FybXVwU2hhZGVycyh7XG4gIHJlbmRlcmVyLFxuICBzY2VuZSxcbiAgY2FtZXJhLFxuICBkZWZlcnJlZE9iamVjdHMgPSBbXSxcbiAgdGV4dHVyZXMgPSBbXSxcbn06IFdhcm11cE9wdGlvbnMpOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3Qgc2F2ZWRTdGF0ZTogQXJyYXk8e1xuICAgIG9iajogVEhSRUUuT2JqZWN0M0Q7XG4gICAgdmlzaWJsZTogYm9vbGVhbjtcbiAgICBmcnVzdHVtQ3VsbGVkOiBib29sZWFuO1xuICB9PiA9IFtdO1xuXG4gIGNvbnN0IGxpdmVWaXNpYmxlTGlnaHRzID0gbmV3IFNldDxUSFJFRS5MaWdodD4oKTtcbiAgc2NlbmUudHJhdmVyc2VWaXNpYmxlKChvYmopID0+IHtcbiAgICBpZiAob2JqIGluc3RhbmNlb2YgVEhSRUUuTGlnaHQpIGxpdmVWaXNpYmxlTGlnaHRzLmFkZChvYmopO1xuICB9KTtcblxuICBjb25zdCBzdGFnaW5nR3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgc3RhZ2luZ0dyb3VwLm5hbWUgPSAnX1NoYWRlcldhcm11cFN0YWdpbmcnO1xuICBmb3IgKGNvbnN0IG9iaiBvZiBkZWZlcnJlZE9iamVjdHMpIHtcbiAgICBpZiAoIW9iai5wYXJlbnQpIHN0YWdpbmdHcm91cC5hZGQob2JqKTtcbiAgfVxuICBpZiAoc3RhZ2luZ0dyb3VwLmNoaWxkcmVuLmxlbmd0aCA+IDApIHNjZW5lLmFkZChzdGFnaW5nR3JvdXApO1xuXG4gIHRyeSB7XG4gICAgc2NlbmUudHJhdmVyc2UoKG9iaikgPT4ge1xuICAgICAgaWYgKG9iaiBpbnN0YW5jZW9mIFRIUkVFLkxpZ2h0KSB7XG4gICAgICAgIGlmIChvYmoudmlzaWJsZSAmJiAhbGl2ZVZpc2libGVMaWdodHMuaGFzKG9iaikpIHtcbiAgICAgICAgICBzYXZlZFN0YXRlLnB1c2goe1xuICAgICAgICAgICAgb2JqLFxuICAgICAgICAgICAgdmlzaWJsZTogb2JqLnZpc2libGUsXG4gICAgICAgICAgICBmcnVzdHVtQ3VsbGVkOiBvYmouZnJ1c3R1bUN1bGxlZCxcbiAgICAgICAgICB9KTtcbiAgICAgICAgICBvYmoudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGlmIChvYmogaW5zdGFuY2VvZiBUSFJFRS5DYW1lcmEpIHJldHVybjtcbiAgICAgIGlmICghb2JqLnZpc2libGUgfHwgb2JqLmZydXN0dW1DdWxsZWQpIHtcbiAgICAgICAgc2F2ZWRTdGF0ZS5wdXNoKHtcbiAgICAgICAgICBvYmosXG4gICAgICAgICAgdmlzaWJsZTogb2JqLnZpc2libGUsXG4gICAgICAgICAgZnJ1c3R1bUN1bGxlZDogb2JqLmZydXN0dW1DdWxsZWQsXG4gICAgICAgIH0pO1xuICAgICAgICBvYmoudmlzaWJsZSA9IHRydWU7XG4gICAgICAgIG9iai5mcnVzdHVtQ3VsbGVkID0gZmFsc2U7XG4gICAgICB9XG4gICAgfSk7XG5cbiAgICBmb3IgKGNvbnN0IHRleCBvZiB0ZXh0dXJlcykgcmVuZGVyZXIuaW5pdFRleHR1cmUodGV4KTtcbiAgICBhd2FpdCByZW5kZXJlci5jb21waWxlQXN5bmMoc2NlbmUsIGNhbWVyYSk7XG4gICAgcmVuZGVyZXIucmVuZGVyKHNjZW5lLCBjYW1lcmEpO1xuXG4gICAgYXdhaXQgbmV3IFByb21pc2U8dm9pZD4oKHJlc29sdmUpID0+IHJlcXVlc3RBbmltYXRpb25GcmFtZSgoKSA9PiByZXNvbHZlKCkpKTtcbiAgfSBmaW5hbGx5IHtcbiAgICBmb3IgKGNvbnN0IGVudHJ5IG9mIHNhdmVkU3RhdGUpIHtcbiAgICAgIGVudHJ5Lm9iai52aXNpYmxlID0gZW50cnkudmlzaWJsZTtcbiAgICAgIGVudHJ5Lm9iai5mcnVzdHVtQ3VsbGVkID0gZW50cnkuZnJ1c3R1bUN1bGxlZDtcbiAgICB9XG4gICAgaWYgKHN0YWdpbmdHcm91cC5wYXJlbnQpIHtcbiAgICAgIGZvciAoY29uc3QgY2hpbGQgb2YgWy4uLnN0YWdpbmdHcm91cC5jaGlsZHJlbl0pIHN0YWdpbmdHcm91cC5yZW1vdmUoY2hpbGQpO1xuICAgICAgc2NlbmUucmVtb3ZlKHN0YWdpbmdHcm91cCk7XG4gICAgfVxuICB9XG59XG4iXSwKICAibWFwcGluZ3MiOiAiO0FBQUEsWUFBWUEsWUFBVzs7O0FDNER2QixJQUFNLDBCQUEwQjtBQUdoQyxJQUFNLG1CQUFtQixvQkFBSSxRQUEyQjtBQUV4RCxTQUFTLGdCQUE4QztBQUNyRCxTQUFRLFdBQStDO0FBQ3pEO0FBRUEsU0FBUyxnQkFDUCxTQUNBLElBQ1k7QUFDWixNQUFJLGlCQUFpQixJQUFJLE9BQU8sR0FBRztBQUNqQyxXQUFPLFFBQVEsT0FBTyxJQUFJLE1BQU0sd0JBQXdCLENBQUM7QUFBQSxFQUMzRDtBQUNBLFNBQU8sSUFBSSxRQUFXLENBQUMsU0FBUyxXQUFXO0FBQ3pDLFFBQUksVUFBVTtBQUNkLFVBQU0sUUFBUSxXQUFXLE1BQU07QUFDN0IsVUFBSSxRQUFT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
