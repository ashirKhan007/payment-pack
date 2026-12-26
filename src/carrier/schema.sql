CREATE TABLE IF NOT EXISTS subscriber (
  supi   text PRIMARY KEY,
  msisdn text NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS pack (
  id         uuid PRIMARY KEY,
  supi       text NOT NULL REFERENCES subscriber,
  status     text NOT NULL CHECK (status IN ('ACTIVATING', 'ACTIVE', 'CANCELLED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- One live pack per subscriber, even when two orders arrive together.
CREATE UNIQUE INDEX IF NOT EXISTS pack_one_live ON pack (supi) WHERE status <> 'CANCELLED';
CREATE TABLE IF NOT EXISTS allowance (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  supi         text NOT NULL REFERENCES subscriber,
  rating_group int NOT NULL,
  pack_id      uuid UNIQUE REFERENCES pack,
  total_bytes  bigint NOT NULL CHECK (total_bytes >= 0),
  used_bytes   bigint NOT NULL DEFAULT 0,
  expires_at   timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS allowance_lookup ON allowance (supi, rating_group);
CREATE TABLE IF NOT EXISTS charging_session (
  ref           uuid PRIMARY KEY,
  supi          text NOT NULL REFERENCES subscriber,
  pdu_session   int NOT NULL,
  ue_ip         text,
  notify_uri    text,
  last_sequence bigint NOT NULL,
  last_response json  NOT NULL,
  opened_at     timestamptz NOT NULL DEFAULT now(),
  closed_at     timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS session_one_open ON charging_session (supi, pdu_session) WHERE closed_at IS NULL;
-- Bytes promised to a session but not yet reported as used.
CREATE TABLE IF NOT EXISTS reservation (
  session_ref  uuid NOT NULL REFERENCES charging_session,
  rating_group int NOT NULL,
  allowance_id bigint NOT NULL REFERENCES allowance,
  bytes        bigint NOT NULL,
  PRIMARY KEY (session_ref, rating_group)
);
CREATE TABLE IF NOT EXISTS event (
  id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at   timestamptz NOT NULL DEFAULT now(),
  supi text NOT NULL,
  text text NOT NULL
);
