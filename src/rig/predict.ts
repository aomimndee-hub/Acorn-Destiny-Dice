import * as THREE from "three";
import { RapierRigidBody } from "@react-three/rapier";

/** Position of a number locator relative to the die center in the rigid body frame */
export interface BodyLocator {
  value: number;
  position: THREE.Vector3;
}

/** A rigged die that is registered so the roll can be predicted */
export interface RigEntry {
  id: string;
  target: number;
  getBody: () => RapierRigidBody | null;
  getLocators: () => BodyLocator[] | null;
  /**
   * Called with the rotation (in the rigid body frame) that relabels the die
   * or with `null` when the die already lands on the right number.
   */
  apply: (symmetry: THREE.Quaternion | null) => void;
  /** Called when the prediction isn't possible */
  fail: () => void;
}

export const rigRegistry = new Map<string, RigEntry>();

/** Run at most this many physics steps (1/120 s each) when predicting */
const MAX_STEPS = 120 * 6;
/** The roll is considered finished when everything is slower than this */
const CALM_SPEED = 0.005;
const CALM_STEPS = 12;

const up = new THREE.Vector3(0, 1, 0);

/** Index of the locator that faces up when the body has the rotation `q` */
export function getTopLocatorIndex(
  locators: BodyLocator[],
  q: THREE.Quaternion
): number {
  const v = new THREE.Vector3();
  let best = -2;
  let index = 0;
  locators.forEach((locator, i) => {
    v.copy(locator.position).normalize().applyQuaternion(q);
    const dot = v.dot(up);
    if (dot > best) {
      best = dot;
      index = i;
    }
  });
  return index;
}

function makeBasis(a: THREE.Vector3, b: THREE.Vector3): THREE.Matrix4 {
  const e1 = a.clone().normalize();
  const e2 = b
    .clone()
    .sub(e1.clone().multiplyScalar(b.dot(e1)))
    .normalize();
  const e3 = new THREE.Vector3().crossVectors(e1, e2);
  return new THREE.Matrix4().makeBasis(e1, e2, e3);
}

/**
 * Find a rotation that is a symmetry of the die (it maps the set of number
 * locators onto itself) and moves the locator `from` onto the locator `to`.
 * Rotating the visuals of a die by a symmetry keeps its silhouette exactly
 * the same so the die rolls identically but shows other numbers.
 */
export function findSymmetry(
  locators: BodyLocator[],
  from: number,
  to: number
): THREE.Quaternion | null {
  if (from === to) {
    return new THREE.Quaternion();
  }
  const dirs = locators.map((l) => l.position.clone().normalize());
  const dFrom = dirs[from];
  const dTo = dirs[to];

  // Pick a reference locator close to the "from" locator
  let ref = -1;
  let bestDot = -2;
  dirs.forEach((d, i) => {
    if (i === from) {
      return;
    }
    const dot = d.dot(dFrom);
    if (Math.abs(dot) > 0.999) {
      return;
    }
    if (dot > bestDot) {
      bestDot = dot;
      ref = i;
    }
  });
  if (ref < 0) {
    return null;
  }

  const basisFromInverse = makeBasis(dFrom, dirs[ref]).invert();
  for (let j = 0; j < dirs.length; j++) {
    if (j === to) {
      continue;
    }
    if (Math.abs(dirs[j].dot(dTo) - bestDot) > 0.01) {
      continue;
    }
    const rotationMatrix = makeBasis(dTo, dirs[j]).multiply(basisFromInverse);
    const q = new THREE.Quaternion().setFromRotationMatrix(rotationMatrix);
    // Make sure every locator ends up on another locator
    const v = new THREE.Vector3();
    const valid = dirs.every((d) => {
      v.copy(d).applyQuaternion(q);
      return dirs.some((other) => other.dot(v) > 0.99);
    });
    if (valid) {
      return q;
    }
  }
  return null;
}

/**
 * Predict how the current roll will end by stepping a copy of the physics
 * world to the end. Rotating the visuals of a die doesn't change the
 * physics so the rigged dice are relabelled right away and then simply roll
 * out naturally and land showing the number the GM asked for.
 */
export function predictAndRelabel(
  world: any,
  rapier: any,
  entries: RigEntry[]
) {
  const raw = typeof world?.raw === "function" ? world.raw() : world;
  const clone = rapier.World.restoreSnapshot(raw.takeSnapshot());
  try {
    let calm = 0;
    for (let step = 0; step < MAX_STEPS; step++) {
      clone.step();
      let fastest = 0;
      clone.bodies.forEach((body: any) => {
        if (body.isDynamic()) {
          const l = body.linvel();
          const a = body.angvel();
          const speed =
            Math.sqrt(l.x * l.x + l.y * l.y + l.z * l.z) +
            Math.sqrt(a.x * a.x + a.y * a.y + a.z * a.z);
          if (speed > fastest) {
            fastest = speed;
          }
        }
      });
      calm = fastest < CALM_SPEED ? calm + 1 : 0;
      if (calm >= CALM_STEPS) {
        break;
      }
    }

    for (const entry of entries) {
      const body = entry.getBody();
      const locators = entry.getLocators();
      if (!body || !locators) {
        entry.fail();
        continue;
      }
      const finalBody = clone.getRigidBody(body.handle);
      if (!finalBody) {
        entry.fail();
        continue;
      }
      const r = finalBody.rotation();
      const q = new THREE.Quaternion(r.x, r.y, r.z, r.w);
      const naturalIndex = getTopLocatorIndex(locators, q);
      const targetIndex = locators.findIndex((l) => l.value === entry.target);
      if (targetIndex < 0) {
        entry.fail();
      } else if (naturalIndex === targetIndex) {
        entry.apply(null);
      } else {
        // The locator with the target number must end up where the natural
        // locator is, so rotate the visuals by a symmetry that does that.
        const symmetry = findSymmetry(locators, targetIndex, naturalIndex);
        if (symmetry) {
          entry.apply(symmetry);
        } else {
          entry.fail();
        }
      }
    }
  } finally {
    clone.free();
  }
}
