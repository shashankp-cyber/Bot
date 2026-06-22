-- ============================================
-- Migration 0019: Saathi (WhatsApp Bot) — Driver Brain
-- ============================================
-- Adds 4 new tables (driver_memory, driver_pending_actions, driver_daily_state,
-- driver_shift_pattern) and Saathi origin-tracking columns on existing
-- driver-facing tables.
--
-- Idempotent: safe to re-run.
-- ============================================

BEGIN;

-- ---------- Column additions on existing tables ----------

ALTER TABLE drivers
  ADD COLUMN IF NOT EXISTS whatsapp_only boolean DEFAULT false;

ALTER TABLE coach_messages
  ADD COLUMN IF NOT EXISTS source text DEFAULT 'app',           -- 'app' | 'whatsapp'
  ADD COLUMN IF NOT EXISTS whatsapp_message_id varchar;

ALTER TABLE driver_personal_trips
  ADD COLUMN IF NOT EXISTS source_message_id varchar;
-- existing `source` text column already accepts new value 'whatsapp_saathi'

ALTER TABLE driver_expenses
  ADD COLUMN IF NOT EXISTS source_channel text DEFAULT 'app',   -- 'app' | 'whatsapp_saathi' | 'manual' | 'fleet_sync'
  ADD COLUMN IF NOT EXISTS source_message_id varchar;

ALTER TABLE driver_documents
  ADD COLUMN IF NOT EXISTS source_channel text DEFAULT 'app',
  ADD COLUMN IF NOT EXISTS source_message_id varchar;

-- ---------- driver_memory ----------
CREATE TABLE IF NOT EXISTS driver_memory (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id varchar NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  category text NOT NULL,
  content text NOT NULL,
  source_message_ids jsonb,
  confidence numeric(3,2) DEFAULT 0.50,
  last_reinforced_at timestamp DEFAULT now(),
  created_at timestamp DEFAULT now()
);
CREATE INDEX IF NOT EXISTS driver_memory_driver_category_idx
  ON driver_memory (driver_id, category);

-- ---------- driver_pending_actions ----------
CREATE TABLE IF NOT EXISTS driver_pending_actions (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id varchar NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  action_type text NOT NULL,
  payload jsonb,
  status text DEFAULT 'pending',
  scheduled_for timestamp,
  completed_at timestamp,
  created_at timestamp DEFAULT now()
);
CREATE INDEX IF NOT EXISTS driver_pending_actions_driver_status_idx
  ON driver_pending_actions (driver_id, status);
CREATE INDEX IF NOT EXISTS driver_pending_actions_scheduled_idx
  ON driver_pending_actions (scheduled_for);

-- ---------- driver_daily_state ----------
CREATE TABLE IF NOT EXISTS driver_daily_state (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id varchar NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  date date NOT NULL,
  state text DEFAULT 'idle',
  shift_start_at timestamp,
  shift_end_at timestamp,
  checkin_sent_at timestamp,
  summary_sent_at timestamp,
  total_earnings numeric(10,2),
  total_expenses numeric(10,2),
  created_at timestamp DEFAULT now(),
  updated_at timestamp DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS driver_daily_state_driver_date_uniq
  ON driver_daily_state (driver_id, date);

-- ---------- driver_shift_pattern ----------
CREATE TABLE IF NOT EXISTS driver_shift_pattern (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id varchar NOT NULL UNIQUE REFERENCES drivers(id) ON DELETE CASCADE,
  typical_start_hour_local integer,
  typical_end_hour_local integer,
  active_days_of_week jsonb,
  sample_count integer DEFAULT 0,
  last_updated_at timestamp DEFAULT now(),
  created_at timestamp DEFAULT now()
);

COMMIT;
