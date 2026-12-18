// POST /functions/v1/check-slug  { slug }  →  { slug, available, reason? }
import { clientIp, HttpError, readJsonObject } from "../_shared/http.ts";
import { adminClient, enforceRateLimit, requireUser, route } from "../_shared/runtime.ts";
import { normaliseSlug, slugFormatProblem } from "../_shared/validation.ts";

Deno.serve(
  route(["POST"], async (req) => {
    const user = await requireUser(req);
    await Promise.all([
      enforceRateLimit(`check_slug:user:${user.id}`, 40, 60, "Too many username checks. Please wait a moment."),
      enforceRateLimit(`check_slug:ip:${clientIp(req)}`, 60, 60, "Too many username checks. Please wait a moment."),
    ]);
    const body = await readJsonObject(req);
    const slug = normaliseSlug(body.slug);

    const format = slugFormatProblem(slug);
    if (format) return { slug, available: false, reason: format };

    const db = adminClient();
    const { data: problem, error } = await db.rpc("slug_problem", { p_slug: slug });
    if (error) throw new HttpError(500, "internal_error", error.message);
    if (problem) return { slug, available: false, reason: problem as string };

    const { data: taken, error: takenError } = await db.from("stores").select("id").eq("slug", slug).maybeSingle();
    if (takenError) throw new HttpError(500, "internal_error", takenError.message);
    return taken ? { slug, available: false, reason: "taken" } : { slug, available: true };
  }),
);
