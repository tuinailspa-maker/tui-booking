ALTER TABLE service_revenue_reports
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'direct';

ALTER TABLE service_revenue_reports
  DROP CONSTRAINT IF EXISTS service_revenue_reports_source_check;

ALTER TABLE service_revenue_reports
  ADD CONSTRAINT service_revenue_reports_source_check CHECK (source IN ('fresha', 'direct'));
