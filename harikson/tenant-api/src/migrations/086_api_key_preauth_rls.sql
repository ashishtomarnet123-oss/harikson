-- Migration 086: Allow pre-auth API key lookup on tenant_api_keys when app.current_tenant is NULL
-- Keeps INSERT/UPDATE/DELETE strictly scoped to the active tenant context.

BEGIN;

DROP POLICY IF EXISTS tenant_isolation_tenant_app ON public.tenant_api_keys;

CREATE POLICY tenant_isolation_tenant_app_select ON public.tenant_api_keys
  FOR SELECT TO xarwiz_tenant_app
  USING (
    NULLIF(current_setting('app.current_tenant', true), '') IS NULL
    OR tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid
  );

CREATE POLICY tenant_isolation_tenant_app_write ON public.tenant_api_keys
  FOR ALL TO xarwiz_tenant_app
  USING (
    tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid
  )
  WITH CHECK (
    tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid
  );

COMMIT;
