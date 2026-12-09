import { useTexture } from "@react-three/drei";

import albedo from "./albedo.jpg";
// The Acorn skin re-uses the UV layout of the walnut dice
// so the grain, roughness and engraved numbers come from the walnut maps.
import orm from "../walnut/orm.jpg";
import normal from "../walnut/normal.jpg";
import { gltfTexture } from "../../helpers/gltfTexture";

export function AcornMaterial(
  props: JSX.IntrinsicElements["meshStandardMaterial"]
) {
  const [albedoMap, ormMap, normalMap] = useTexture(
    [albedo, orm, normal],
    (textures) => gltfTexture(textures, ["SRGB", "LINEAR", "LINEAR"])
  );

  return (
    <meshStandardMaterial
      map={albedoMap}
      aoMap={ormMap}
      roughnessMap={ormMap}
      metalnessMap={ormMap}
      normalMap={normalMap}
      {...props}
    />
  );
}
