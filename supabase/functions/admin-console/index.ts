// Administrative reads and mutations. Admin access is checked against explicit platform_admins membership on every call.
// Self-contained for both Supabase Dashboard copy-paste and CLI deployment.
import { createClient, type SupabaseClient, type User } from "npm:@supabase/supabase-js@2";

class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message = code,
  ) {
    super(message);
  }
}

function corsHeaders(origin: string | null, allowed: string[]): Record<string, string> {
  const base: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    Vary: "Origin",
  };
  if (origin && allowed.includes(origin)) base["Access-Control-Allow-Origin"] = origin;
  return base;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

async function readJsonObject(req: Request, maxChars = 10_000): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (text.length > maxChars) throw new HttpError(413, "body_too_large");
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_json");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new HttpError(400, "invalid_json");
  return parsed as Record<string, unknown>;
}

const bearerToken = (req: Request): string | null => {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("Authorization") ?? "");
  return m ? m[1].trim() : null;
};

function env(name: string, fallback?: string): string {
  const v = Deno.env.get(name) ?? fallback;
  if (v === undefined || v === "") throw new HttpError(500, "server_misconfigured", `Missing secret ${name}`);
  return v;
}

function secretKey(): string {
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (keys) {
    try {
      const parsed = JSON.parse(keys) as Record<string, string>;
      if (parsed.default) return parsed.default;
    } catch {
      /* fall through */
    }
  }
  return env("SUPABASE_SERVICE_ROLE_KEY");
}

let admin: SupabaseClient | null = null;
function adminClient(): SupabaseClient {
  admin ??= createClient(env("SUPABASE_URL"), secretKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return admin;
}

async function requireUser(req: Request): Promise<User> {
  const token = bearerToken(req);
  if (!token) throw new HttpError(401, "unauthorized", "Sign in to continue");
  const { data, error } = await adminClient().auth.getUser(token);
  if (error || !data.user) throw new HttpError(401, "unauthorized", "Your session has expired. Please sign in again.");
  return data.user;
}

function allowedOrigins(): string[] {
  const site = Deno.env.get("SITE_URL");
  const extra = (Deno.env.get("ALLOWED_ORIGINS") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([site, "http://localhost:5173", "http://localhost:4173", ...extra].filter(Boolean) as string[])];
}

function route(methods: string[], fn: (req: Request) => Promise<Response | Record<string, unknown>>) {
  return async (req: Request): Promise<Response> => {
    const cors = corsHeaders(req.headers.get("Origin"), allowedOrigins());
    if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
    if (!methods.includes(req.method)) return json({ error: "method_not_allowed" }, 405, cors);
    try {
      const out = await fn(req);
      return out instanceof Response ? out : json(out, 200, cors);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status, cors);
      console.error("unhandled error", e);
      return json({ error: "internal_error", message: "Something went wrong. Please try again." }, 500, cors);
    }
  };
}

const DEFAULT_FROM_EMAIL = "SellSharp <sellsharp@evprofile.online>";
const getFromEmail = () => Deno.env.get("RESEND_FROM_EMAIL")?.trim() || DEFAULT_FROM_EMAIL;
const getSiteUrl = () => (Deno.env.get("SITE_URL")?.trim() || "https://sellsharp.ng").replace(/\/+$/, "");

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHref(raw: string | undefined | null): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) return `${getSiteUrl()}${trimmed}`;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.toString();
  } catch {
    return null;
  }
  return null;
}

function paragraphsHtml(body: string): string {
  const blocks = body
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean);
  if (blocks.length === 0) return "";
  return blocks
    .map((block) => {
      const lines = block.split("\n").map((line) => escapeHtml(line)).join("<br />");
      return `<p style="margin:0 0 16px;font-size:15px;line-height:1.68;">${lines}</p>`;
    })
    .join("");
}

