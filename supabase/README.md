# SellSharp backend (Supabase)

**Database** = SQL files you paste into the Supabase SQL Editor. **API** = Edge Functions. The browser only _reads_ its own rows (protected by Row Level Security); every write goes through an edge function.

```
supabase/
  setup.sql              ← ALL migrations in one file (paste this into the SQL Editor)
  migrations/            ← the same SQL, one file per topic (edit these, then run `npm run db:bundle`)
  functions/             ← Edge Functions (Deno/TypeScript)
  config.toml            ← function settings (the webhook skips JWT; it uses Paystack's signature)
  tests/                 ← run the SQL on a real Postgres engine + unit-test the function logic
```

## 1. Create the database (5 minutes)

1. Supabase dashboard → **SQL Editor → New query**.
2. Paste the whole of **`supabase/setup.sql`** and click **Run**. It is safe to run again.
3. Check **Table Editor**: you should see `profiles`, `stores`, `subscription_plans`, `subscriptions`, `payments`, `webhook_events`, `reserved_slugs`, `products`, `product_images`, `customers`, `orders`, `order_items`, `order_payments`, `receipts`, and `business_expenses`.

(Prefer the CLI? `supabase link --project-ref <ref>` then `supabase db push` applies `migrations/` instead.)

Before launch: **Database → Extensions → enable `pg_cron`**, then schedule `public.expire_lapsed_subscriptions()` daily (the commented `cron.schedule(...)` line at the bottom of `migrations/…0400_billing.sql` is an example). It takes stores offline when a trial or subscription ends. API writes are also blocked as soon as the end time passes.

## 2. Configure Auth

Dashboard → **Authentication**:

- **URL Configuration → Site URL**: your site, e.g. `https://sellsharp.ng` (use `http://localhost:5173` while developing).
- **Redirect URLs**: add `https://sellsharp.ng/**` and `http://localhost:5173/**`.
- **Providers → Email**: keep _Confirm email_ **on** (recommended). The app handles both settings.
- **SMTP**: Supabase's built-in email sender is heavily rate-limited. Add your own SMTP provider before launch or vendors won't receive confirmation/reset emails reliably.

## 3. Deploy the edge functions

Install the [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started), then from the project root:

```bash
supabase login
supabase link --project-ref YOUR-PROJECT-REF
cp supabase/functions/.env.example supabase/functions/.env      # fill in PAYSTACK_SECRET_KEY and SITE_URL
supabase secrets set --env-file supabase/functions/.env
supabase functions deploy me check-slug create-store update-store-seo subscription-initialize subscription-verify paystack-webhook admin-console place-order record-sale update-order-status record-payment order-receipt order-invoice save-document-template save-payment-details dashboard-summary save-product product-action update-order-item-prices expenses profit-loss
```

`SUPABASE_URL` and the Supabase keys are injected automatically. Never put the secret key in the website's `.env`.

## 4. Paystack

1. In Paystack's test mode, set the **Test Webhook URL** to `https://janiopabgzhielzjloem.supabase.co/functions/v1/paystack-webhook`.
2. Set `PAYSTACK_SECRET_KEY` to the test API secret (`sk_test_…`) for Paystack API calls. Set `PAYSTACK_WEBHOOK_SECRET` to the test-mode webhook signing secret (`whsec_…`) from **Developers → API configuration → Webhook signing secret**.
3. Paystack's current `Paystack-Signature` header is verified against the raw request body and timestamp using `PAYSTACK_WEBHOOK_SECRET`. The older `x-paystack-signature` header is accepted only when the current header is absent, to allow migration. Keep the API secret configured for transaction verification and as the fallback until Paystack sends the current header.
4. The checkout return/callback URL is `https://sellsharp.ng/onboarding/payment` (derived from `SITE_URL`). Try a payment with Paystack's [test cards](https://paystack.com/docs/payments/test-payments/).
5. To go live, switch Paystack to Live mode and set the **Live Webhook URL** to `https://janiopabgzhielzjloem.supabase.co/functions/v1/paystack-webhook`, then configure `PAYSTACK_SECRET_KEY` with the live API secret (`sk_live_…`) and `PAYSTACK_WEBHOOK_SECRET` with the live-mode webhook signing secret. The test and live secrets are distinct. Deploy the updated secrets with `supabase secrets set --env-file supabase/functions/.env` and keep `PAYSTACK_SECRET_KEY` until you have confirmed that live webhook deliveries include `Paystack-Signature`.

_Automatic monthly renewal (optional):_ create a Plan in Paystack for ₦3,000/month, then `supabase secrets set PAYSTACK_PLAN_CODE=PLN_xxx`. Without it, vendors pay each month and the period is extended by 30 days.

New vendors receive a 7-day trial after completing store setup. When the trial migration is first applied, existing stores with no successful payment also receive a fresh 7-day trial. No card is collected and no payment is taken during the trial. The dashboard shows the remaining time and asks the vendor to subscribe when ready; after expiry, business changes are locked and the storefront is taken offline by the daily scheduled job. A successful payment starts the paid month at the payment confirmation time.

