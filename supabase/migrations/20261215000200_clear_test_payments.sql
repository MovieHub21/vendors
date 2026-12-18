-- One-time reset of test subscription payment history before launch.
-- Keeps all active vendor stores, subscriptions, orders, and customers intact.

begin;

delete from public.payments;
delete from public.webhook_events;

commit;
