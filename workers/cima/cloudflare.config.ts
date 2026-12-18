import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "cima-interactions",
    entrypoint,
    compatibilityDate: "2026-11-05",
    triggers: [triggers.scheduled({ schedule: "*/10 * * * *" })],
    env: {
      DB: bindings.d1({ name: "uabc-app", id: "221b53b8-f13f-4923-bc2c-971bf7f5b47a" }),
      OPTIMIZER: bindings.worker({ worker: "uabc-optimizer" }),
      CIMA_HEARTBEAT_SECRET: bindings.secret(),
    },
    observability: {
      enabled: true,
      headSamplingRate: 0.1,
      logs: {
        invocationLogs: true,
      },
    },
  },
});
