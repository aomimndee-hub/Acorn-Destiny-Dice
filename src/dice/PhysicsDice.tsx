import * as THREE from "three";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CollisionEnterPayload,
  RigidBody,
  RapierRigidBody,
} from "@react-three/rapier";

import { Die } from "../types/Die";
import { getValueFromDiceGroup } from "../helpers/getValueFromDiceGroup";
import { useFrame } from "@react-three/fiber";
import { useAudioListener } from "../audio/AudioListenerProvider";
import { getNextBuffer } from "../audio/getAudioBuffer";
import { PhysicalMaterial } from "../types/PhysicalMaterial";
import { getDieWeightClass } from "../helpers/getDieWeightClass";
import { getDieDensity } from "../helpers/getDieDensity";
import { DiceThrow } from "../types/DiceThrow";
import { DiceTransform } from "../types/DiceTransform";
import { DiceCollider } from "../colliders/DiceCollider";
import { BodyLocator, rigRegistry } from "../rig/predict";

/** Minium linear and angular speed before the dice roll is considered finished */
const MIN_ROLL_FINISHED_SPEED = 0.005;
/** Cool down in MS before dice audio can get played again */
const AUDIO_COOLDOWN = 200;
/** Force stop the physics roll after 5 seconds */
const MAX_ROLL_TIME = 5000;

/** Only start steering a rigged die once it is moving slower than this */
const ASSIST_START_SPEED = 1.0;
/** Fallback: only steer a relabelled die that is almost stopped */
const ASSIST_FALLBACK_SPEED = 0.02;
/** Wait this long (ms) after the throw before a rigged die gets steered */
const ASSIST_DELAY = 600;
/** How long (seconds) the final turn takes: base + per radian to turn */
const ASSIST_BASE_DURATION = 0.45;
const ASSIST_DURATION_PER_RADIAN = 0.25;
/** The leftover sliding movement of the die fades out with this time constant */
const ASSIST_DRIFT_TAU = 0.2;
/** Inner size of the tray and the top of the floor (see TrayColliders) */
const TRAY_HALF_X = 0.46;
const TRAY_HALF_Z = 0.96;
const FLOOR_TOP = 0.005;
const TRAY_MARGIN = 0.01;
/** Rapier body types */
const BODY_FIXED = 1;
const BODY_KINEMATIC = 2;
/** Dot product between the target face and "up" needed to finish a rigged roll */
const ASSIST_ALIGNED_DOT = 0.9995;

function magnitude({ x, y, z }: { x: number; y: number; z: number }) {
  return Math.sqrt(x * x + y * y + z * z);
}

const meshPosition = new THREE.Vector3();
const locatorPosition = new THREE.Vector3();
const worldUp = new THREE.Vector3(0, 1, 0);
const deltaQuaternion = new THREE.Quaternion();
const bodyQuaternion = new THREE.Quaternion();

/**
 * Find the body rotation that places the face with the number `target`
 * facing straight up. Also returns how well the face is currently aligned
 * (1 = perfectly facing up).
 */
function getTargetRotation(
  group: THREE.Group,
  rotation: { x: number; y: number; z: number; w: number },
  target: number
): { goal: THREE.Quaternion; dot: number } | null {
  const mesh = group.getObjectByName("dice")?.children[0];
  if (!mesh) {
    return null;
  }
  const locator = mesh.children.find(
    (child) => parseInt(child.name.slice(12)) === target
  );
  if (!locator) {
    return null;
  }
  mesh.getWorldPosition(meshPosition);
  locator.getWorldPosition(locatorPosition);
  locatorPosition.sub(meshPosition).normalize();
  const dot = locatorPosition.dot(worldUp);
  deltaQuaternion.setFromUnitVectors(locatorPosition, worldUp);
  bodyQuaternion.set(rotation.x, rotation.y, rotation.z, rotation.w);
  const goal = deltaQuaternion.clone().multiply(bodyQuaternion);
  return { goal, dot };
}

interface AssistState {
  startPos: THREE.Vector3;
  velocity: THREE.Vector3;
  startQuaternion: THREE.Quaternion;
  goalQuaternion: THREE.Quaternion;
  vertices: Float32Array;
  duration: number;
  time: number;
  position: THREE.Vector3;
}