## 5. Connect the website

Copy `.env.example` to `.env` and fill in `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` (Project Settings → API). Run `npm run dev`.

## The API

All functions need `Authorization: Bearer <user session token>` (the website adds it) except the webhook.

| Function                  | Does                                                                                              |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| `me`                      | Profile, store, subscription and the vendor's `next_step` (`create_store` → `subscribe` → `done`) |
| `check-slug`              | `{slug}` → is this store username free? Format, reserved words and uniqueness                     |
| `create-store`            | `{name, slug, category, state?, city?}` → creates the vendor's store (one per vendor)             |
| `subscription-initialize` | Starts a Paystack checkout for the plan; the price comes from the database                        |
| `subscription-verify`     | `{reference}` → confirms the payment with Paystack (used on the return page)                      |
| `paystack-webhook`        | Paystack → us. Signature-checked, re-verified, idempotent                                         |
| `admin-console`           | Admin operations, including audited vendor access grants and revocations that do not alter payment records |

## Security model

- **Row Level Security** on every table. Browsers can `select` their own rows only; there are no insert/update/delete policies, and those privileges are also revoked. The public sees only `public_stores` (published, active stores; never the owner id).
- **The service/secret key lives only in edge-function secrets.** The website uses the publishable key.
- **Payments are never trusted from the browser or the webhook body.** Every confirmation is re-checked with Paystack's API, then Postgres compares the amount and currency to the stored payment _and_ the plan price (`apply_successful_payment`). Applying the same reference twice changes nothing.
- **Admin access grants are separate from payments.** An admin with Vendors permission can grant a vendor a reasoned access period; the grant is recorded in `admin_audit_log` and does not create a payment row.
- **Access grant revocations are audited separately.** Removing a grant removes only its granted days from the subscription end date; Paystack payment rows remain unchanged.
- **Webhook signature** (`Paystack-Signature`, timestamped HMAC-SHA512 with the mode-specific webhook signing secret, constant-time) is required; legacy `x-paystack-signature` is supported during migration. Every delivery is logged once in `webhook_events`.
- **Store usernames** are enforced in the database (format, reserved words, unique, frozen after creation), so no client or function bug can create a bad one.
- **CORS** only allows `SITE_URL`, localhost and `ALLOWED_ORIGINS`.
- **Not built yet** (add before heavy traffic): per-user rate limits on the functions, and a support flow for refunds.

## Public data and the website's server renderer

Public pages read the **public views** (`public_stores`, `public_products`, `public_product_redirects`, `sitemap_stores`, `sitemap_products`, `public_directory_*`) through Supabase's REST API with the **publishable** key. These views are the only public surface; the tables themselves stay private. The eligibility rules (which stores/products may be indexed) live in `migrations/…0500_seo.sql`, in the `private` schema, so the Data API cannot call them. Re-running a migration is safe.

## Tests

`npm test` runs the migrations on PGlite (a real Postgres engine) to prove the constraints, Row Level Security, privileges and the payment function, and unit-tests the function logic (validation, webhook signature, payment confirmation). The function files themselves are type-checked with Deno (`deno check supabase/functions/*/index.ts`).

## Sales functions (added with migration 0600)

Deploy with `supabase functions deploy <name>`. All need a login except `place-order` (guest checkout, `verify_jwt = false` in `config.toml`; it accepts no prices or payment status).

| Function | Purpose |
| --- | --- |
| `place-order` | Public checkout: creates a **pending** order priced from the database |
| `record-sale` | Vendor: sale from WhatsApp / walk-in / etc., with payment and stock |
| `update-order-status` | Vendor: move an order along; stock follows the status |
| `record-payment` | Vendor: manual payment against an order (cannot exceed the balance) |
| `order-receipt` | Vendor: create or re-issue a receipt |
| `order-invoice` | Vendor: live invoice for an unpaid or part-paid order (migration 0700) |
| `save-document-template` | Vendor: save or reset a receipt / invoice design. The CSS is generated server-side from the validated blocks (migration 0700) |
| `save-payment-details` | Vendor: bank / account details printed on invoices (migration 0700) |
| `dashboard-summary` | Vendor: dashboard figures, computed in Postgres |
| `save-product`, `product-action` | Vendor: add/edit products; duplicate, hide/show, delete |
| `update-order-item-prices` | Vendor: correct agreed prices and historical unit costs on an order |
| `expenses` | Vendor: list, add, edit and remove operating expenses |
| `profit-loss` | Vendor: calculate period revenue, item costs, expenses and estimated profit |

The Profit & loss page is available from the vendor dashboard. Set a product's unit cost so new orders save a private cost snapshot; custom sale lines can include their cost too. Older orders have unknown costs until the vendor fills them in under Orders. Unknown costs keep gross and net profit marked incomplete instead of treating them as zero. Add rent, packaging, delivery and other operating expenses on the Profit & loss page. Stock purchases are not operating expenses in this report because the cost of goods is counted when the items sell.
