import { defineRailway, github, project, service, volume } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
// The Sui mainnet test deployment (sui.bursr.xyz). Variables stay unmanaged: secrets are set
// on Railway only, never in this file.
export const partial = "dazzling-compassion";
export default defineRailway(() => {
  // The SQLite database lives here (DATABASE_URL=file:/data/sui-mainnet.db). Declared so apply never drops it.
  const data = volume("dazzling-compassion-volume", { region: "us-east4-eqdc4a", sizeMB: 5000 });

  const dazzlingCompassion = service("dazzling-compassion", {
    source: github("stephentony100/bursr", { branch: "sui", checkSuites: false }),
    build: { buildCommand: "npm run build", buildEnvironment: "V3", builder: "RAILPACK" },
    start: "npm run start:prod -w apps/web",
    healthcheck: "/api/health",
    healthcheckTimeout: 300,
    replicas: { "us-east4-eqdc4a": 1 },
    domains: ["sui.bursr.xyz"],
    volumeMounts: { "/data": data },
  });

  return project("marvelous-harmony", {
    variables: { managed: false },
    resources: [data, dazzlingCompassion],
  });
});
