import * as THREE from "three";
import { useLayoutEffect, useMemo, useRef } from "react";

const UP = new THREE.Vector3(0, 1, 0);
/** Which side of the die the sprout grows from (unit-ish vector) */
const GROW_DIRECTION = new THREE.Vector3(0.35, 0.9, 0.25).normalize();

/**
 * A little acorn sprout (stem with two leaves) that grows from one corner
 * of the die. It's purely decorative: it's not part of the physics collider
 * and it isn't a locator so it never changes which number is read.
 * It must be rendered as a child of the die mesh.
 */
export function AcornSprout() {
  const ref = useRef<THREE.Group>(null);

  const leafGeometry = useMemo(() => {
    const shape = new THREE.Shape();
    shape.moveTo(0, 0);
    shape.quadraticCurveTo(0.17, 0.1, 0, 0.36);
    shape.quadraticCurveTo(-0.17, 0.1, 0, 0);
    return new THREE.ExtrudeGeometry(shape, {
      depth: 0.02,
      bevelEnabled: false,
    });
  }, []);

  // Move the sprout to the corner of the parent die mesh that is the
  // furthest in the grow direction and point it away from the die center.
  useLayoutEffect(() => {
    const group = ref.current;
    const mesh = group?.parent as THREE.Mesh | null | undefined;
    const position = mesh?.geometry?.getAttribute("position");
    if (!group || !position) {
      return;
    }
    const vertex = new THREE.Vector3();
    const best = new THREE.Vector3();
    let bestDot = -Infinity;
    for (let i = 0; i < position.count; i++) {
      vertex.fromBufferAttribute(position, i);
      const dot = vertex.dot(GROW_DIRECTION);
      if (dot > bestDot) {
        bestDot = dot;
        best.copy(vertex);
      }
    }
    if (best.lengthSq() === 0) {
      return;
    }
    group.position.copy(best).multiplyScalar(0.96);
    group.quaternion.setFromUnitVectors(UP, best.clone().normalize());
  }, []);

  return (
    <group ref={ref} name="acorn-sprout">
      {/* Stem */}
      <mesh position={[0, 0.12, 0]} castShadow>
        <cylinderGeometry args={[0.028, 0.045, 0.26, 8]} />
        <meshStandardMaterial color="#8b6a52" roughness={0.8} />
      </mesh>
      {/* Leaves */}
      <mesh
        geometry={leafGeometry}
        position={[0, 0.2, 0]}
        rotation={[0, 0, -0.85]}
        castShadow
      >
        <meshStandardMaterial
          color="#7be36c"
          roughness={0.6}
          side={THREE.DoubleSide}
        />
      </mesh>
      <mesh
        geometry={leafGeometry}
        position={[0, 0.2, 0]}
        rotation={[0, 2.4, -0.85]}
        castShadow
      >
        <meshStandardMaterial
          color="#5ccf5a"
          roughness={0.6}
          side={THREE.DoubleSide}
        />
      </mesh>
    </group>
  );
}