/** The vertices of the die mesh in the rigid body's coordinate space */
function getBodyVertices(group: THREE.Group): Float32Array | null {
  const mesh = group.getObjectByName("dice")?.children[0] as
    | THREE.Mesh
    | undefined;
  const body = group.parent;
  const attribute = mesh?.geometry?.getAttribute("position");
  if (!mesh || !body || !attribute) {
    return null;
  }
  body.updateWorldMatrix(true, false);
  mesh.updateWorldMatrix(true, false);
  const toBody = new THREE.Matrix4()
    .copy(body.matrixWorld)
    .invert()
    .multiply(mesh.matrixWorld);
  const stride = attribute.count > 2000 ? Math.ceil(attribute.count / 2000) : 1;
  const out: number[] = [];
  const vertex = new THREE.Vector3();
  for (let i = 0; i < attribute.count; i += stride) {
    vertex.fromBufferAttribute(attribute, i).applyMatrix4(toBody);
    out.push(vertex.x, vertex.y, vertex.z);
  }
  return new Float32Array(out);
}

/** Positions of the number locators relative to the die center in the body frame */
function getBodyLocators(group: THREE.Group): BodyLocator[] | null {
  const mesh = group.getObjectByName("dice")?.children[0];
  const body = group.parent;
  if (!mesh || !body) {
    return null;
  }
  body.updateWorldMatrix(true, false);
  mesh.updateWorldMatrix(true, true);
  const toBody = new THREE.Matrix4().copy(body.matrixWorld).invert();
  const center = new THREE.Vector3()
    .setFromMatrixPosition(mesh.matrixWorld)
    .applyMatrix4(toBody);
  const locators: BodyLocator[] = [];
  for (const locator of mesh.children) {
    if (!locator.name.includes("locator")) {
      continue;
    }
    const position = new THREE.Vector3()
      .setFromMatrixPosition(locator.matrixWorld)
      .applyMatrix4(toBody)
      .sub(center);
    locators.push({ value: parseInt(locator.name.slice(12)), position });
  }
  return locators.length > 0 ? locators : null;
}

/** The extents of the die vertices when rotated by the quaternion */
function getExtents(vertices: Float32Array, q: THREE.Quaternion) {
  const { x, y, z, w } = q;
  const m00 = 1 - 2 * (y * y + z * z);
  const m01 = 2 * (x * y - w * z);
  const m02 = 2 * (x * z + w * y);
  const m10 = 2 * (x * y + w * z);
  const m11 = 1 - 2 * (x * x + z * z);
  const m12 = 2 * (y * z - w * x);
  const m20 = 2 * (x * z - w * y);
  const m21 = 2 * (y * z + w * x);
  const m22 = 1 - 2 * (x * x + y * y);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < vertices.length; i += 3) {
    const vx = vertices[i];
    const vy = vertices[i + 1];
    const vz = vertices[i + 2];
    const px = m00 * vx + m01 * vy + m02 * vz;
    const py = m10 * vx + m11 * vy + m12 * vz;
    const pz = m20 * vx + m21 * vy + m22 * vz;
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (pz < minZ) minZ = pz;
    if (pz > maxZ) maxZ = pz;
  }
  return { minX, maxX, minY, minZ, maxZ };
}

function clampRange(value: number, min: number, max: number) {
  return min > max ? value : Math.min(max, Math.max(min, value));
}

type Vector3Array = [number, number, number];

