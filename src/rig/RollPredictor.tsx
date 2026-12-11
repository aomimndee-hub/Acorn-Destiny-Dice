import { useRef } from "react";
import { useFrame } from "@react-three/fiber";
import { useRapier } from "@react-three/rapier";

import { predictAndRelabel, rigRegistry } from "./predict";

/**
 * Lives inside the physics world of a roll. As soon as all the rigged dice
 * are in the world it predicts how the roll will end and relabels the dice
 * so they land on the numbers chosen by the GM.
 */
export function RollPredictor({ expectedIds }: { expectedIds: string[] }) {
  const { world, rapier } = useRapier();
  const frames = useRef(0);
  const done = useRef(false);

  useFrame(() => {
    if (done.current) {
      return;
    }
    frames.current++;
    const entries = expectedIds
      .map((id) => rigRegistry.get(id))
      .filter((entry) => entry !== undefined)
      .map((entry) => entry as NonNullable<typeof entry>);
    const ready = entries.filter((entry) => entry.getBody() !== null);
    if (ready.length < expectedIds.length && frames.current < 30) {
      return;
    }
    done.current = true;
    if (ready.length === 0) {
      return;
    }
    try {
      predictAndRelabel(world, rapier, ready);
    } catch (error) {
      console.warn("Roll prediction failed", error);
      for (const entry of ready) {
        entry.fail();
      }
    }
  });

  return null;
}
