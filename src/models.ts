import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export interface LoadedAssets {
  courier: THREE.Group;
  dog: THREE.Group;
  rat: THREE.Group;
  chef: THREE.Group;
  mailman: THREE.Group;
  doctor: THREE.Group;
  props: Map<string, THREE.Object3D>;
  textures: {
    sewerStone: THREE.Texture;
    parisCobble: THREE.Texture;
    cafePlaster: THREE.Texture;
  };
}

function enableShadows(root: THREE.Object3D): void {
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.castShadow = true;
      obj.receiveShadow = true;
    }
  });
}

function loadRepeatTexture(loader: THREE.TextureLoader, url: string, rx: number, ry: number): THREE.Texture {
  const tex = loader.load(url);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(rx, ry);
  tex.anisotropy = 4;
  return tex;
}

export async function loadAllAssets(): Promise<LoadedAssets> {
  const gltfLoader = new GLTFLoader();
  const texLoader = new THREE.TextureLoader();

  const [courierG, dogG, ratG, chefG, mailmanG, doctorG, propsG] = await Promise.all([
    gltfLoader.loadAsync('assets/models/courier.glb'),
    gltfLoader.loadAsync('assets/models/dog.glb'),
    gltfLoader.loadAsync('assets/models/mutant_rat.glb'),
    gltfLoader.loadAsync('assets/models/zombie_chef.glb'),
    gltfLoader.loadAsync('assets/models/zombie_mailman.glb'),
    gltfLoader.loadAsync('assets/models/doctor.glb'),
    gltfLoader.loadAsync('assets/models/props.glb'),
  ]);

  const props = new Map<string, THREE.Object3D>();
  for (const child of propsG.scene.children) {
    // Reset each prop's local position to origin so clones spawn at (0,0,0)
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
    sewerStone: loadRepeatTexture(texLoader, 'assets/textures/sewer_stone.png', 2, 2),
    parisCobble: loadRepeatTexture(texLoader, 'assets/textures/paris_cobble.png', 6, 18),
    cafePlaster: loadRepeatTexture(texLoader, 'assets/textures/cafe_plaster.png', 4, 2),
  };

  return {
    courier: courierG.scene,
    dog: dogG.scene,
    rat: ratG.scene,
    chef: chefG.scene,
    mailman: mailmanG.scene,
    doctor: doctorG.scene,
    props,
    textures,
  };
}

export function cloneProp(assets: LoadedAssets, name: string): THREE.Object3D {
  const src = assets.props.get(name);
  if (!src) {
    return new THREE.Group();
  }
  return src.clone(true);
}

/**
 * Clones a character GLB and creates independent material instances if requested
 * (for flour-dust tinting or hit flash without mutating shared prototypes).
 */
export function cloneCharacter(src: THREE.Group, cloneMaterials = false): THREE.Group {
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