export function PhysicsDice({
  die,
  dieThrow,
  target,
  onRollFinished,
  children,
  fixedTransform,
  ...props
}: JSX.IntrinsicElements["group"] & {
  die: Die;
  dieThrow: DiceThrow;
  /** The number that must end up facing up (when this die is rigged) */
  target?: number;
  onRollFinished?: (
    id: string,
    number: number,
    transform: DiceTransform
  ) => void;
  fixedTransform?: DiceTransform;
}) {
  const ref = useRef<THREE.Group>(null);
  const rigidBodyRef = useRef<RapierRigidBody>(null);

  // Convert dice throw into THREE values
  const [position] = useState<Vector3Array>(() => {
    const p = fixedTransform ? fixedTransform.position : dieThrow.position;
    return [p.x, p.y, p.z];
  });

  const [rotation] = useState<Vector3Array>(() => {
    const r = fixedTransform ? fixedTransform.rotation : dieThrow.rotation;
    const quaternion = new THREE.Quaternion(r.x, r.y, r.z, r.w);
    const euler = new THREE.Euler().setFromQuaternion(quaternion);
    return [euler.x, euler.y, euler.z];
  });

  const [linearVelocity] = useState<Vector3Array>(() => {
    const v = fixedTransform ? { x: 0, y: 0, z: 0 } : dieThrow.linearVelocity;
    return [v.x, v.y, v.z];
  });

  const [angularVelocity] = useState<Vector3Array>(() => {
    const v = fixedTransform ? { x: 0, y: 0, z: 0 } : dieThrow.angularVelocity;
    return [v.x, v.y, v.z];
  });

  const lockedRef = useRef(false);
  const targetRef = useRef(target);
  targetRef.current = target;
  const mountTimeRef = useRef(performance.now());
  const assistRef = useRef<AssistState | null>(null);
  // "pending" until the roll has been predicted, then "ok" if the die has been
  // relabelled to land on the target number or "failed" if that wasn't possible
  const predictionRef = useRef<"pending" | "ok" | "failed">("pending");
  // The rotation (in the body frame) applied to the visuals of the die
  const relabelRef = useRef<THREE.Quaternion | null>(null);
  const onRollFinishedRef = useRef(onRollFinished);
  onRollFinishedRef.current = onRollFinished;
  const lockDice = useCallback(() => {
    const rigidBody = rigidBodyRef.current;
    if (rigidBody) {
      // Disable rigid body rotation and translation
      // This stops the dice from getting changed after it has finished rolling
      rigidBody.setEnabledRotations(false, false, false, false);
      rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, false);
      rigidBody.setEnabledTranslations(false, false, false, false);
      rigidBody.setLinvel({ x: 0, y: 0, z: 0 }, false);
      lockedRef.current = true;
    }
  }, []);

  /** Put a steered die in its final pose and report the rigged number */
  const finishAssist = useCallback(() => {
    const rigidBody = rigidBodyRef.current;
    const assist = assistRef.current;
    const riggedTarget = targetRef.current;
    if (!rigidBody || !assist || riggedTarget === undefined) {
      return;
    }
    if (lockedRef.current) {
      return;
    }
    const q = assist.goalQuaternion;
    const extents = getExtents(assist.vertices, q);
    const position = {
      x: clampRange(
        assist.position.x,
        -TRAY_HALF_X - extents.minX + TRAY_MARGIN,
        TRAY_HALF_X - extents.maxX - TRAY_MARGIN
      ),
      y: FLOOR_TOP - extents.minY + 0.001,
      z: clampRange(
        assist.position.z,
        -TRAY_HALF_Z - extents.minZ + TRAY_MARGIN,
        TRAY_HALF_Z - extents.maxZ - TRAY_MARGIN
      ),
    };
    const rotation = { x: q.x, y: q.y, z: q.z, w: q.w };
    rigidBody.setBodyType(BODY_FIXED, true);
    rigidBody.setTranslation(position, true);
    rigidBody.setRotation(rotation, true);
    // The visuals can be rotated relative to the body so the final transform
    // has to include that rotation
    const visual = relabelRef.current
      ? q.clone().multiply(relabelRef.current)
      : q;
    onRollFinishedRef.current?.(die.id, riggedTarget, {
      position,
      rotation: { x: visual.x, y: visual.y, z: visual.z, w: visual.w },
    });
    lockDice();
  }, [die.id, lockDice]);

  const checkRollFinished = useCallback(
    (ignorePhysics?: boolean) => {
      const rigidBody = rigidBodyRef.current;
      const group = ref.current;
      if (rigidBody && !lockedRef.current && group) {
        // While a rigged die is being steered the assist finishes the roll
        if (assistRef.current) {
          if (ignorePhysics) {
            finishAssist();
          }
          return;
        }
        // Get the total speed for the dice
        const linVel = rigidBody.linvel();
        const angVel = rigidBody.angvel();
        const speed = magnitude(linVel) + magnitude(angVel);
        // Ensure that the dice is in the tray
        const validPosition = rigidBody.translation().y < 1.5;
        const riggedTarget = targetRef.current;
        // A rigged die isn't finished until the target face is facing up
        if (
          !ignorePhysics &&
          riggedTarget !== undefined &&
          predictionRef.current !== "ok"
        ) {
          const aligned = getTargetRotation(
            group,
            rigidBody.rotation(),
            riggedTarget
          );
          if (aligned && aligned.dot < ASSIST_ALIGNED_DOT) {
            return;
          }
        }
        if (
          ignorePhysics ||
          (speed < MIN_ROLL_FINISHED_SPEED && validPosition)
        ) {
          let value = getValueFromDiceGroup(group);
          // Safety net: if the target face still isn't facing up place it there
          if (riggedTarget !== undefined && value !== riggedTarget) {
            const forced = getTargetRotation(
              group,
              rigidBody.rotation(),
              riggedTarget
            );
            if (forced) {
              rigidBody.setRotation(
                {
                  x: forced.goal.x,
                  y: forced.goal.y,
                  z: forced.goal.z,
                  w: forced.goal.w,
                },
                true
              );
              value = riggedTarget;
            }
          }
          const position = rigidBody.translation();
          const rotation = rigidBody.rotation();
          // The visuals can be rotated relative to the body (rigged dice)
          const visual = relabelRef.current
            ? new THREE.Quaternion(
                rotation.x,
                rotation.y,
                rotation.z,
                rotation.w
              ).multiply(relabelRef.current)
            : rotation;
          const transform = {
            position: { x: position.x, y: position.y, z: position.z },
            rotation: {
              x: visual.x,
              y: visual.y,
              z: visual.z,
              w: visual.w,
            },
          };
          onRollFinished?.(die.id, value, transform);
          lockDice();
        }
      }
    },
    [die.id, lockDice, finishAssist]
  );

  /**
   * Smoothly turn a rigged die so the target face ends up facing up.
   * Once the die has slowed down at the end of its roll the physics body is
   * switched to kinematic and glided into its final pose: the turn is eased,
   * the leftover sliding fades out and the die always rests on the tray floor
   * so nothing rubs against the floor or fights with the physics engine.
   */
  const assistRoll = useCallback(
    (delta: number) => {
      const riggedTarget = targetRef.current;
      const rigidBody = rigidBodyRef.current;
      const group = ref.current;
      if (
        riggedTarget === undefined ||
        !rigidBody ||
        !group ||
        lockedRef.current
      ) {
        return;
      }

      let assist = assistRef.current;
      if (!assist) {
        if (performance.now() - mountTimeRef.current < ASSIST_DELAY) {
          return;
        }
        const speed =
          magnitude(rigidBody.linvel()) + magnitude(rigidBody.angvel());
        if (predictionRef.current === "ok") {
          // The die was relabelled to land on the target number. Only step in
          // as a fallback if it still ended up on the wrong number.
          if (speed > ASSIST_FALLBACK_SPEED) {
            return;
          }
          if (getValueFromDiceGroup(group) === riggedTarget) {
            return;
          }
        } else if (
          predictionRef.current === "pending" ||
          speed > ASSIST_START_SPEED ||
          rigidBody.translation().y > 1.5
        ) {
          return;
        }
        const rotation = rigidBody.rotation();
        const result = getTargetRotation(group, rotation, riggedTarget);
        const vertices = getBodyVertices(group);
        if (!result || !vertices) {
          return;
        }
        const position = rigidBody.translation();
        const linvel = rigidBody.linvel();
        const startQuaternion = new THREE.Quaternion(
          rotation.x,
          rotation.y,
          rotation.z,
          rotation.w
        );
        const angle = startQuaternion.angleTo(result.goal);
        assist = {
          startPos: new THREE.Vector3(position.x, position.y, position.z),
          velocity: new THREE.Vector3(linvel.x, 0, linvel.z),
          startQuaternion,
          goalQuaternion: result.goal,
          vertices,
          duration:
            ASSIST_BASE_DURATION + angle * ASSIST_DURATION_PER_RADIAN,
          time: 0,
          position: new THREE.Vector3(position.x, position.y, position.z),
        };
        assistRef.current = assist;
        rigidBody.setBodyType(BODY_KINEMATIC, true);
        return;
      }

      const dt = Math.min(delta, 0.05);
      assist.time += dt;
      const u = Math.min(1, assist.time / assist.duration);
      const eased = u * u * (3 - 2 * u);
      const q = assist.startQuaternion
        .clone()
        .slerp(assist.goalQuaternion, eased);
      const extents = getExtents(assist.vertices, q);

      // The leftover sliding of the die fades out smoothly
      const drift =
        ASSIST_DRIFT_TAU * (1 - Math.exp(-assist.time / ASSIST_DRIFT_TAU));
      const x = clampRange(
        assist.startPos.x + assist.velocity.x * drift,
        -TRAY_HALF_X - extents.minX + TRAY_MARGIN,
        TRAY_HALF_X - extents.maxX - TRAY_MARGIN
      );
      const z = clampRange(
        assist.startPos.z + assist.velocity.z * drift,
        -TRAY_HALF_Z - extents.minZ + TRAY_MARGIN,
        TRAY_HALF_Z - extents.maxZ - TRAY_MARGIN
      );
      // Keep the lowest corner of the die just touching the floor
      const floorY = FLOOR_TOP - extents.minY + 0.001;
      const y =
        assist.position.y + (floorY - assist.position.y) * (1 - Math.exp(-25 * dt));
      assist.position.set(x, y, z);

      rigidBody.setNextKinematicTranslation(assist.position);
      rigidBody.setNextKinematicRotation(q);

      if (assist.time >= assist.duration) {
        finishAssist();
      }
    },
    [finishAssist]
  );

  const handleFrame = useCallback(
    (_state: unknown, delta: number) => {
      assistRoll(delta);
      checkRollFinished();
    },
    [assistRoll, checkRollFinished]
  );
  useFrame(handleFrame);

  // Register rigged dice so the roll can be predicted and the die relabelled
  useEffect(() => {
    if (target === undefined || fixedTransform) {
      return;
    }
    rigRegistry.set(die.id, {
      id: die.id,
      target,
      getBody: () => rigidBodyRef.current,
      getLocators: () => (ref.current ? getBodyLocators(ref.current) : null),
      apply: (symmetry) => {
        const group = ref.current;
        if (symmetry && group) {
          const dice = group.getObjectByName("dice");
          const body = group.parent;
          const parent = dice?.parent;
          if (!dice || !body || !parent) {
            predictionRef.current = "failed";
            return;
          }
          // Convert the symmetry from the body frame to the frame of the visuals
          body.updateWorldMatrix(true, false);
          parent.updateWorldMatrix(true, false);
          const toBody = new THREE.Matrix4()
            .copy(body.matrixWorld)
            .invert()
            .multiply(parent.matrixWorld);
          const frame = new THREE.Quaternion();
          toBody.decompose(new THREE.Vector3(), frame, new THREE.Vector3());
          const local = frame
            .clone()
            .invert()
            .multiply(symmetry)
            .multiply(frame);
          dice.quaternion.premultiply(local);
          dice.position.applyQuaternion(local);
          relabelRef.current = symmetry.clone();
        }
        predictionRef.current = "ok";
      },
      fail: () => {
        predictionRef.current = "failed";
      },
    });
    return () => {
      rigRegistry.delete(die.id);
    };
  }, []);

  // Lock the dice when we have a manual transform
  useEffect(() => {
    if (fixedTransform) {
      lockDice();
    }
  }, [fixedTransform]);

  // Stop the roll if over the max roll time
  useEffect(() => {
    let timeout = setTimeout(() => {
      if (!lockedRef.current) {
        console.warn("Roll exceeded max roll time: stopping dice");
        checkRollFinished(true);
      }
    }, MAX_ROLL_TIME);

    return () => {
      clearTimeout(timeout);
    };
  }, [checkRollFinished]);

  const listener = useAudioListener();
  const lastAudioTimeRef = useRef(0);
  const handleCollision = useCallback(
    ({ rigidBodyObject }: CollisionEnterPayload) => {
      if (performance.now() - lastAudioTimeRef.current < AUDIO_COOLDOWN) {
        return;
      }
      const group = ref.current;
      // TODO: remove conditional when this gets merged https://github.com/pmndrs/react-three-rapier/pull/151/commits
      const physicalMaterial: PhysicalMaterial =
        rigidBodyObject?.userData?.material || "LEATHER";
      const linvel = rigidBodyRef.current?.linvel();
      if (group && physicalMaterial && linvel) {
        const speed = magnitude(linvel);
        const weightClass = getDieWeightClass(die);
        const buffer = getNextBuffer(weightClass, physicalMaterial);
        if (buffer && listener) {
          const sound = new THREE.PositionalAudio(listener);
          sound.setBuffer(buffer);
          sound.setRefDistance(3);
          sound.play();
          // Modulate sound volume based off of the speed of the colliding dice
          sound.setVolume(Math.min(speed / 5, 1));
          sound.onEnded = () => {
            group.remove(sound);
          };
          group.add(sound);
          lastAudioTimeRef.current = performance.now();
        }
      }
    },
    []
  );

  const userData = useMemo(
    () => ({ material: "DICE", dieId: die.id }),
    [die.id]
  );

  return (
    <RigidBody
      // Increase gravity on the dice to offset the non-standard dice size.
      // Dice are around 10x larger then they should be to account for
      // physics errors when shown at proper size.
      gravityScale={2}
      density={getDieDensity(die)}
      friction={0.1}
      position={position}
      rotation={rotation}
      linearVelocity={linearVelocity}
      angularVelocity={angularVelocity}
      ref={rigidBodyRef}
      onCollisionEnter={handleCollision}
      userData={userData}
    >
      <group ref={ref} {...props}>
        <DiceCollider diceType={die.type} />
        {children}
      </group>
    </RigidBody>
  );
}
