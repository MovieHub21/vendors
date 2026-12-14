-- Give storefront visitors a temporary-unavailability page when a known store is offline.
-- The RPC exposes only a boolean for the requested slug; private store/account data stays hidden.
create or replace function public.store_link_temporarily_unavailable(p_slug text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.stores s
     where s.slug = p_slug
       and (
         s.is_published is not true
         or s.status <> 'active'
         or exists (
           select 1
             from public.subscriptions sub
            where sub.owner_id = s.owner_id
              and (sub.status not in ('active', 'trialing') or sub.current_period_end <= now())
         )
       )
  );
$$;

revoke all on function public.store_link_temporarily_unavailable(text) from public;
grant execute on function public.store_link_temporarily_unavailable(text) to anon, authenticated, service_role;
