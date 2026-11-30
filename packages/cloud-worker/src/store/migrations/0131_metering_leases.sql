CREATE TABLE metering_leases (
  id text PRIMARY KEY,
  organization_id text NOT NULL REFERENCES organizations (id),
  cache_scope text NOT NULL CHECK (cache_scope <> ''),
  allowance_period text REFERENCES allowance_periods (key),
  issued_at bigint NOT NULL,
  expires_at bigint NOT NULL CHECK (expires_at > issued_at),
  allowance_micros bigint NOT NULL CHECK (allowance_micros >= 0),
  credit_micros bigint NOT NULL CHECK (credit_micros >= 0),
  remaining_allowance_micros bigint NOT NULL CHECK (remaining_allowance_micros BETWEEN 0 AND allowance_micros),
  remaining_credit_micros bigint NOT NULL CHECK (remaining_credit_micros BETWEEN 0 AND credit_micros),
  applied_through bigint NOT NULL DEFAULT 0 CHECK (applied_through >= 0),
  phase text NOT NULL CHECK (phase IN ('prepared', 'open', 'fenced', 'released')),
  activation_nonce text CHECK (activation_nonce <> ''),
  fence_through bigint CHECK (fence_through >= applied_through),
  CHECK (allowance_micros = 0 OR allowance_period IS NOT NULL),
  CHECK (phase <> 'prepared' OR activation_nonce IS NULL),
  CHECK (phase <> 'open' OR activation_nonce IS NOT NULL),
  CHECK ((phase IN ('fenced', 'released')) = (fence_through IS NOT NULL)),
  CHECK (phase <> 'released' OR applied_through = fence_through)
);

CREATE UNIQUE INDEX metering_leases_active ON metering_leases (organization_id) WHERE phase <> 'released';

CREATE TABLE metering_lease_receipts (
  lease_id text NOT NULL REFERENCES metering_leases (id),
  sequence bigint NOT NULL CHECK (sequence > 0),
  hold_key text UNIQUE REFERENCES holds (key),
  return_id text UNIQUE,
  digest text NOT NULL,
  CHECK ((hold_key IS NULL) <> (return_id IS NULL)),
  PRIMARY KEY (lease_id, sequence)
);

CREATE TABLE metering_speech_days (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  usage_day bigint NOT NULL,
  cache_scope text NOT NULL CHECK (cache_scope <> ''),
  seed_ms bigint NOT NULL CHECK (seed_ms >= 0),
  used_ms bigint NOT NULL CHECK (used_ms >= seed_ms),
  applied_through bigint NOT NULL DEFAULT 0 CHECK (applied_through >= 0),
  phase text NOT NULL CHECK (phase IN ('prepared', 'open', 'released')),
  activation_nonce text CHECK (activation_nonce <> ''),
  CHECK (phase <> 'prepared' OR (activation_nonce IS NULL AND applied_through = 0 AND used_ms = seed_ms)),
  CHECK (phase <> 'open' OR activation_nonce IS NOT NULL),
  FOREIGN KEY (user_id, usage_day) REFERENCES speech_usage_days (user_id, usage_day)
);

CREATE UNIQUE INDEX metering_speech_days_active ON metering_speech_days (user_id, usage_day) WHERE phase <> 'released';

CREATE TABLE metering_speech_day_receipts (
  day_id text NOT NULL REFERENCES metering_speech_days (id),
  sequence bigint NOT NULL CHECK (sequence > 0),
  session_id text NOT NULL,
  window_number integer NOT NULL CHECK (window_number > 0),
  admitted_at bigint NOT NULL CHECK (admitted_at >= 0),
  used_ms bigint NOT NULL CHECK (used_ms >= 0),
  PRIMARY KEY (day_id, sequence),
  UNIQUE (session_id, window_number)
);
