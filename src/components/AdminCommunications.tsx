import { useState, type FormEvent } from "react";
import { Check, Clock, Eye, Mail, MailCheck, MailX, PenLine, Search, Send, Users, X } from "lucide-react";
import { adminCall } from "../services/api";

export type EmailRecipient = {
  user_id: string;
  email: string;
  full_name: string;
  store_id: string | null;
  store_name: string | null;
  store_slug: string | null;
  store_status: string | null;
  is_published: boolean;
  subscription_status: string | null;
  current_period_end: string | null;
  email_opt_out: boolean;
  opt_out_updated_at: string | null;
};

export type EmailLog = {
  id: string;
  kind: "broadcast" | "expiry_reminder" | "test";
  subject: string;
  audience: string;
  recipient_count: number;
  sent_count: number;
  failed_count: number;
  details?: {
    body?: string | null;
    cta_label?: string | null;
    cta_url?: string | null;
    to?: string | null;
    recipients?: Array<{ email: string; store_name?: string; ok?: boolean; error?: string }>;
  };
  created_at: string;
};

export type EmailSummary = {
  total_users: number;
  reachable_users: number;
  opted_out_users: number;
};

type Audience = "all_included" | "active_stores" | "expired_stores" | "selected";
type RecipientFilter = "all" | "included" | "opted_out" | "expiring_soon" | "expired";

const formatDate = (value?: string | null) =>
  value ? new Date(value).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "—";

const AUDIENCE_OPTIONS: { id: Audience; label: string; hint: string }[] = [
  { id: "all_included", label: "All reachable", hint: "Every user not marked out" },
  { id: "active_stores", label: "Active stores", hint: "Active or trial subscriptions" },
  { id: "expired_stores", label: "Expired / inactive", hint: "Needs renewal or setup" },
  { id: "selected", label: "Only selected emails", hint: "Send only to checked users" },
];

