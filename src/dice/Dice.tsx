import React from "react";
import { Die } from "../types/Die";

import { DiceMesh } from "../meshes/DiceMesh";
import { DiceMaterial } from "../materials/DiceMaterial";
import { AcornSprout } from "../materials/acorn/AcornSprout";

type DiceProps = JSX.IntrinsicElements["group"] & { die: Die };

export const Dice = React.forwardRef<THREE.Group, DiceProps>(
  ({ die, children, ...props }, ref) => {
    return (
      <DiceMesh
        diceType={die.type}
        {...props}
        sharp={die.style === "WALNUT" || die.style === "ACORN"}
        ref={ref}
      >
        <DiceMaterial diceStyle={die.style} />
        {die.style === "ACORN" && <AcornSprout />}
        {children}
      </DiceMesh>
    );
  }
);
