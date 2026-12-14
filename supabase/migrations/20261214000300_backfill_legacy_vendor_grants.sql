-- Older admin grants already recorded days_granted in the audit log, but predated grant_id.
-- Assign stable IDs so the current admin grant list and removal action include those historical grants.
update public.admin_audit_log
   set details = details || jsonb_build_object(
     'grant_id', gen_random_uuid(),
     'legacy_grant', true
   )
 where action = 'vendor_access_granted'
   and target_type = 'vendor'
   and coalesce(details ->> 'days_granted', '') ~ '^[0-9]+$'
   and coalesce(details ->> 'grant_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
