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

/** Minium linear and angular speed before the dice roll is considered finished */
const MIN_ROLL_FINISHED_SPEED = 0.005;
/** Cool down in MS before dice audio can get played again */
const AUDIO_COOLDOWN = 200;
/** Force stop the physics roll after 5 seconds */
const MAX_ROLL_TIME = 5000;

/** Only start steering a rigged die once it is moving slower than this */
const ASSIST_START_SPEED = 1.0;
/** Wait this long (ms) after the throw before a rigged die gets steered */
const ASSIST_DELAY = 600;
/** Fastest turning speed (rad/s) while a rigged die is being steered */
const ASSIST_MAX_TURN_SPEED = 6;
/** How quickly the turning eases out (higher = faster) */
const ASSIST_EASE = 6;
/** Damping applied while steering so the die glides to a natural stop */
const ASSIST_DAMPING = 8;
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
  const assistingRef = useRef(false);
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

  const checkRollFinished = useCallback(
    (ignorePhysics?: boolean) => {
      const rigidBody = rigidBodyRef.current;
      const group = ref.current;
      if (rigidBody && !lockedRef.current && group) {
        // Get the total speed for the dice
        const linVel = rigidBody.linvel();
        const angVel = rigidBody.angvel();
        const speed = magnitude(linVel) + magnitude(angVel);
        // Ensure that the dice is in the tray
        const validPosition = rigidBody.translation().y < 1.5;
        const riggedTarget = targetRef.current;
        // A rigged die isn't finished until the target face is facing up
        if (!ignorePhysics && riggedTarget !== undefined) {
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
          const transform = {
            position: { x: position.x, y: position.y, z: position.z },
            rotation: {
              x: rotation.x,
              y: rotation.y,
              z: rotation.z,
              w: rotation.w,
            },
          };
          onRollFinished?.(die.id, value, transform);
          lockDice();
        }
      }
    },
    [die.id, lockDice]
  );

  /**
   * Gently steer a rigged die so the target face ends up facing up.
   * This only kicks in once the die has slowed down at the end of its roll
   * so the tumble itself is still driven by the real physics simulation.
   */
  const assistRoll = useCallback((delta: number) => {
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
    if (performance.now() - mountTimeRef.current < ASSIST_DELAY) {
      return;
    }
    const speed = magnitude(rigidBody.linvel()) + magnitude(rigidBody.angvel());
    if (speed > ASSIST_START_SPEED || rigidBody.translation().y > 1.5) {
      return;
    }
    const rotation = rigidBody.rotation();
    const result = getTargetRotation(group, rotation, riggedTarget);
    if (!result) {
      return;
    }
    // Let the die slow down smoothly instead of freezing or sliding on ice
    if (!assistingRef.current) {
      assistingRef.current = true;
      rigidBody.setLinearDamping(ASSIST_DAMPING);
      rigidBody.setAngularDamping(ASSIST_DAMPING);
    }
    // Turn towards the target face with an eased, speed limited rotation
    const dt = Math.min(delta, 0.05);
    const current = new THREE.Quaternion(
      rotation.x,
      rotation.y,
      rotation.z,
      rotation.w
    );
    const angle = current.angleTo(result.goal);
    if (angle > 1e-4) {
      const eased = angle * (1 - Math.exp(-ASSIST_EASE * dt));
      const step = Math.min(
        angle,
        Math.max(Math.min(eased, ASSIST_MAX_TURN_SPEED * dt), 0.4 * dt)
      );
      current.rotateTowards(result.goal, step);
      rigidBody.setRotation(
        { x: current.x, y: current.y, z: current.z, w: current.w },
        true
      );
    }
  }, []);

  const handleFrame = useCallback(
    (_state: unknown, delta: number) => {
      assistRoll(delta);
      checkRollFinished();
    },
    [assistRoll, checkRollFinished]
  );
  useFrame(handleFrame);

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
