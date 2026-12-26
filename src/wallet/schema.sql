CREATE TABLE IF NOT EXISTS account (
  id      text PRIMARY KEY,
  name    text NOT NULL,
  kind    text NOT NULL CHECK (kind IN ('customer', 'shop', 'carrier', 'opening')),
  balance bigint NOT NULL DEFAULT 0,
  CHECK (kind = 'opening' OR balance >= 0)
);
CREATE TABLE IF NOT EXISTS login (
  msisdn       text PRIMARY KEY,
  account_id   text NOT NULL UNIQUE REFERENCES account,
  pin_hash     text NOT NULL,
  failures     int NOT NULL DEFAULT 0,
  locked_until timestamptz
);
CREATE TABLE IF NOT EXISTS session (
  token_hash bytea PRIMARY KEY,
  account_id text NOT NULL REFERENCES account,
  expires_at timestamptz NOT NULL
);
-- Double-entry ledger: money only moves between accounts, and rows are never changed.
CREATE TABLE IF NOT EXISTS transfer (
  id         uuid PRIMARY KEY,
  kind       text NOT NULL CHECK (kind IN ('opening', 'payment', 'pack', 'refund')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS entry (
  transfer_id uuid NOT NULL REFERENCES transfer,
  account_id  text NOT NULL REFERENCES account,
  amount      bigint NOT NULL CHECK (amount <> 0),
  PRIMARY KEY (transfer_id, account_id)
);
CREATE OR REPLACE FUNCTION entry_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT sum(amount) FROM entry WHERE transfer_id = NEW.transfer_id) <> 0 THEN
    RAISE EXCEPTION 'transfer % does not add up to zero', NEW.transfer_id;
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION entry_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'ledger entries cannot be changed'; END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'entry_balanced') THEN
    CREATE CONSTRAINT TRIGGER entry_balanced AFTER INSERT ON entry DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION entry_balanced();
    CREATE TRIGGER entry_frozen BEFORE UPDATE OR DELETE ON entry FOR EACH ROW EXECUTE FUNCTION entry_frozen();
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS bill (
  id          text PRIMARY KEY,
  shop_id     text NOT NULL REFERENCES account,
  amount      bigint NOT NULL CHECK (amount > 0),
  qr          text NOT NULL,
  expires_at  timestamptz NOT NULL,
  transfer_id uuid UNIQUE REFERENCES transfer,
  payer_id    text REFERENCES account,
  paid_at     timestamptz,
  cancelled_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (cancelled_at IS NULL OR paid_at IS NULL)
);
CREATE TABLE IF NOT EXISTS pack_order (
  id           uuid PRIMARY KEY,
  account_id   text NOT NULL REFERENCES account,
  msisdn       text NOT NULL,
  amount       bigint NOT NULL,
  status       text NOT NULL CHECK (status IN ('PAID', 'CANCELLING', 'ACTIVE', 'REFUNDED')),
  reason       text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  next_try_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS pack_order_one_running ON pack_order (account_id) WHERE status IN ('PAID', 'CANCELLING');
-- The answer to every request that moves money, so that a repeated request gets the same answer.
CREATE TABLE IF NOT EXISTS idempotency (
  account_id   text NOT NULL REFERENCES account,
  key          text NOT NULL,
  request_hash text NOT NULL,
  status       int,
  body         json,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, key)
);
