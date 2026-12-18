-- =============================================================================
-- Migration: Security Hardening
--   1. Fix storage.objects RLS on 'product-images' so authenticated users can
--      only UPDATE or DELETE images they own (prevents cross-vendor tampering).
--   2. Add distributed rate-limiting table & RPC for Supabase Edge Functions
--      (protects public & authenticated endpoints from DDoS, spam & enumeration).
-- =============================================================================

-- ── 1. Storage RLS: Scope UPDATE / DELETE to object owner ─────────────────────
drop policy if exists "Authenticated users can upload product images" on storage.objects;
create policy "Authenticated users can upload product images"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'product-images'
    and (owner is null or owner = (select auth.uid()))
  );

drop policy if exists "Authenticated users can update product images" on storage.objects;
create policy "Authenticated users can update product images"
  on storage.objects for update
  to authenticated
  using (bucket_id = 'product-images' and owner = (select auth.uid()))
  with check (bucket_id = 'product-images' and owner = (select auth.uid()));

drop policy if exists "Authenticated users can delete product images" on storage.objects;
create policy "Authenticated users can delete product images"
  on storage.objects for delete
  to authenticated
  using (bucket_id = 'product-images' and owner = (select auth.uid()));

-- ── 2. Distributed Edge Function Rate Limiter ─────────────────────────────────
create schema if not exists private;

create table if not exists private.rate_limits (
  key          text primary key,
  count        integer not null default 1,
  window_start timestamptz not null default now()
);

create index if not exists rate_limits_window_idx on private.rate_limits (window_start);

revoke all on table private.rate_limits from public, anon, authenticated;
grant select, insert, update, delete on table private.rate_limits to service_role;

-- Atomically increments a sliding/fixed window counter and returns whether
-- the request is allowed plus remaining quota and retry-after seconds.
create or replace function public.check_rate_limit(
  p_key text,
  p_max integer,
  p_window_seconds integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := now();
  v_window interval := make_interval(secs => greatest(1, coalesce(p_window_seconds, 60)));
  v_max integer := greatest(1, coalesce(p_max, 10));
  v_count integer;
  v_start timestamptz;
  v_retry integer;
begin
  if p_key is null or char_length(btrim(p_key)) = 0 or char_length(p_key) > 200 then
    raise exception 'invalid_rate_limit_key' using errcode = '22023';
  end if;

  -- Opportunistically prune stale entries (older than 24h) ~1% of calls to keep table tiny.
  if random() < 0.01 then
    delete from private.rate_limits where window_start < v_now - interval '24 hours';
  end if;

  insert into private.rate_limits as rl (key, count, window_start)
  values (p_key, 1, v_now)
  on conflict (key) do update
    set count = case
                  when rl.window_start + v_window <= v_now then 1
                  else rl.count + 1
                end,
        window_start = case
                         when rl.window_start + v_window <= v_now then v_now
                         else rl.window_start
                       end
  returning rl.count, rl.window_start into v_count, v_start;

  v_retry := greatest(1, ceil(extract(epoch from (v_start + v_window - v_now)))::integer);

  return jsonb_build_object(
    'allowed', v_count <= v_max,
    'count', v_count,
    'remaining', greatest(0, v_max - v_count),
    'retry_after', case when v_count <= v_max then 0 else v_retry end
  );
end;
$$;

revoke all on function public.check_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, integer, integer) to service_role;
