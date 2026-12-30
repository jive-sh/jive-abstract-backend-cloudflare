import { BunFileSystem } from "@effect/platform-bun";
import { Layer } from "effect";
import { OSPlatformImpl } from "jive-abstract-library";

/** Live platform services required by all `jive-backend-cloudflare` CI/CD hooks. */
export const layerLive = Layer.mergeAll(BunFileSystem.layer, OSPlatformImpl.Layer);
