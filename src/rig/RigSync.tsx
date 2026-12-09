import OBR from "@owlbear-rodeo/sdk";
import { useEffect } from "react";

import { readRules, useRigStore } from "./rig";

/** Keep the rig rules and the identity of the current player up to date */
export function RigSync() {
  useEffect(() => {
    let cancelled = false;
    const { setRules, setIdentity } = useRigStore.getState();

    Promise.all([OBR.player.getId(), OBR.player.getRole()])
      .then(([id, role]) => {
        if (!cancelled) {
          setIdentity(id, role);
        }
      })
      .catch(() => {});

    OBR.room
      .getMetadata()
      .then((metadata) => {
        if (!cancelled) {
          setRules(readRules(metadata));
        }
      })
      .catch(() => {});

    const unsubscribe = OBR.room.onMetadataChange((metadata) => {
      setRules(readRules(metadata));
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  return null;
}
