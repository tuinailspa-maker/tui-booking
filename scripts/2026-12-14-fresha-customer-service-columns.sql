-- Additive, nullable columns so the Fresha email webhook can record customer and service details for /admin.
ALTER TABLE fresha_email_webhook_events
  ADD COLUMN IF NOT EXISTS customer_name text,
  ADD COLUMN IF NOT EXISTS customer_phone text,
  ADD COLUMN IF NOT EXISTS customer_email text,
  ADD COLUMN IF NOT EXISTS services jsonb,
  ADD COLUMN IF NOT EXISTS square_customer_id text,
  ADD COLUMN IF NOT EXISTS square_customer_source text,
  ADD COLUMN IF NOT EXISTS seller_note text;

CREATE INDEX IF NOT EXISTS fresha_email_webhook_events_start_at_idx ON fresha_email_webhook_events (start_at);