export function AdminCommunications({
  recipients,
  logs,
  summary,
  expiringCount,
  onRefresh,
  onError,
}: {
  recipients: EmailRecipient[];
  logs: EmailLog[];
  summary: EmailSummary;
  expiringCount: number;
  onRefresh: () => Promise<void>;
  onError: (msg: string) => void;
}) {
  const [composeView, setComposeView] = useState<"write" | "preview">("write");
  const [audience, setAudience] = useState<Audience>("all_included");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [ctaLabel, setCtaLabel] = useState("Open Dashboard");
  const [ctaUrl, setCtaUrl] = useState("https://sellsharp.ng/dashboard");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [recipientSearch, setRecipientSearch] = useState("");
  const [recipientFilter, setRecipientFilter] = useState<RecipientFilter>("all");
  const [confirmSend, setConfirmSend] = useState(false);
  const [selectedLog, setSelectedLog] = useState<EmailLog | null>(null);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");

  const isExpiringSoon = (r: EmailRecipient) => {
    if (!r.current_period_end || !["active", "trialing"].includes(r.subscription_status ?? "")) return false;
    const diff = new Date(r.current_period_end).getTime() - Date.now();
    return diff > 0 && diff <= 36 * 60 * 60 * 1000;
  };

  const isExpired = (r: EmailRecipient) => {
    if (!r.store_id) return false;
    if (!r.subscription_status || r.subscription_status === "expired") return true;
    return r.current_period_end ? new Date(r.current_period_end).getTime() <= Date.now() : true;
  };

  const isActiveStore = (r: EmailRecipient) =>
    Boolean(r.store_id && ["active", "trialing"].includes(r.subscription_status ?? "") && r.current_period_end && new Date(r.current_period_end).getTime() > Date.now());

  const targetRecipients = recipients.filter((r) => {
    if (r.email_opt_out) return false;
    if (audience === "all_included") return true;
    if (audience === "active_stores") return isActiveStore(r);
    if (audience === "expired_stores") return isExpired(r);
    return selectedIds.includes(r.user_id);
  });

  const filteredList = recipients.filter((r) => {
    const q = recipientSearch.trim().toLowerCase();
    if (q) {
      const hay = `${r.email} ${r.full_name} ${r.store_name ?? ""} ${r.store_slug ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (recipientFilter === "included") return !r.email_opt_out;
    if (recipientFilter === "opted_out") return r.email_opt_out;
    if (recipientFilter === "expiring_soon") return isExpiringSoon(r);
    if (recipientFilter === "expired") return isExpired(r);
    return true;
  });

  const toggleOptOut = async (recipient: EmailRecipient) => {
    setBusy(`pref-${recipient.user_id}`);
    setNotice("");
    onError("");
    const nextOptOut = !recipient.email_opt_out;
    const result = await adminCall("set_email_preference", {
      user_id: recipient.user_id,
      opt_out: nextOptOut,
    });
    setBusy("");
    if (!result.ok) {
      onError(result.message);
      return;
    }
    if (nextOptOut) {
      setSelectedIds((cur) => cur.filter((id) => id !== recipient.user_id));
    }
    setNotice(
      nextOptOut
        ? `${recipient.email} marked out — they will not receive admin or reminder emails.`
        : `${recipient.email} re-enabled for emails.`,
    );
    await onRefresh();
  };

  const toggleSelected = (userId: string) => {
    setAudience("selected");
    setConfirmSend(false);
    setSelectedIds((cur) => (cur.includes(userId) ? cur.filter((id) => id !== userId) : [...cur, userId]));
  };

  const selectAllVisible = () => {
    const visibleEligibleIds = filteredList.filter((r) => !r.email_opt_out).map((r) => r.user_id);
    setAudience("selected");
    setConfirmSend(false);
    setSelectedIds((cur) => [...new Set([...cur, ...visibleEligibleIds])]);
  };

  const clearSelection = () => {
    setSelectedIds([]);
    setConfirmSend(false);
  };

  const sendEmail = async (isTest: boolean) => {
    if (subject.trim().length < 2 || body.trim().length < 5) {
      onError("Enter a subject (at least 2 characters) and message (at least 5 characters).");
      return;
    }
    if (!isTest && targetRecipients.length === 0) {
      onError("No eligible recipients selected. Marked-out users are automatically excluded.");
      return;
    }
    setBusy(isTest ? "send-test" : "send-live");
    setNotice("");
    onError("");
    const result = await adminCall<{ sent_count: number; failed_count: number; first_error?: string | null; is_test?: boolean }>("send_admin_email", {
      subject: subject.trim(),
      body: body.trim(),
      cta_label: ctaLabel.trim(),
      cta_url: ctaUrl.trim(),
      audience,
      selected_user_ids: selectedIds,
      is_test: isTest,
    });
    setBusy("");
    if (!result.ok) {
      onError(result.message);
      return;
    }
    setConfirmSend(false);
    if (isTest) {
      setNotice("Test email sent to your admin email address via sellsharp@evprofile.online.");
    } else {
      setNotice(
        `Email sent to ${result.data.sent_count} user${result.data.sent_count === 1 ? "" : "s"}${
          result.data.failed_count > 0
            ? ` (${result.data.failed_count} failed${result.data.first_error ? `: ${result.data.first_error}` : ""})`
            : ""
        }.`,
      );
      setSubject("");
      setBody("");
      await onRefresh();
    }
  };

  const handleComposeSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!confirmSend) {
      if (subject.trim().length < 2 || body.trim().length < 5) {
        onError("Enter a subject and message before sending.");
        return;
      }
      if (targetRecipients.length === 0) {
        onError("No eligible recipients match your selection.");
        return;
      }
      setConfirmSend(true);
      return;
    }
    void sendEmail(false);
  };

  const runExpiryRemindersNow = async () => {
    setBusy("run-expiry");
    setNotice("");
    onError("");
    const result = await adminCall<{ checked: number; sent: number; failed: number }>("run_expiry_reminders");
    setBusy("");
    if (!result.ok) {
      onError(result.message);
      return;
    }
    setNotice(
      result.data.checked === 0
        ? "No stores need a 1-day expiry reminder right now."
        : `Sent ${result.data.sent} expiry reminder${result.data.sent === 1 ? "" : "s"}${
            result.data.failed > 0 ? ` (${result.data.failed} failed)` : ""
          }.`,
    );
    await onRefresh();
  };

  return (
    <div className="comm-root">
      {/* Summary metrics */}
      <div className="admin-metrics comm-metrics">
        <article className="admin-metric">
          <span>Reachable users</span>
          <strong>{summary.reachable_users.toLocaleString()}</strong>
          <small className="comm-metric-sub">Will receive emails</small>
        </article>
        <article className="admin-metric">
          <span>Marked out</span>
          <strong>{summary.opted_out_users.toLocaleString()}</strong>
          <small className="comm-metric-sub">Saved exclusions</small>
        </article>
        <article className="admin-metric comm-metric-expiry">
          <span>Expiring in ~1 day</span>
          <strong>{expiringCount.toLocaleString()}</strong>
          <button
            type="button"
            className="comm-inline-trigger"
            disabled={busy === "run-expiry"}
            onClick={() => void runExpiryRemindersNow()}
          >
            <Clock size={12} aria-hidden="true" />
            {busy === "run-expiry" ? "Sending reminders…" : "Send 1-day reminders now"}
          </button>
        </article>
        <article className="admin-metric">
          <span>Sender domain</span>
          <strong className="comm-domain-val">sellsharp@evprofile.online</strong>
          <small className="comm-metric-sub">Powered by Resend</small>
        </article>
      </div>

      {notice && (
        <div className="comm-banner-success" role="status">
          <MailCheck size={16} aria-hidden="true" />
          <span>{notice}</span>
        </div>
      )}

      {/* Main 2-column workspace */}
      <div className="comm-grid">
        {/* LEFT: Composer + Live Email Preview */}
        <section className="admin-panel comm-composer-card">
          <div className="comm-card-head">
            <div>
              <h2>Compose email</h2>
              <p>Send updates or announcements in a branded SellSharp template.</p>
            </div>
            <div className="comm-mode-tabs" role="tablist" aria-label="Email view">
              <button
                type="button"
                role="tab"
                aria-selected={composeView === "write"}
                className={composeView === "write" ? "is-active" : ""}
                onClick={() => setComposeView("write")}
              >
                <PenLine size={13} aria-hidden="true" /> Write
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={composeView === "preview"}
                className={composeView === "preview" ? "is-active" : ""}
                onClick={() => setComposeView("preview")}
              >
                <Eye size={13} aria-hidden="true" /> Preview
              </button>
            </div>
          </div>

          {composeView === "write" ? (
            <form onSubmit={handleComposeSubmit} className="comm-form">
              <div className="comm-field">
                <label>Audience <small>(marked-out users are always skipped)</small></label>
                <div className="comm-audience-grid">
                  {AUDIENCE_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`comm-audience-pill${audience === opt.id ? " is-active" : ""}`}
                      onClick={() => { setAudience(opt.id); setConfirmSend(false); }}
                    >
                      <b>{opt.label}</b>
                      <span>{opt.hint}</span>
                    </button>
                  ))}
                </div>
              </div>

              {audience === "selected" && (
                <div className="comm-selected-box">
                  <div className="comm-selected-head">
                    <strong>Selected emails ({targetRecipients.length})</strong>
                    {targetRecipients.length > 0 && (
                      <button type="button" className="comm-clear-btn" onClick={clearSelection}>
                        Clear all
                      </button>
                    )}
                  </div>
                  {targetRecipients.length === 0 ? (
                    <p className="comm-selected-empty">
                      Tick the checkboxes next to the user emails you want to send to on the right.
                    </p>
                  ) : (
                    <div className="comm-selected-chips">
                      {targetRecipients.map((r) => (
                        <span key={r.user_id} className="comm-selected-chip">
                          <span>{r.email}</span>
                          <button
                            type="button"
                            aria-label={`Remove ${r.email}`}
                            onClick={() => toggleSelected(r.user_id)}
                          >
                            <X size={11} aria-hidden="true" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="comm-field">
                <label htmlFor="comm-subject">Subject</label>
                <input
                  id="comm-subject"
                  type="text"
                  maxLength={200}
                  required
                  value={subject}
                  onChange={(e) => { setSubject(e.target.value); setConfirmSend(false); }}
                  placeholder="e.g. New receipt tools now live on your dashboard"
                />
              </div>

              <div className="comm-field">
                <label htmlFor="comm-body">Message</label>
                <textarea
                  id="comm-body"
                  rows={7}
                  maxLength={10000}
                  required
                  value={body}
                  onChange={(e) => { setBody(e.target.value); setConfirmSend(false); }}
                  placeholder={"Hello,\n\nWrite your message here. Blank lines create clean paragraphs automatically."}
                />
              </div>

              <div className="comm-cta-row">
                <div className="comm-field">
                  <label htmlFor="comm-cta-label">Button text (optional)</label>
                  <input
                    id="comm-cta-label"
                    type="text"
                    maxLength={60}
                    value={ctaLabel}
                    onChange={(e) => setCtaLabel(e.target.value)}
                    placeholder="Open Dashboard"
                  />
                </div>
                <div className="comm-field">
                  <label htmlFor="comm-cta-url">Button link (optional)</label>
                  <input
                    id="comm-cta-url"
                    type="text"
                    maxLength={500}
                    value={ctaUrl}
                    onChange={(e) => setCtaUrl(e.target.value)}
                    placeholder="https://sellsharp.ng/dashboard"
                  />
                </div>
              </div>

              <div className="comm-recipient-summary">
                <Users size={14} aria-hidden="true" />
                <span>
                  Ready to send to <strong>{targetRecipients.length}</strong> user{targetRecipients.length === 1 ? "" : "s"}
                  {summary.opted_out_users > 0 && ` (${summary.opted_out_users} marked out)`}
                </span>
              </div>

              {confirmSend ? (
                <div className="comm-confirm-box">
                  <p>
                    Send <strong>“{subject.trim()}”</strong> to <strong>{targetRecipients.length}</strong> recipient
                    {targetRecipients.length === 1 ? "" : "s"} now?
                  </p>
                  <div className="comm-confirm-actions">
                    <button
                      type="submit"
                      className="admin-button"
                      disabled={busy === "send-live"}
                    >
                      <Send size={13} aria-hidden="true" />
                      {busy === "send-live" ? "Sending…" : "Confirm & send"}
                    </button>
                    <button
                      type="button"
                      className="admin-button admin-button-quiet"
                      onClick={() => setConfirmSend(false)}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="comm-form-actions">
                  <button
                    type="button"
                    className="admin-button admin-button-quiet"
                    disabled={busy !== ""}
                    onClick={() => void sendEmail(true)}
                  >
                    <Mail size={13} aria-hidden="true" />
                    {busy === "send-test" ? "Sending test…" : "Send test to me"}
                  </button>
                  <button
                    type="submit"
                    className="admin-button"
                    disabled={busy !== "" || targetRecipients.length === 0}
                  >
                    <Send size={13} aria-hidden="true" />
                    Send to {targetRecipients.length} user{targetRecipients.length === 1 ? "" : "s"}
                  </button>
                </div>
              )}
            </form>
          ) : (
            <div className="comm-email-preview-stage">
              <div className="comm-email-preview-card">
                <div className="comm-email-preview-top">
                  <img src="/logo-icon.jpg" alt="SellSharp" />
                  <span>sellsharp.ng</span>
                </div>
                <div className="comm-email-preview-body">
                  <h3>{subject.trim() || "Your email subject appears here"}</h3>
                  {(body.trim() || "Write your message in the Write tab to see how it will look in your vendors' inbox.")
                    .split(/\n{2,}/)
                    .map((para, idx) => (
                      <p key={idx}>{para}</p>
                    ))}
                  {ctaLabel.trim() && ctaUrl.trim() && (
                    <span className="comm-email-preview-btn">{ctaLabel.trim()}</span>
                  )}
                </div>
                <div className="comm-email-preview-foot">
                  Sent by the SellSharp team · sellsharp@evprofile.online
                </div>
              </div>
            </div>
          )}
        </section>

        {/* RIGHT: Persistent User Opt-Out Preferences & Selection */}
        <section className="admin-panel comm-users-card">
          <div className="comm-card-head">
            <div>
              <h2>Users &amp; email preferences</h2>
              <p>Tick checkboxes to send only to specific emails, or mark out users to exclude them permanently.</p>
            </div>
          </div>

          <div className="comm-users-controls">
            <div className="comm-search-box">
              <Search size={14} aria-hidden="true" />
              <input
                type="search"
                value={recipientSearch}
                onChange={(e) => setRecipientSearch(e.target.value)}
                placeholder="Search by name, store, or email"
                aria-label="Search email recipients"
              />
            </div>
            <div className="comm-controls-row">
              <div className="comm-filter-pills">
                {(
                  [
                    ["all", "All"],
                    ["included", "Receiving"],
                    ["opted_out", "Marked out"],
                    ["expiring_soon", "Expiring"],
                    ["expired", "Expired"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={recipientFilter === id ? "is-active" : ""}
                    onClick={() => setRecipientFilter(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="comm-select-actions">
                <button type="button" className="comm-link-btn" onClick={selectAllVisible}>
                  Select visible
                </button>
                {selectedIds.length > 0 && (
                  <button type="button" className="comm-link-btn" onClick={clearSelection}>
                    Clear ({selectedIds.length})
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="comm-users-list">
            {filteredList.length === 0 ? (
              <p className="admin-muted comm-empty-list">No users match this filter.</p>
            ) : (
              filteredList.map((r) => {
                const isSelected = selectedIds.includes(r.user_id);
                const toggling = busy === `pref-${r.user_id}`;
                return (
                  <div
                    key={r.user_id}
                    className={`comm-user-row${r.email_opt_out ? " is-opted-out" : ""}${audience === "selected" && isSelected ? " is-selected" : ""}`}
                  >
                    <input
                      type="checkbox"
                      className="comm-user-check"
                      disabled={r.email_opt_out}
                      checked={isSelected && !r.email_opt_out}
                      onChange={() => toggleSelected(r.user_id)}
                      aria-label={`Select ${r.email}`}
                      title={r.email_opt_out ? "Re-enable user to select" : "Select this email to send to"}
                    />
                    <div className="comm-user-info">
                      <div className="comm-user-title">
                        <strong>{r.store_name || r.full_name || "Account"}</strong>
                        {r.store_slug && <span className="comm-slug-tag">/{r.store_slug}</span>}
                        {isExpiringSoon(r) && <span className="admin-status is-warn">Expiring soon</span>}
                        {r.email_opt_out && <span className="admin-status is-danger">Marked out</span>}
                      </div>
                      <small>{r.email}</small>
                    </div>
                    <button
                      type="button"
                      className={`comm-opt-btn${r.email_opt_out ? " is-out" : ""}`}
                      disabled={toggling}
                      onClick={() => void toggleOptOut(r)}
                      title={r.email_opt_out ? "Allow emails to this user" : "Mark out from receiving emails"}
                    >
                      {r.email_opt_out ? (
                        <>
                          <MailX size={13} aria-hidden="true" />
                          <span>{toggling ? "Saving…" : "Marked out"}</span>
                        </>
                      ) : (
                        <>
                          <Check size={13} aria-hidden="true" />
                          <span>{toggling ? "Saving…" : "Receiving"}</span>
                        </>
                      )}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>

      {/* Bottom: Email Activity History */}
      <section className="admin-panel comm-logs-panel">
        <div className="comm-card-head">
          <div>
            <h2>Sent email &amp; reminder history</h2>
            <p>Click any row to view the exact email message and recipients.</p>
          </div>
        </div>
        {logs.length === 0 ? (
          <p className="admin-muted">No emails have been sent yet.</p>
        ) : (
          <div className="admin-table-wrap">
            <table className="admin-table comm-logs-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Type</th>
                  <th>Subject</th>
                  <th>Audience</th>
                  <th>Sent</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {logs.map((log) => (
                  <tr
                    key={log.id}
                    className={selectedLog?.id === log.id ? "is-selected" : ""}
                    onClick={() => setSelectedLog((cur) => (cur?.id === log.id ? null : log))}
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedLog((cur) => (cur?.id === log.id ? null : log));
                      }
                    }}
                  >
                    <td>{formatDate(log.created_at)}</td>
                    <td>
                      <span
                        className={`admin-status ${
                          log.kind === "expiry_reminder"
                            ? "is-warn"
                            : log.kind === "test"
                              ? "is-neutral"
                              : "is-good"
                        }`}
                      >
                        {log.kind === "expiry_reminder"
                          ? "1-day expiry notice"
                          : log.kind === "test"
                            ? "Test"
                            : "Broadcast"}
                      </span>
                    </td>
                    <td>{log.subject}</td>
                    <td>{log.audience.replace(/_/g, " ")}</td>
                    <td>
                      {log.sent_count}/{log.recipient_count}
                      {log.failed_count > 0 ? ` (${log.failed_count} failed)` : ""}
                    </td>
                    <td className="comm-log-view-cell">
                      <span className="comm-link-btn">
                        {selectedLog?.id === log.id ? "Hide" : "View"}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {selectedLog && (
          <div className="comm-log-detail" role="region" aria-label="Sent email details">
            <div className="comm-log-detail-head">
              <div>
                <small>
                  {selectedLog.kind === "expiry_reminder"
                    ? "1-day expiry notice"
                    : selectedLog.kind === "test"
                      ? "Test email"
                      : "Broadcast"}{" "}
                  · {formatDate(selectedLog.created_at)} · Sent {selectedLog.sent_count}/{selectedLog.recipient_count}
                </small>
                <h3>{selectedLog.subject}</h3>
              </div>
              <button
                type="button"
                className="admin-button admin-button-quiet"
                onClick={() => setSelectedLog(null)}
              >
                Close
              </button>
            </div>

            {selectedLog.details?.recipients && selectedLog.details.recipients.length > 0 ? (
              <div className="comm-log-recipients">
                <small>Recipients:</small>
                <div>
                  {selectedLog.details.recipients.map((rec, i) => (
                    <span
                      key={`${rec.email}-${i}`}
                      className={`comm-log-recipient-pill${rec.ok === false ? " is-failed" : ""}`}
                      title={rec.error || undefined}
                    >
                      {rec.email}
                      {rec.store_name ? ` (${rec.store_name})` : ""}
                      {rec.ok === false && rec.error ? ` — ${rec.error}` : ""}
                    </span>
                  ))}
                </div>
              </div>
            ) : selectedLog.details?.to ? (
              <div className="comm-log-recipients">
                <small>Recipient:</small>
                <div>
                  <span className="comm-log-recipient-pill">{selectedLog.details.to}</span>
                </div>
              </div>
            ) : null}

            <div className="comm-email-preview-stage">
              <div className="comm-email-preview-card">
                <div className="comm-email-preview-top">
                  <img src="/logo-icon.jpg" alt="SellSharp" />
                  <span>sellsharp.ng</span>
                </div>
                <div className="comm-email-preview-body">
                  <h3>{selectedLog.subject}</h3>
                  {selectedLog.details?.body ? (
                    selectedLog.details.body
                      .split(/\n{2,}/)
                      .map((para, idx) => <p key={idx}>{para}</p>)
                  ) : (
                    <p className="comm-log-missing-body">
                      Email body was not saved for this older log entry. All newly sent emails save their full message here.
                    </p>
                  )}
                  {selectedLog.details?.cta_label && selectedLog.details?.cta_url && (
                    <span className="comm-email-preview-btn">{selectedLog.details.cta_label}</span>
                  )}
                </div>
                <div className="comm-email-preview-foot">
                  Sent from sellsharp@evprofile.online
                </div>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
