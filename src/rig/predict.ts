import * as THREE from "three";
import { RapierRigidBody } from "@react-three/rapier";

/** Position of a number locator relative to the die center in the rigid body frame */
export interface BodyLocator {
  value: number;
  position: THREE.Vector3;
}

/**
 * A movement of the visuals inside the rigid body frame that leaves the
 * silhouette of the die unchanged: rotate first, then move by `offset`.
 */
export interface Relabel {
  rotation: THREE.Quaternion;
  offset: THREE.Vector3;
}

/** A rigged die that is registered so the roll can be predicted */
export interface RigEntry {
  id: string;
  target: number;
  getBody: () => RapierRigidBody | null;
  getLocators: () => BodyLocator[] | null;
  /**
   * Called with the movement (in the rigid body frame) that relabels the die
   * or with `null` when the die already lands on the right number.
   */
  apply: (relabel: Relabel | null) => void;
  /** Called when the prediction isn't possible */
  fail: () => void;
}

export const rigRegistry = new Map<string, RigEntry>();

/** Timestep (seconds) of the dice physics, shared with the prediction */
export const PHYSICS_TIME_STEP = 1 / 120;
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
 * All the rotations that map the die's shape onto itself. They are computed
 * from the corners of the collider because the number locators are placed by
 * hand and are too uneven to be mapped onto each other.
 */
export function getShapeSymmetries(vertices: Float32Array): Relabel[] {
  const corners: THREE.Vector3[] = [];
  for (let i = 0; i + 2 < vertices.length; i += 3) {
    corners.push(
      new THREE.Vector3(vertices[i], vertices[i + 1], vertices[i + 2])
    );
  }
  if (corners.length < 3) {
    return [];
  }
  // The origin of the die isn't always its center (e.g. the D4)
  const center = new THREE.Vector3();
  corners.forEach((c) => center.add(c));
  center.divideScalar(corners.length);
  corners.forEach((c) => c.sub(center));
  const size = Math.max(...corners.map((c) => c.length()));
  const tolerance = size * 0.03;

  // Any rotation is defined by where it moves two non-parallel corners
  const a = corners[0];
  const b = corners.find(
    (c) => Math.abs(c.dot(a)) < 0.95 * c.length() * a.length()
  );
  if (!b) {
    return [];
  }
  const inverseBasis = makeBasis(a, b).invert();
  const distance = a.distanceTo(b);
  const symmetries: Relabel[] = [];
  const v = new THREE.Vector3();
  for (const c of corners) {
    if (Math.abs(c.length() - a.length()) > tolerance) {
      continue;
    }
    for (const d of corners) {
      if (
        d === c ||
        Math.abs(d.length() - b.length()) > tolerance ||
        Math.abs(c.distanceTo(d) - distance) > tolerance
      ) {
        continue;
      }
      const q = new THREE.Quaternion().setFromRotationMatrix(
        makeBasis(c, d).multiply(inverseBasis)
      );
      const valid = corners.every((corner) => {
        v.copy(corner).applyQuaternion(q);
        return corners.some((other) => other.distanceTo(v) < tolerance);
      });
      if (valid) {
        const offset = center.clone().sub(v.copy(center).applyQuaternion(q));
        symmetries.push({ rotation: q, offset });
      }
    }
  }
  return symmetries;
}

/**
 * Find a symmetry of the die that makes the locator `target` face up when the
 * body has the rotation `finalRotation`. Rotating the visuals of a die by a
 * symmetry keeps its silhouette the same so the die rolls identically but
 * shows other numbers.
 */
export function findRelabel(
  locators: BodyLocator[],
  symmetries: Relabel[],
  finalRotation: THREE.Quaternion,
  target: number
): Relabel | null {
  const v = new THREE.Vector3();
  const q = new THREE.Quaternion();
  let best: Relabel | null = null;
  let bestDot = -2;
  for (const symmetry of symmetries) {
    q.copy(finalRotation).multiply(symmetry.rotation);
    if (getTopLocatorIndex(locators, q) !== target) {
      continue;
    }
    const dot = v
      .copy(locators[target].position)
      .normalize()
      .applyQuaternion(q)
      .dot(up);
    if (dot > bestDot) {
      bestDot = dot;
      best = symmetry;
    }
  }
  return best;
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
    // The real world only gets its timestep on its first step, which hasn't
    // happened yet. Without this the copy runs at Rapier's default of 1/60 s
    // and ends up somewhere else than the real roll.
    clone.timestep = PHYSICS_TIME_STEP;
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
        const vertices = finalBody.collider(0)?.vertices();
        const relabel = vertices
          ? findRelabel(locators, getShapeSymmetries(vertices), q, targetIndex)
          : null;
        if (relabel) {
          entry.apply(relabel);
        } else {
          entry.fail();
        }
      }
    }
  } finally {
    clone.free();
  }
}
