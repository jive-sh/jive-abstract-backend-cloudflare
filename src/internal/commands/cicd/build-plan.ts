import { loadPackageJson } from "jive-abstract-library";
import { makeBuildPlanCommand } from "../../common/command";
import { PackageJsonSchema, resolveCloudflareConfig } from "../../public/manifest";
import { computeBuildPlan } from "../../public/plans";

export const buildPlan = makeBuildPlanCommand(
  "build-plan",
  "validate package.json and print this Alchemy Cloudflare backend package's CI/CD build plan as JSON",
  function* (maybeContext) {
    const packageJson = yield* loadPackageJson(PackageJsonSchema);
    const cloudflare = resolveCloudflareConfig(packageJson);
    return computeBuildPlan({ cloudflare, maybeContext });
  },
);
