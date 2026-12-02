import type { HouseholdDO } from "./do/household-do";
export interface JobParams {
  objectId: string;
  runId: string;
  conversationId?: string;
  sources?: import("@cattt/core").Evidence[];
  diaryDate?: string;
  sourceIds?: string[];
  report?: { content: string; diaryDate?: string };
  needsSupplement?: boolean;
}
export interface Env {
  DB: D1Database;
  HOUSEHOLDS: DurableObjectNamespace<HouseholdDO>;
  ASSETS?: R2Bucket;
  TRIAGE_WORKFLOW: Workflow<JobParams>;
  EXTRACT_MEMORY_WORKFLOW: Workflow<JobParams>;
  DAILY_CAT_DIARY_WORKFLOW: Workflow<JobParams>;
  DELEGATION_WORKFLOW: Workflow<JobParams>;
  JWT_SECRET: string;
  CATTT_KEK_V1: string;
  TEST_EMAIL_LOGIN?: string;
  APPLE_CLIENT_IDS?: string;
  APPLE_JWKS_TRANSPORT?: Fetcher;
  APPLE_VERIFIER?: Fetcher;
  EMAIL_VERIFIER?: Fetcher;
  MODEL_TRANSPORT?: Fetcher;
  APNS_TRANSPORT?: Fetcher;
  APNS_TEAM_ID?: string;
  APNS_KEY_ID?: string;
  APNS_PRIVATE_KEY?: string;
  APNS_TOPIC?: string;
}
