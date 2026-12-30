import { audit } from "./audit";
import { build } from "./build";
import { buildPlan } from "./build-plan";
import { deploy } from "./deploy";
import { deployPlan } from "./deploy-plan";
import { uploadArtifacts } from "./upload-artifacts";

/** The six hooks Jive's reusable CI/CD pipeline invokes on a Cloudflare Workers + D1 package. */
export const cicd = {
  "build-plan": buildPlan,
  build,
  audit,
  "deploy-plan": deployPlan,
  "upload-artifacts": uploadArtifacts,
  deploy,
};
