import { bindings, defineConfig, exports } from "cf/config";

const d1Id = process.env.CATTT_D1_ID ?? "00000000-0000-0000-0000-000000000000";
// CATTT_STAGE=staging 时部署一套名字全带后缀的独立环境（Worker、D1、Workflow 名在账号内都必须唯一）。
const stage = process.env.CATTT_STAGE;
const suffix = stage ? `-${stage}` : "";
const worker = `cattt-edge${suffix}`;

export default defineConfig({
  worker: {
    name: worker,
    compatibilityDate: "2026-08-15",
    observability: { enabled: true },
    entrypoint: "src/index.ts",
    env: {
      DB: bindings.d1({
        name: `cattt-control${suffix}`,
        id: d1Id,
      }),
      HOUSEHOLDS: bindings.durableObject({
        worker,
        exportName: "HouseholdDO",
      }),
      TRIAGE_WORKFLOW: bindings.workflow({
        name: `cattt-triage${suffix}`,
        worker,
        exportName: "TriageWorkflow",
      }),
      EXTRACT_MEMORY_WORKFLOW: bindings.workflow({
        name: `cattt-extract-memory${suffix}`,
        worker,
        exportName: "ExtractMemoryWorkflow",
      }),
      DELEGATION_WORKFLOW: bindings.workflow({
        name: `cattt-delegation${suffix}`,
        worker,
        exportName: "DelegationWorkflow",
      }),
      DAILY_CAT_DIARY_WORKFLOW: bindings.workflow({
        name: `cattt-daily-cat-diary${suffix}`,
        worker,
        exportName: "DailyCatDiaryWorkflow",
      }),
    },
    exports: {
      HouseholdDO: exports.durableObject({
        storage: "sqlite",
      }),
      TriageWorkflow: exports.workflow({ name: `cattt-triage${suffix}` }),
      ExtractMemoryWorkflow: exports.workflow({
        name: `cattt-extract-memory${suffix}`,
      }),
      DelegationWorkflow: exports.workflow({
        name: `cattt-delegation${suffix}`,
      }),
      DailyCatDiaryWorkflow: exports.workflow({
        name: `cattt-daily-cat-diary${suffix}`,
      }),
    },
  },
});
