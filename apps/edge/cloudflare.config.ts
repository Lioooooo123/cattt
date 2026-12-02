import { bindings, defineConfig, exports } from "cf/config";

const d1Id = process.env.CATTT_D1_ID ?? "00000000-0000-0000-0000-000000000000";

export default defineConfig({
  worker: {
    name: "cattt-edge",
    compatibilityDate: "2026-08-15",
    entrypoint: "src/index.ts",
    env: {
      DB: bindings.d1({
        name: "cattt-control",
        id: d1Id,
      }),
      HOUSEHOLDS: bindings.durableObject({
        worker: "cattt-edge",
        exportName: "HouseholdDO",
      }),
      EXTRACT_MEMORY_WORKFLOW: bindings.workflow({
        name: "cattt-extract-memory",
        worker: "cattt-edge",
        exportName: "ExtractMemoryWorkflow",
      }),
      DELEGATION_WORKFLOW: bindings.workflow({
        name: "cattt-delegation",
        worker: "cattt-edge",
        exportName: "DelegationWorkflow",
      }),
      DAILY_CAT_DIARY_WORKFLOW: bindings.workflow({
        name: "cattt-daily-cat-diary",
        worker: "cattt-edge",
        exportName: "DailyCatDiaryWorkflow",
      }),
    },
    exports: {
      HouseholdDO: exports.durableObject({
        storage: "sqlite",
      }),
      ExtractMemoryWorkflow: exports.workflow({
        name: "cattt-extract-memory",
      }),
      DelegationWorkflow: exports.workflow({
        name: "cattt-delegation",
      }),
      DailyCatDiaryWorkflow: exports.workflow({
        name: "cattt-daily-cat-diary",
      }),
    },
  },
});
