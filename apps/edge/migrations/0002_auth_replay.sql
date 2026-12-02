CREATE TABLE auth_nonces (
  nonce_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX auth_nonces_expires_idx ON auth_nonces(expires_at);
