-- Let platform admins grant subscription access without recording a payment.
-- The access grant is audited separately from the Paystack payment ledger.
create or replace function public.admin_grant_vendor_access(
  p_actor uuid,
  p_owner_id uuid,
  p_days integer,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_store public.stores;
  sub public.subscriptions;
  has_subscription boolean;
  previous_status text;
  previous_period_end timestamptz;
  period_start timestamptz;
  period_end timestamptz;
begin
  if not exists (select 1 from public.platform_admins a where a.user_id = p_actor) then
    raise exception 'admin_required' using errcode = '42501';
  end if;
  if p_owner_id is null
     or p_days is null or p_days < 1 or p_days > 3650
     or char_length(btrim(coalesce(p_reason, ''))) < 5
     or char_length(coalesce(p_reason, '')) > 1000 then
    raise exception 'invalid_admin_action' using errcode = '22023';
  end if;

  select * into target_store
    from public.stores
   where owner_id = p_owner_id
   for update;
  if not found then raise exception 'vendor_not_found' using errcode = 'P0002'; end if;

  select * into sub from public.subscriptions where owner_id = p_owner_id for update;
  has_subscription := found;
  previous_status := case when has_subscription then sub.status else null end;
  previous_period_end := case when has_subscription then sub.current_period_end else null end;

  if has_subscription and sub.status <> 'trialing' and sub.current_period_end > now() then
    period_start := sub.current_period_start;
    period_end := sub.current_period_end + make_interval(days => p_days);
  else
    period_start := now();
    period_end := period_start + make_interval(days => p_days);
  end if;

  insert into public.subscriptions (
    owner_id, plan_code, status, current_period_start, current_period_end,
    trial_started_at, trial_ends_at
  ) values (
    p_owner_id, 'monthly', 'active', period_start, period_end, null, null
  )
  on conflict (owner_id) do update
    set plan_code = excluded.plan_code,
        status = 'active',
        current_period_start = excluded.current_period_start,
        current_period_end = excluded.current_period_end,
        trial_started_at = null,
        trial_ends_at = null,
        renewal_failed_at = null,
        renewal_failure_reason = null;

  update public.stores set is_published = true where owner_id = p_owner_id and status = 'active';

  insert into public.admin_audit_log(actor_id, action, target_type, target_id, reason, details)
  values (
    p_actor, 'vendor_access_granted', 'vendor', p_owner_id::text, btrim(p_reason),
    jsonb_build_object(
      'store_id', target_store.id,
      'store_name', target_store.name,
      'slug', target_store.slug,
      'days_granted', p_days,
      'previous_status', previous_status,
      'previous_period_end', previous_period_end,
      'current_period_start', period_start,
      'current_period_end', period_end,
      'payment_required', false
    )
  );

  return jsonb_build_object(
    'owner_id', p_owner_id,
    'status', 'active',
    'days_granted', p_days,
    'current_period_start', period_start,
    'current_period_end', period_end
  );
end;
$$;

revoke all on function public.admin_grant_vendor_access(uuid, uuid, integer, text) from public, anon, authenticated;
grant execute on function public.admin_grant_vendor_access(uuid, uuid, integer, text) to service_role;
