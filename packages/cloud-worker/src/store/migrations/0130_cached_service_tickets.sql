CREATE TABLE cached_service_tickets (
  hold_key text PRIMARY KEY REFERENCES holds (key),
  organization_id text NOT NULL REFERENCES organizations (id),
  user_id text NOT NULL,
  service text NOT NULL CHECK (service IN ('chat', 'stt', 'tts')),
  quote_limit bigint NOT NULL CHECK (quote_limit >= 0),
  expires_at bigint NOT NULL,
  request_fingerprint text,
  receipt text,
  review_after bigint NOT NULL DEFAULT 0,
  cache_pruned_at bigint,
  reconciled_at bigint
);
CREATE INDEX cached_service_tickets_due ON cached_service_tickets (review_after, expires_at, hold_key)
  WHERE cache_pruned_at IS NULL;
CREATE INDEX cached_service_tickets_pool ON cached_service_tickets (organization_id, user_id, service, expires_at)
  WHERE reconciled_at IS NULL;

CREATE TABLE cached_admission_cutover (
  singleton boolean PRIMARY KEY CHECK (singleton),
  epoch text NOT NULL,
  sealed boolean NOT NULL DEFAULT false
);

CREATE FUNCTION protect_cached_service_holds() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.service IN ('inference', 'speech')
     AND current_setting('eliza.issuing_cached_ticket', true) IS DISTINCT FROM 'yes'
     AND EXISTS (SELECT 1 FROM cached_admission_cutover WHERE singleton AND sealed)
  THEN
    RAISE EXCEPTION 'cached service admission owns new inference and speech holds';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER protect_cached_service_holds BEFORE INSERT ON holds
FOR EACH ROW EXECUTE FUNCTION protect_cached_service_holds();
