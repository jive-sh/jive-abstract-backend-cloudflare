import type { Layer } from "effect";
import { makeCicdCommandFactory, type CicdCommandFactory } from "jive-abstract-library";
import { ABSTRACT_PACKAGE_NAME } from "./constants";
import { layerLive } from "./layer";

/** Every hook runs against this abstract's platform layer with automatic CI telemetry tagged to this package. */
export const {
  makeCicdCommand,
  makeBuildPlanCommand,
  makePipelineCommand,
  makeDeployCommand,
  makeDeployPlanCommand,
  makeUnifiedDeployPlanCommand,
}: CicdCommandFactory<Layer.Success<typeof layerLive>> = makeCicdCommandFactory(layerLive, {
  abstraction: ABSTRACT_PACKAGE_NAME,
});
