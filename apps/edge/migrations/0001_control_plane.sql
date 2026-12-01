CREATE TABLE users (
  id TEXT PRIMARY KEY,
  apple_sub TEXT UNIQUE,
  email TEXT UNIQUE,
  display_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE households (
  id TEXT PRIMARY KEY,
  do_name TEXT NOT NULL UNIQUE,
  max_members INTEGER NOT NULL DEFAULT 2,
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'archived'
  created_at INTEGER NOT NULL
);

CREATE TABLE household_members (
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member', -- 'creator' | 'member'
  nickname TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (household_id, user_id)
);

CREATE TABLE invites (
  code TEXT PRIMARY KEY,               -- 6位大写无歧义短码
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL,
  used_by TEXT,
  used_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE device_push_tokens (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL,              -- 'ios' | 'macos'
  apns_token TEXT NOT NULL,
  environment TEXT NOT NULL,           -- 'production' | 'sandbox'
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id)
);
CREATE UNIQUE INDEX one_household_per_user ON household_members(user_id);

-- used_by reserves the invitation during DO admission. used_at records consumption.
CREATE UNIQUE INDEX one_pending_admission ON invites(used_by)
WHERE used_by IS NOT NULL AND used_at IS NULL AND revoked_at IS NULL;

CREATE TRIGGER prevent_create_during_admission BEFORE INSERT ON household_members
WHEN NEW.role = 'creating' AND EXISTS (
  SELECT 1 FROM invites WHERE used_by=NEW.user_id AND used_at IS NULL AND revoked_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT,'admission_pending');
END;
