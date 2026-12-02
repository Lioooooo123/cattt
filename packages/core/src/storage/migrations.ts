import type { SqlDriver } from "./driver";
const statements = [
  `CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,                 
  nickname TEXT NOT NULL,
  role TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  left_at INTEGER
)`,
  `CREATE TABLE IF NOT EXISTS sync_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,           
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL,                    
  visibility_scope TEXT NOT NULL,      
  owner_member_id TEXT,                
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_sync_events_scope ON sync_events(seq, visibility_scope, owner_member_id)`,
  `CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                  
  owner_member_id TEXT,                
  status TEXT NOT NULL DEFAULT 'active', 
  pending_followup INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_conv_dm_owner ON conversations(owner_member_id) WHERE kind = 'dm'`,
  `CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  sender_kind TEXT NOT NULL,           
  sender_member_id TEXT,
  status TEXT NOT NULL,                
  content TEXT NOT NULL,
  visible_len INTEGER NOT NULL DEFAULT 0,
  client_op_id TEXT UNIQUE,            
  reply_to_id TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages(conversation_id, created_at)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  message_id UNINDEXED,
  conversation_id UNINDEXED,
  content_tok,
  tokenize = 'unicode61 remove_diacritics 2'
)`,
  `CREATE TABLE IF NOT EXISTS diaries (
  id TEXT PRIMARY KEY,
  author_member_id TEXT NOT NULL,
  date_key TEXT NOT NULL,              
  content TEXT NOT NULL,
  cat_allowed INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1,
  client_op_id TEXT UNIQUE,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_diaries_author_date ON diaries(author_member_id, date_key)`,
  `CREATE TABLE IF NOT EXISTS diary_client_ops (
  client_op_id TEXT PRIMARY KEY,
  diary_id TEXT NOT NULL,
  author_member_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
)`,
  `INSERT OR IGNORE INTO diary_client_ops(client_op_id, diary_id, author_member_id, created_at)
  SELECT client_op_id, id, author_member_id, updated_at FROM diaries WHERE client_op_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                  
  subject_member_id TEXT,              
  predicate TEXT NOT NULL,             
  content TEXT NOT NULL,
  search_terms TEXT NOT NULL DEFAULT '',
  source_scope TEXT NOT NULL,          
  source_member_id TEXT NOT NULL,
  source_entity_id TEXT,
  source_rev INTEGER NOT NULL DEFAULT 1,
  evidence_quote TEXT,
  relay_policy TEXT NOT NULL,          
  status TEXT NOT NULL DEFAULT 'active', 
  superseded_by TEXT,
  valid_until INTEGER,
  salience REAL NOT NULL DEFAULT 0.5,
  is_manual INTEGER NOT NULL DEFAULT 0, 
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_active ON memories(status, kind, subject_member_id)`,
  `CREATE INDEX IF NOT EXISTS idx_memories_source ON memories(source_entity_id, source_rev)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED,
  predicate_tok,
  terms_tok,
  content_tok,
  tokenize = 'unicode61 remove_diacritics 2'
)`,
  `CREATE TABLE IF NOT EXISTS profile_cards (
  scope_key TEXT PRIMARY KEY,          
  content_md TEXT NOT NULL,
  source_watermark INTEGER NOT NULL DEFAULT 0,
  dirty INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS soul_state (
  key TEXT PRIMARY KEY,                
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                  
  creator_member_id TEXT NOT NULL,
  target_conversation_id TEXT NOT NULL,
  status TEXT NOT NULL,                
  due_at INTEGER,
  spec_json TEXT NOT NULL,
  result_json TEXT,
  budget_json TEXT NOT NULL,
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS ticket_runs (
  run_id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id),
  workflow_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,                
  report_json TEXT,
  published_message_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS ticket_rounds(run_id TEXT NOT NULL, round INTEGER NOT NULL, outcome_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(run_id,round))`,
  `CREATE TABLE IF NOT EXISTS ticket_steps(run_id TEXT NOT NULL, seq INTEGER NOT NULL, round INTEGER NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, tool_calls_json TEXT, tool_call_id TEXT, reasoning_content TEXT, created_at INTEGER NOT NULL, PRIMARY KEY(run_id,seq))`,
  `CREATE TABLE IF NOT EXISTS ticket_run_starts(run_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ticket_tool_results(run_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, output_json TEXT NOT NULL, PRIMARY KEY(run_id,tool_call_id))`,
  `CREATE TABLE IF NOT EXISTS scheduled_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                  
  run_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', 
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_scheduled_pending ON scheduled_jobs(status, run_at)`,
  `CREATE TABLE IF NOT EXISTS cat_diaries (
  id TEXT PRIMARY KEY,
  date_key TEXT NOT NULL UNIQUE,
  summary TEXT NOT NULL,
  feelings_json TEXT NOT NULL,
  facts_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS byok_configs (
  id TEXT PRIMARY KEY DEFAULT 'default',
  provider TEXT NOT NULL,              
  base_url TEXT NOT NULL,
  smart_model TEXT NOT NULL,
  fast_model TEXT NOT NULL,
  kek_version INTEGER NOT NULL DEFAULT 1,
  encrypted_dek TEXT NOT NULL,         
  encrypted_api_key TEXT NOT NULL,     
  key_mask TEXT NOT NULL,              
  owner_member_id TEXT NOT NULL,
  daily_bg_token_limit INTEGER NOT NULL DEFAULT 200000,
  verified_at INTEGER,
  updated_at INTEGER NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS usage_ledger (
  id TEXT PRIMARY KEY,
  date_key TEXT NOT NULL,              
  category TEXT NOT NULL,              
  model TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL,
  completion_tokens INTEGER NOT NULL,
  created_at INTEGER NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_date_cat ON usage_ledger(date_key, category)`,
  `CREATE TABLE IF NOT EXISTS web_requests (
    id TEXT PRIMARY KEY, member_id TEXT NOT NULL, ticket_id TEXT,
    kind TEXT NOT NULL, query_or_url TEXT NOT NULL, result_hash TEXT NOT NULL,
    cache_id TEXT, created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_web_member_created ON web_requests(member_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_web_ticket ON web_requests(ticket_id)`,
  `CREATE TABLE IF NOT EXISTS web_results (
    ref TEXT PRIMARY KEY, request_id TEXT NOT NULL, url TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_web_results_request ON web_results(request_id)`,
  `CREATE TABLE IF NOT EXISTS web_cache (
    id TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT NOT NULL, markdown TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS agent_events(
    id TEXT PRIMARY KEY, source TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE, member_id TEXT NOT NULL,
    payload_json TEXT NOT NULL, status TEXT NOT NULL, batch_id TEXT, decision_json TEXT,
    created_at INTEGER NOT NULL, processed_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_batch ON agent_events(status,batch_id)`,
  `CREATE TABLE IF NOT EXISTS member_settings(member_id TEXT PRIMARY KEY, tz TEXT,
    allow_proactive INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS attention_daily(member_id TEXT, day TEXT, speaks INTEGER NOT NULL DEFAULT 0,
    pushes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(member_id,day))`,
  `CREATE TABLE IF NOT EXISTS yard_action_ops(member_id TEXT NOT NULL, op_key TEXT NOT NULL, request_json TEXT NOT NULL, response_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(member_id,op_key))`,
];
export function applyHouseholdMigrations(db: SqlDriver) {
  db.transaction(() => {
    for (const sql of statements) db.exec(sql);
  });
}
