// Automated 1-day-before-expiry reminder runner (self-contained for Supabase Dashboard or CLI deploy).
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";

const DEFAULT_FROM_EMAIL = "SellSharp <sellsharp@evprofile.online>";

class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message = code,
  ) {
    super(message);
  }
}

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

let cachedAdmin: SupabaseClient | null = null;
function adminClient(): SupabaseClient {
  cachedAdmin ??= createClient(env("SUPABASE_URL"), secretKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cachedAdmin;
}

function corsHeaders(origin: string | null): Record<string, string> {
  const site = Deno.env.get("SITE_URL");
  const extra = (Deno.env.get("ALLOWED_ORIGINS") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const allowed = [...new Set([site, "http://localhost:5173", "http://localhost:4173", ...extra].filter(Boolean) as string[])];
  const base: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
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

function bearerToken(req: Request): string | null {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("Authorization") ?? "");
  return m ? m[1].trim() : null;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function getFromEmail(): string {
  return Deno.env.get("RESEND_FROM_EMAIL")?.trim() || DEFAULT_FROM_EMAIL;
}

function getSiteUrl(): string {
  return (Deno.env.get("SITE_URL")?.trim() || "https://sellsharp.ng").replace(/\/+$/, "");
}

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildExpiryReminderEmail(vendor: {
  email: string;
  full_name: string;
  store_name: string;
  store_slug: string;
  current_period_end: string;
}) {
  const siteUrl = getSiteUrl();
  const logoUrl = `${siteUrl}/logo-icon.jpg`;
  const endDate = new Date(vendor.current_period_end);
  const formattedDate = endDate.toLocaleString("en-NG", {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: "Africa/Lagos",
  });
  const greeting = vendor.full_name.trim() ? `Hi ${vendor.full_name.trim()},` : "Hello,";
  const storeUrl = `${siteUrl}/${vendor.store_slug}`;
  const dashboardUrl = `${siteUrl}/dashboard`;
  const subject = "Your SellSharp store subscription ends tomorrow";

  const paragraphs = [
    greeting,
    `This is a reminder that the subscription for your store ${vendor.store_name} (${storeUrl}) is scheduled to end on ${formattedDate} (WAT).`,
    "When the current period ends, your public store link will pause until you renew. Your products, customer records, order history, and receipts will remain saved in your account.",
    "You can renew anytime from your dashboard when you are ready.",
    "If you have already renewed or need help with your account, reply to this email.",
  ];

  const paragraphsHtml = paragraphs
    .map((p) => `<p style="margin:0 0 16px;font-size:15px;line-height:1.68;">${escapeHtml(p)}</p>`)
    .join("");

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${escapeHtml(subject)}</title>
  </head>
  <body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">Reminder: ${escapeHtml(vendor.store_name)} subscription ends on ${escapeHtml(formattedDate)}.</div>
    <div style="max-width:640px;margin:0;padding:4px 0;">
      <div style="padding:0 0 14px;margin-bottom:18px;border-bottom:1px solid #e5e7eb;">
        <a href="${siteUrl}" style="text-decoration:none;display:inline-block;">
          <img src="${logoUrl}" alt="SellSharp" height="28" style="height:28px;width:auto;display:block;border:0;border-radius:6px;" />
        </a>
      </div>
      <h2 style="margin:0 0 14px;font-size:19px;line-height:1.35;font-weight:700;">
        ${escapeHtml(subject)}
      </h2>
      ${paragraphsHtml}
      <div style="margin:22px 0 8px;">
        <a href="${dashboardUrl}" style="display:inline-block;padding:11px 20px;font-size:14px;font-weight:700;color:#ffffff;background-color:#172b43;text-decoration:none;border-radius:8px;">
          Open Dashboard
        </a>
      </div>
      <div style="margin-top:26px;padding-top:14px;border-top:1px solid #e5e7eb;font-size:12px;line-height:1.55;color:#6c788c;">
        <p style="margin:0 0 4px;">You are receiving this account notice because your store subscription is ending soon.</p>
        <p style="margin:0;">SellSharp &middot; <a href="${siteUrl}" style="color:#5c677d;text-decoration:underline;">${siteUrl.replace(/^https?:\/\//, "")}</a> &middot; sellsharp@evprofile.online</p>
      </div>
    </div>
  </body>
</html>`;

  const text = `${subject}\n\n${paragraphs.join("\n\n")}\n\nOpen Dashboard: ${dashboardUrl}`;
  return { to: vendor.email, subject, html, text };
}

async function sendResendEmail(msg: { to: string; subject: string; html: string; text: string }) {
  const apiKey = env("RESEND_API_KEY");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: getFromEmail(),
      to: [msg.to],
      subject: msg.subject,
      html: msg.html,
      text: msg.text,
      reply_to: "sellsharp@evprofile.online",
    }),
  });
  const payload = await res.json().catch(() => ({})) as { id?: string; message?: string; error?: { message?: string } };
  if (!res.ok) {
    return { ok: false as const, error: payload.message || payload.error?.message || `Resend HTTP ${res.status}` };
  }
  return { ok: true as const, id: payload.id ?? "" };
}

Deno.serve(async (req: Request): Promise<Response> => {
  const cors = corsHeaders(req.headers.get("Origin"));
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST" && req.method !== "GET") return json({ error: "method_not_allowed" }, 405, cors);

  try {
    const db = adminClient();
    const cronSecret = Deno.env.get("CRON_SECRET")?.trim() || "";
    const headerSecret = req.headers.get("x-cron-secret")?.trim() || "";
    const token = bearerToken(req) || "";

    let authorized = false;
    let actorId: string | null = null;

    if (cronSecret && ((headerSecret && constantTimeEqual(headerSecret, cronSecret)) || (token && constantTimeEqual(token, cronSecret)))) {
      authorized = true;
    }

    if (!authorized && token) {
      const serviceRole = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim() || "";
      if (serviceRole && constantTimeEqual(token, serviceRole)) {
        authorized = true;
      } else {
        const { data, error } = await db.auth.getUser(token);
        if (!error && data.user) {
          const { data: membership } = await db
            .from("platform_admins")
            .select("user_id")
            .eq("user_id", data.user.id)
            .maybeSingle();
          if (membership) {
            authorized = true;
            actorId = data.user.id;
          }
        }
      }
    }

    if (!authorized) {
      throw new HttpError(401, "unauthorized", "Valid cron secret or platform admin session required.");
    }

    const { data: expiring, error } = await db.rpc("admin_list_expiring_subscriptions", { p_window_hours: 36 });
    if (error) throw new HttpError(500, "expiry_lookup_failed", error.message);

    const rows = (expiring ?? []) as Array<{
      owner_id: string;
      email: string;
      full_name: string;
      store_name: string;
      store_slug: string;
      subscription_status: string;
      current_period_end: string;
    }>;

    if (rows.length === 0) {
      return json({ ok: true, checked: 0, sent: 0, failed: 0 }, 200, cors);
    }

    let sent = 0;
    let failed = 0;
    const recipientDetails: Array<{ email: string; store_name: string; ok: boolean }> = [];
    let sampleBody = "";

    for (const vendor of rows) {
      const msg = buildExpiryReminderEmail(vendor);
      if (!sampleBody) sampleBody = msg.text.replace(/^[^\n]+\n\n/, "").replace(/\n\nOpen Dashboard:.*$/, "");
      const result = await sendResendEmail(msg);
      if (result.ok) {
        sent++;
        recipientDetails.push({ email: vendor.email, store_name: vendor.store_name, ok: true });
        await db.from("subscription_reminder_logs").insert({
          owner_id: vendor.owner_id,
          reminder_type: "1_day_before",
          period_end: vendor.current_period_end,
          resend_id: result.id || null,
        });
      } else {
        failed++;
        recipientDetails.push({ email: vendor.email, store_name: vendor.store_name, ok: false });
        console.error("expiry reminder failed", vendor.owner_id, result.error);
      }
    }

    await db.from("admin_email_logs").insert({
      actor_id: actorId,
      kind: "expiry_reminder",
      subject: "Your SellSharp store subscription ends tomorrow",
      audience: "expiring_1_day",
      recipient_count: rows.length,
      sent_count: sent,
      failed_count: failed,
      details: {
        window_hours: 36,
        body: sampleBody,
        cta_label: "Open Dashboard",
        cta_url: `${getSiteUrl()}/dashboard`,
        recipients: recipientDetails.slice(0, 100),
      },
    });

    return json({ ok: true, checked: rows.length, sent, failed }, 200, cors);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status, cors);
    console.error("unhandled error", e);
    return json({ error: "internal_error", message: "Something went wrong. Please try again." }, 500, cors);
  }
});
