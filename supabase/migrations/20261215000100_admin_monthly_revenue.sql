-- Admin overview: monthly website revenue from successful subscription payments.

create or replace function public.admin_monthly_revenue(
  p_actor uuid,
  p_months integer default 12
)
returns table (
  month_key text,
  month_label text,
  revenue_kobo bigint,
  payment_count integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_months integer := greatest(1, least(coalesce(p_months, 12), 36));
  v_end_month timestamp := date_trunc('month', now() at time zone 'Africa/Lagos');
  v_start_month timestamp := v_end_month - make_interval(months => v_months - 1);
begin
  if not exists (select 1 from public.platform_admins a where a.user_id = p_actor) then
    raise exception 'admin_required' using errcode = '42501';
  end if;

  return query
    with months as (
      select gs::timestamp as m_start
        from generate_series(v_start_month, v_end_month, interval '1 month') as gs
    ),
    paid as (
      select date_trunc('month', coalesce(p.paid_at, p.created_at) at time zone 'Africa/Lagos') as m_start,
             sum(p.amount_kobo)::bigint as total_kobo,
             count(*)::integer as cnt
        from public.payments p
       where p.status = 'success'
       group by 1
    )
    select to_char(m.m_start, 'YYYY-MM') as month_key,
           to_char(m.m_start, 'FMMonth YYYY') as month_label,
           coalesce(paid.total_kobo, 0)::bigint as revenue_kobo,
           coalesce(paid.cnt, 0)::integer as payment_count
      from months m
      left join paid on paid.m_start = m.m_start
     order by m.m_start desc;
end;
$$;

revoke all on function public.admin_monthly_revenue(uuid, integer) from public, anon, authenticated;
grant execute on function public.admin_monthly_revenue(uuid, integer) to service_role;
