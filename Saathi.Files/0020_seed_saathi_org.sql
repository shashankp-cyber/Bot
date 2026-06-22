-- ============================================================
-- Saathi (Chalak-sathi) seed — single pseudo-org owning the WA config
-- ============================================================
-- Idempotent. Re-run-safe. Creates:
--   1. organizations row slug='saathi'
--   2. whatsapp_org_configs row provider='meta_cloud' linked to that org
--
-- Prerequisites:
--   - migrations/0019_add_saathi_tables.sql already applied
--   - .env contains META_WHATSAPP_* values (passed via psql -v variables)
--
-- Usage (real values from .env, never commit):
--   psql "$DATABASE_URL" \
--     -v meta_phone_id="'1049854721552365'" \
--     -v meta_waba_id="'1876466269728598'" \
--     -v meta_token="'<system-user-token>'" \
--     -v meta_app_secret="'<app-secret>'" \
--     -v meta_verify_token="'<verify-token>'" \
--     -f migrations/0020_seed_saathi_org.sql
--
-- The companion script scripts/seed-saathi.sh wraps this so you don't have to
-- type the variables by hand.
-- ============================================================

BEGIN;

-- 1. Saathi pseudo-organization. type=fleet_operator is fine; it's a placeholder
-- so the FK on whatsapp_org_configs.organization_id holds. WA-only drivers do
-- NOT belong to this org (no driver_organizations rows).
INSERT INTO organizations (
  name, slug, type, plan, max_vehicles, max_drivers,
  owner_name, owner_email,
  is_active, is_trial, onboarding_completed
) VALUES (
  'Saathi', 'saathi', 'fleet_operator', 'enterprise', 0, 1000000,
  'Saathi Ops', 'saathi@chalak.app',
  true, false, true
)
ON CONFLICT (slug) DO NOTHING;

-- 2. WhatsApp config for the Saathi org. Provider 'meta_cloud' is recognised
-- by server/services/whatsappService.ts (Wk 0 work).
-- Field mapping (re-uses existing columns to avoid a schema migration):
--   api_endpoint        = Graph version (used by metaGraphBase to build URL)
--   api_key             = System User token (Bearer auth)
--   phone_number_id     = Meta phone-number-id
--   business_account_id = WABA id
--   webhook_secret      = Meta App Secret (for X-Hub-Signature-256 verification)
--   app_name            = Verify token (echoed back in GET /webhooks/meta handshake)
--                          (no spare column on the table; reusing app_name)
INSERT INTO whatsapp_org_configs (
  organization_id, provider, api_endpoint, api_key,
  app_name, phone_number_id, business_account_id, webhook_secret,
  is_active, connection_status
)
SELECT
  o.id, 'meta_cloud', 'v21.0', :meta_token,
  :meta_verify_token, :meta_phone_id, :meta_waba_id, :meta_app_secret,
  true, 'active'
FROM organizations o
WHERE o.slug = 'saathi'
  AND NOT EXISTS (
    SELECT 1 FROM whatsapp_org_configs c
    WHERE c.organization_id = o.id AND c.provider = 'meta_cloud'
  );

-- Verify
SELECT o.id AS org_id, o.slug, c.provider, c.phone_number_id, c.business_account_id,
       c.is_active, c.connection_status
FROM organizations o
LEFT JOIN whatsapp_org_configs c ON c.organization_id = o.id
WHERE o.slug = 'saathi';

COMMIT;