function buildSellSharpEmailHtml(params: {
  subject: string;
  body: string;
  preheader?: string;
  ctaLabel?: string;
  ctaUrl?: string;
  footerNote?: string;
  transactional?: boolean;
}): string {
  const siteUrl = getSiteUrl();
  const logoUrl = `${siteUrl}/logo-icon.jpg`;
  const preheader = escapeHtml(params.preheader ?? params.subject);
  const ctaHref = safeHref(params.ctaUrl);
  const ctaLabel = (params.ctaLabel ?? "").trim();
  const footerNote =
    params.footerNote ??
    (params.transactional
      ? "This is a service notice regarding your SellSharp store account."
      : "Sent by the SellSharp team. Reply to this email if you have any questions.");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${escapeHtml(params.subject)}</title>
  </head>
  <body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${preheader}</div>
    <div style="max-width:640px;margin:0;padding:4px 0;">
      <div style="padding:0 0 14px;margin-bottom:18px;border-bottom:1px solid #e5e7eb;">
        <a href="${siteUrl}" style="text-decoration:none;display:inline-block;">
          <img src="${logoUrl}" alt="SellSharp" height="28" style="height:28px;width:auto;display:block;border:0;border-radius:6px;" />
        </a>
      </div>
      <h2 style="margin:0 0 14px;font-size:19px;line-height:1.35;font-weight:700;">
        ${escapeHtml(params.subject)}
      </h2>
      ${paragraphsHtml(params.body)}
      ${
        ctaHref && ctaLabel
          ? `<div style="margin:22px 0 8px;">
              <a href="${ctaHref}" style="display:inline-block;padding:11px 20px;font-size:14px;font-weight:700;color:#ffffff;background-color:#172b43;text-decoration:none;border-radius:8px;">
                ${escapeHtml(ctaLabel)}
              </a>
            </div>`
          : ""
      }
      <div style="margin-top:26px;padding-top:14px;border-top:1px solid #e5e7eb;font-size:12px;line-height:1.55;color:#6c788c;">
        <p style="margin:0 0 4px;">${escapeHtml(footerNote)}</p>
        <p style="margin:0;">SellSharp &middot; <a href="${siteUrl}" style="color:#5c677d;text-decoration:underline;">${siteUrl.replace(/^https?:\/\//, "")}</a> &middot; sellsharp@evprofile.online</p>
      </div>
    </div>
  </body>
</html>`;
}

type EmailMessage = { to: string; subject: string; html: string; text: string; replyTo?: string };

async function sendResendEmail(msg: EmailMessage): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const apiKey = env("RESEND_API_KEY");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: getFromEmail(),
      to: [msg.to],
      subject: msg.subject,
      html: msg.html,
      text: msg.text,
      reply_to: msg.replyTo ?? "sellsharp@evprofile.online",
    }),
  });
  const payload = await res.json().catch(() => ({})) as { id?: string; message?: string; error?: { message?: string } };
  if (!res.ok) return { ok: false, error: payload.message || payload.error?.message || `Resend HTTP ${res.status}` };
  return { ok: true, id: payload.id ?? "" };
}

async function sendResendBatch(messages: EmailMessage[]) {
  if (messages.length === 0) return { sent: 0, failed: 0, results: [] as Array<{ to: string; ok: boolean; id?: string; error?: string }> };
  if (messages.length <= 10) {
    const results: Array<{ to: string; ok: boolean; id?: string; error?: string }> = [];
    let sent = 0;
    let failed = 0;
    for (let i = 0; i < messages.length; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 550));
      const res = await sendResendEmail(messages[i]);
      if (res.ok) {
        sent++;
        results.push({ to: messages[i].to, ok: true, id: res.id });
      } else {
        failed++;
        results.push({ to: messages[i].to, ok: false, error: res.error });
      }
    }
    return { sent, failed, results };
  }
  const apiKey = env("RESEND_API_KEY");
  const from = getFromEmail();
  const results: Array<{ to: string; ok: boolean; id?: string; error?: string }> = [];
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    const res = await fetch("https://api.resend.com/emails/batch", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(chunk.map((msg) => ({
        from,
        to: [msg.to],
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
        reply_to: msg.replyTo ?? "sellsharp@evprofile.online",
      }))),
    });
    const payload = await res.json().catch(() => ({})) as { data?: Array<{ id?: string }>; message?: string; error?: { message?: string } };
    if (!res.ok || !Array.isArray(payload.data)) {
      const errMsg = payload.message || payload.error?.message || `Resend batch HTTP ${res.status}`;
      for (const msg of chunk) { failed++; results.push({ to: msg.to, ok: false, error: errMsg }); }
      continue;
    }
    chunk.forEach((msg, idx) => {
      const id = payload.data?.[idx]?.id;
      if (id) { sent++; results.push({ to: msg.to, ok: true, id }); }
      else { failed++; results.push({ to: msg.to, ok: false, error: "Missing Resend message ID" }); }
    });
  }
  return { sent, failed, results };
}

async function processExpiryReminders(db: SupabaseClient, actorId: string | null = null, windowHours = 36) {
  const { data: expiring, error } = await db.rpc("admin_list_expiring_subscriptions", { p_window_hours: windowHours });
  if (error) throw new HttpError(500, "expiry_lookup_failed", error.message);
  const rows = (expiring ?? []) as Array<{
    owner_id: string; email: string; full_name: string; store_name: string; store_slug: string; current_period_end: string;
  }>;
  if (rows.length === 0) return { checked: 0, sent: 0, failed: 0 };

  const siteUrl = getSiteUrl();
  const dashboardUrl = `${siteUrl}/dashboard`;
  const subject = "Your SellSharp store subscription ends tomorrow";
  let sent = 0;
  let failed = 0;
  const recipientDetails: Array<{ email: string; store_name: string; ok: boolean }> = [];
  let sampleBody = "";

  for (const vendor of rows) {
    const formattedDate = new Date(vendor.current_period_end).toLocaleString("en-NG", {
      dateStyle: "long", timeStyle: "short", timeZone: "Africa/Lagos",
    });
    const greeting = vendor.full_name.trim() ? `Hi ${vendor.full_name.trim()},` : "Hello,";
    const body = [
      greeting,
      `This is a reminder that the subscription for your store ${vendor.store_name} (${siteUrl}/${vendor.store_slug}) is scheduled to end on ${formattedDate} (WAT).`,
      "When the current period ends, your public store link will pause until you renew. Your products, customer records, order history, and receipts will remain saved in your account.",
      "You can renew anytime from your dashboard when you are ready.",
      "If you have already renewed or need help with your account, reply to this email.",
    ].join("\n\n");
    if (!sampleBody) sampleBody = body;
    const html = buildSellSharpEmailHtml({
      subject,
      body,
      preheader: `Reminder: ${vendor.store_name} subscription ends on ${formattedDate}.`,
      ctaLabel: "Open Dashboard",
      ctaUrl: dashboardUrl,
      transactional: true,
      footerNote: "You are receiving this account notice because your store subscription is ending soon.",
    });
    const result = await sendResendEmail({
      to: vendor.email,
      subject,
      html,
      text: `${subject}\n\n${body}\n\nOpen Dashboard: ${dashboardUrl}`,
    });
    if (result.ok) {
      sent++;
      recipientDetails.push({ email: vendor.email, store_name: vendor.store_name, ok: true });
      await db.from("subscription_reminder_logs").insert({
        owner_id: vendor.owner_id, reminder_type: "1_day_before", period_end: vendor.current_period_end, resend_id: result.id || null,
      });
    } else {
      failed++;
      recipientDetails.push({ email: vendor.email, store_name: vendor.store_name, ok: false });
      console.error("expiry reminder failed", vendor.owner_id, result.error);
    }
  }

  await db.from("admin_email_logs").insert({
    actor_id: actorId, kind: "expiry_reminder", subject, audience: "expiring_1_day",
    recipient_count: rows.length, sent_count: sent, failed_count: failed,
    details: {
      window_hours: windowHours,
      body: sampleBody,
      cta_label: "Open Dashboard",
      cta_url: dashboardUrl,
      recipients: recipientDetails.slice(0, 100),
    },
  });
  return { checked: rows.length, sent, failed };
}

const text = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : "";
const failDb = (error: { message: string } | null) => { if (error) throw new HttpError(500, "admin_data_error", error.message); };
const ADMIN_PAGES = ["overview", "vendors", "payments", "support", "communications", "activity"] as const;
const PAGE_FOR_ACTION: Record<string, string> = {
  overview: "overview",
  vendors: "vendors", set_store_status: "vendors", grant_vendor_access: "vendors", revoke_vendor_access: "vendors",
  payments: "payments",
  support: "support", update_support: "support",
  communications: "communications", set_email_preference: "communications", send_admin_email: "communications", run_expiry_reminders: "communications",
  activity: "activity",
};
function membershipRpcError(error: { code?: string; message: string } | null): never | void {
  if (!error) return;
  if (error.code === "P0002" && error.message.includes("admin_user_not_found")) throw new HttpError(404, "admin_user_not_found", "No SellSharp account exists with that email yet.");
  if (error.code === "P0002") throw new HttpError(404, "admin_account_not_found", "That admin account was not found.");
  if (error.code === "23505") throw new HttpError(409, "admin_already_exists", "That account already has admin access.");
  if (error.code === "22023" && error.message.includes("admin_permissions")) throw new HttpError(400, "invalid_admin_permissions", "Select at least one valid page permission.");
  if (error.code === "22023") throw new HttpError(400, "invalid_admin_action", "Enter a reason of at least 5 characters.");
  if (error.code === "42501") throw new HttpError(403, "super_admin_required", "Only a super admin can manage admin accounts.");
  failDb(error);
}

Deno.serve(route(["POST"], async (req) => {
  const user = await requireUser(req);
  const db = adminClient();
  const { data: membership, error: membershipError } = await db.from("platform_admins").select("user_id, role, permissions").eq("user_id", user.id).maybeSingle();
  if (membershipError) throw new HttpError(500, "admin_data_error", membershipError.message);
  if (!membership) throw new HttpError(403, "admin_required", "This account does not have platform admin access.");

  const body = await readJsonObject(req, 25_000);
  const action = text(body.action, 40);
  const isSuperAdmin = membership.role === "super_admin";
  const permissions = isSuperAdmin ? [...ADMIN_PAGES] : membership.permissions ?? [];
  if (action === "access") return { role: membership.role, permissions, is_super_admin: isSuperAdmin };
  if (["admins", "list_admins", "add_admin", "update_admin", "remove_admin"].includes(action) && !isSuperAdmin) {
    throw new HttpError(403, "admin_permission_required", "Admin account management is reserved for super admins.");
  }
  const requiredPage = PAGE_FOR_ACTION[action];
  if (requiredPage && !isSuperAdmin && !permissions.includes(requiredPage)) {
    throw new HttpError(403, "admin_permission_required", `Your admin account does not have access to the ${requiredPage} page.`);
  }
  if (!requiredPage && !["admins", "list_admins", "add_admin", "update_admin", "remove_admin"].includes(action)) {
    throw new HttpError(400, "invalid_input", "Choose a valid admin action.");
  }
  if (action === "overview") {
    const [metricsRes, monthlyRes, allPaidRes] = await Promise.all([
      db.rpc("admin_platform_metrics", { p_actor: user.id }),
      db.rpc("admin_monthly_revenue", { p_actor: user.id, p_months: 12 }),
      db.from("payments").select("amount_kobo").eq("status", "success"),
    ]);
    failDb(metricsRes.error);
    failDb(monthlyRes.error);
    failDb(allPaidRes.error);
    const totalRevenueKobo = (allPaidRes.data ?? []).reduce((sum, row) => sum + Number(row.amount_kobo ?? 0), 0);
    return {
      metrics: metricsRes.data,
      monthly_revenue: monthlyRes.data ?? [],
      total_revenue_kobo: totalRevenueKobo,
    };
  }
  if (action === "vendors") {
    const search = text(body.search, 120);
    const page = Math.max(0, Math.floor(Number(body.page) || 0));
    const { data, error } = await db.rpc("admin_search_vendors", { p_actor: user.id, p_search: search, p_limit: 50, p_offset: page * 50 });
    failDb(error);
    const rows = data ?? [];
    const ownerIds = [...new Set(rows.map((row) => row.owner_id as string))];
    const grants = ownerIds.length
      ? await db.rpc("admin_list_vendor_access_grants", { p_actor: user.id, p_owner_ids: ownerIds })
      : { data: [], error: null };
    failDb(grants.error);
    const byOwner = new Map<string, Array<{ grant_id: string; days_granted: number; granted_at: string }>>();
    for (const grant of grants.data ?? []) {
      const list = byOwner.get(grant.owner_id) ?? [];
      list.push({ grant_id: grant.grant_id, days_granted: grant.days_granted, granted_at: grant.granted_at });
      byOwner.set(grant.owner_id, list);
    }
    return { vendors: rows.map((row) => ({ ...row, access_grants: byOwner.get(row.owner_id) ?? [] })), page, page_size: 50 };
  }
  if (action === "set_store_status") {
    const storeId = text(body.store_id, 50);
    const status = text(body.status, 20);
    const reason = text(body.reason, 1000);
    if (!/^[0-9a-f-]{36}$/i.test(storeId) || !["active", "suspended"].includes(status) || reason.length < 5) {
      throw new HttpError(400, "invalid_admin_action", "Choose a status and enter a reason of at least 5 characters.");
    }
    const { data, error } = await db.rpc("admin_set_store_status", { p_actor: user.id, p_store_id: storeId, p_status: status, p_reason: reason });
    if (error?.code === "P0002") throw new HttpError(404, "store_not_found");
    failDb(error);
    return { result: data };
  }
  if (action === "grant_vendor_access") {
    const ownerId = text(body.owner_id, 50);
    const days = typeof body.days === "number" ? body.days : Number.NaN;
    const reason = text(body.reason, 1000);
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ownerId) || !Number.isInteger(days) || days < 1 || days > 3650 || reason.length < 5) {
      throw new HttpError(400, "invalid_admin_action", "Choose an access period from 1 to 3650 days and enter a reason of at least 5 characters.");
    }
    const { data, error } = await db.rpc("admin_grant_vendor_access", {
      p_actor: user.id, p_owner_id: ownerId, p_days: days, p_reason: reason,
    });
    if (error?.code === "P0002") throw new HttpError(404, "vendor_not_found", "That vendor account was not found.");
    if (error?.code === "22023") throw new HttpError(400, "invalid_admin_action", "Choose an access period from 1 to 3650 days and enter a reason of at least 5 characters.");
    if (error?.code === "42501") throw new HttpError(403, "admin_required", "This account does not have platform admin access.");
    failDb(error);
    return { result: data };
  }
  if (action === "revoke_vendor_access") {
    const grantId = text(body.grant_id, 50);
    const reason = text(body.reason, 1000);
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(grantId) || reason.length < 5) {
      throw new HttpError(400, "invalid_admin_action", "Select a valid access grant and enter a reason of at least 5 characters.");
    }
    const { data, error } = await db.rpc("admin_revoke_vendor_access", { p_actor: user.id, p_grant_id: grantId, p_reason: reason });
    if (error?.code === "P0002") throw new HttpError(404, "access_grant_not_found", "That active access grant could not be found.");
    if (error?.code === "22023") throw new HttpError(409, "access_grant_unavailable", "That access grant has already been removed or the vendor's subscription changed.");
    if (error?.code === "42501") throw new HttpError(403, "admin_required", "This account does not have platform admin access.");
    failDb(error);
    return { result: data };
  }
  if (action === "payments") {
    const [payments, events] = await Promise.all([
      db.from("payments").select("id, owner_id, plan_code, reference, amount_kobo, currency, status, channel, paid_at, created_at, paystack_transaction_id").order("created_at", { ascending: false }).limit(100),
      db.from("webhook_events").select("id, provider, event, reference, received_at, processed_at").order("received_at", { ascending: false }).limit(100),
    ]);
    failDb(payments.error); failDb(events.error);
    const ownerIds = [...new Set((payments.data ?? []).map((row) => row.owner_id))];
    const { data: stores, error: storesError } = ownerIds.length
      ? await db.from("stores").select("owner_id, name, slug").in("owner_id", ownerIds)
      : { data: [], error: null };
    failDb(storesError);
    const names = new Map<string, { name: string; slug: string }>((stores ?? []).map((store) => [store.owner_id, { name: store.name, slug: store.slug }] as const));
    return { payments: (payments.data ?? []).map((row) => ({ ...row, store: names.get(row.owner_id) ?? null })), webhook_events: events.data ?? [] };
  }
  if (action === "support") {
    const status = text(body.status, 20);
    let query = db.from("support_requests").select("id, requester_user_id, name, email, phone, topic, message, request_type, reported_store_id, reported_store_name, reported_store_slug, status, admin_note, created_at, updated_at, resolved_at").order("created_at", { ascending: false }).limit(100);
    if (["open", "in_progress", "resolved", "closed"].includes(status)) query = query.eq("status", status);
    const { data, error } = await query;
    failDb(error);
    return { requests: data ?? [] };
  }
  if (action === "update_support") {
    const requestId = text(body.request_id, 50);
    const status = text(body.status, 20);
    const note = text(body.note, 2000);
    if (!/^[0-9a-f-]{36}$/i.test(requestId) || !["open", "in_progress", "resolved", "closed"].includes(status)) {
      throw new HttpError(400, "invalid_admin_action", "Choose a valid support status.");
    }
    const { data, error } = await db.rpc("admin_update_support_request", { p_actor: user.id, p_request_id: requestId, p_status: status, p_note: note });
    if (error?.code === "P0002") throw new HttpError(404, "support_request_not_found");
    failDb(error);
    return { result: data };
  }
  if (action === "communications") {
    const search = text(body.search, 120);
    const filter = text(body.status, 30) || "all";
    const [recipientsRes, allRecipientsRes, logsRes, expiringRes] = await Promise.all([
      db.rpc("admin_list_email_recipients", { p_actor: user.id, p_search: search, p_filter: filter, p_limit: 500, p_offset: 0 }),
      db.rpc("admin_list_email_recipients", { p_actor: user.id, p_search: "", p_filter: "all", p_limit: 500, p_offset: 0 }),
      db.from("admin_email_logs").select("id, kind, subject, audience, recipient_count, sent_count, failed_count, details, created_at").order("created_at", { ascending: false }).limit(25),
      db.rpc("admin_list_expiring_subscriptions", { p_window_hours: 36 }),
    ]);
    failDb(recipientsRes.error);
    failDb(allRecipientsRes.error);
    failDb(logsRes.error);
    failDb(expiringRes.error);
    const allRows = (allRecipientsRes.data ?? []) as Array<{ email_opt_out: boolean }>;
    const optedOutCount = allRows.filter((row) => row.email_opt_out).length;
    return {
      recipients: recipientsRes.data ?? [],
      logs: logsRes.data ?? [],
      expiring_count: (expiringRes.data ?? []).length,
      summary: {
        total_users: allRows.length,
        reachable_users: allRows.length - optedOutCount,
        opted_out_users: optedOutCount,
      },
    };
  }
  if (action === "set_email_preference") {
    const userId = text(body.user_id, 50);
    const optOut = body.opt_out === true;
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(userId)) {
      throw new HttpError(400, "invalid_admin_action", "Select a valid user.");
    }
    const { data, error } = await db.rpc("admin_set_user_email_preference", {
      p_actor: user.id,
      p_user_id: userId,
      p_opt_out: optOut,
    });
    if (error?.code === "P0002") throw new HttpError(404, "user_not_found", "That user account was not found.");
    failDb(error);
    return { preference: data };
  }
  if (action === "send_admin_email") {
    const subject = text(body.subject, 200);
    const messageBody = typeof body.body === "string" ? body.body.trim().slice(0, 10000) : "";
    const ctaLabel = text(body.cta_label, 60);
    const ctaUrl = text(body.cta_url, 500);
    const audience = text(body.audience, 30) || "all_included";
    const isTest = body.is_test === true;
    const selectedIds = Array.isArray(body.selected_user_ids)
      ? body.selected_user_ids.filter((id): id is string => typeof id === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
      : [];

    if (subject.length < 2 || messageBody.length < 5) {
      throw new HttpError(400, "invalid_admin_action", "Enter an email subject (at least 2 characters) and a message (at least 5 characters).");
    }

    const html = buildSellSharpEmailHtml({
      subject,
      body: messageBody,
      ctaLabel: ctaLabel || undefined,
      ctaUrl: ctaUrl || undefined,
    });
    const plainText = ctaLabel && ctaUrl ? `${subject}\n\n${messageBody}\n\n${ctaLabel}: ${ctaUrl}` : `${subject}\n\n${messageBody}`;

    if (isTest) {
      if (!user.email) throw new HttpError(400, "missing_admin_email", "Your admin account has no email address.");
      const res = await sendResendEmail({ to: user.email, subject: `[Test] ${subject}`, html, text: plainText });
      if (!res.ok) throw new HttpError(502, "email_send_failed", `Resend error: ${res.error}`);
      await db.from("admin_email_logs").insert({
        actor_id: user.id,
        kind: "test",
        subject,
        audience: "admin_test",
        recipient_count: 1,
        sent_count: 1,
        failed_count: 0,
        details: {
          to: user.email,
          resend_id: res.id,
          body: messageBody,
          cta_label: ctaLabel || null,
          cta_url: ctaUrl || null,
          recipients: [{ email: user.email, ok: true }],
        },
      });
      return { sent_count: 1, failed_count: 0, recipient_count: 1, is_test: true };
    }

    const filterMap: Record<string, string> = {
      all_included: "included",
      active_stores: "active_stores",
      expired_stores: "expired",
      selected: "included",
    };
    const rpcFilter = filterMap[audience] ?? "included";
    const { data: rows, error } = await db.rpc("admin_list_email_recipients", {
      p_actor: user.id,
      p_search: "",
      p_filter: rpcFilter,
      p_limit: 500,
      p_offset: 0,
    });
    failDb(error);

    let targets = ((rows ?? []) as Array<{ user_id: string; email: string; email_opt_out: boolean }>)
      .filter((row) => !row.email_opt_out && row.email);

    if (audience === "selected") {
      const selectedSet = new Set(selectedIds);
      targets = targets.filter((row) => selectedSet.has(row.user_id));
    }

    if (targets.length === 0) {
      throw new HttpError(400, "no_recipients", "No eligible recipients matched (users marked out are automatically excluded).");
    }

    const batchResult = await sendResendBatch(
      targets.map((target) => ({
        to: target.email,
        subject,
        html,
        text: plainText,
      })),
    );

    await Promise.all([
      db.from("admin_email_logs").insert({
        actor_id: user.id,
        kind: "broadcast",
        subject,
        audience,
        recipient_count: targets.length,
        sent_count: batchResult.sent,
        failed_count: batchResult.failed,
        details: {
          body: messageBody,
          cta_label: ctaLabel || null,
          cta_url: ctaUrl || null,
          recipients: batchResult.results.slice(0, 100).map((r) => ({ email: r.to, ok: r.ok, ...(r.error ? { error: r.error } : {}) })),
        },
      }),
      db.from("admin_audit_log").insert({
        actor_id: user.id,
        action: "admin_email_sent",
        target_type: "email_broadcast",
        target_id: audience,
        reason: subject,
        details: { recipient_count: targets.length, sent_count: batchResult.sent, failed_count: batchResult.failed },
      }),
    ]);

    const firstErr = batchResult.results.find((r) => !r.ok)?.error ?? null;
    if (batchResult.sent === 0 && batchResult.failed > 0) {
      throw new HttpError(502, "email_send_failed", `Could not send email: ${firstErr || "Email delivery failed."}`);
    }

    return {
      recipient_count: targets.length,
      sent_count: batchResult.sent,
      failed_count: batchResult.failed,
      first_error: firstErr,
      is_test: false,
    };
  }
  if (action === "run_expiry_reminders") {
    const result = await processExpiryReminders(db, user.id, 36);
    return result;
  }
  if (action === "activity") {
    const { data, error } = await db.from("admin_audit_log").select("id, actor_id, action, target_type, target_id, reason, details, created_at").order("created_at", { ascending: false }).limit(100);
    failDb(error);
    const actorIds = [...new Set((data ?? []).map((row) => row.actor_id).filter(Boolean))] as string[];
    const { data: profiles, error: profilesError } = actorIds.length
      ? await db.from("profiles").select("id, full_name").in("id", actorIds)
      : { data: [], error: null };
    failDb(profilesError);
    const actorNames = new Map<string, string>((profiles ?? []).map((profile) => [profile.id, profile.full_name] as const));
    return { actions: (data ?? []).map((row) => ({ ...row, actor_name: actorNames.get(row.actor_id) || "Platform admin" })) };
  }
  if (action === "admins" || action === "list_admins") {
    const { data, error } = await db.rpc("admin_list_memberships", { p_actor: user.id });
    membershipRpcError(error);
    return { admins: data ?? [] };
  }
  if (["add_admin", "update_admin", "remove_admin"].includes(action)) {
    const operation = action === "add_admin" ? "add" : action === "update_admin" ? "update_permissions" : "remove";
    const email = text(body.email, 254).toLowerCase();
    const validPages = Array.isArray(body.permissions)
      ? [...new Set(body.permissions.filter((entry): entry is string => typeof entry === "string" && ADMIN_PAGES.includes(entry as typeof ADMIN_PAGES[number])))]
      : [];
    const reason = text(body.reason, 1000);
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(email) || reason.length < 5) {
      throw new HttpError(400, "invalid_admin_action", "Enter a valid account email and an audit reason of at least 5 characters.");
    }
    const { data, error } = await db.rpc("admin_manage_membership", {
      p_actor: user.id, p_operation: operation, p_email: email,
      p_permissions: validPages, p_reason: reason,
    });
    membershipRpcError(error);
    return { result: data };
  }
  throw new HttpError(400, "invalid_input", "Choose a valid admin action.");
}));
