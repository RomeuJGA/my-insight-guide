// Aviso por email de novo evento (só administradores).
//
// POST { event_id, resend?: boolean }
//  - envia a quem tem acesso aos eventos, excepto inscritos, quem tem renovação automática
//    nessa série e quem pediu para não receber avisos
//  - cada evento é avisado uma só vez; resend: true volta a enviar de propósito
//  - os emails vão para a fila (email_outbox) e saem já até ao tecto diário; o resto sai nos dias seguintes
//
// Teste (cabeçalho x-cron-secret): POST { event_id, test_to, variant?: "last_day" } envia só um exemplo a esse endereço.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { corsHeaders, getAuthedUser, isAdmin, jsonResponse } from "../_shared/auth.ts";
import { appUrl, buildAnnouncementEmail, enqueueMails, flushOutbox, loadAnnouncementData, sendMail } from "../_shared/event-mail.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  const body = await req.json().catch(() => ({}));
  const eventId = String(body.event_id ?? "");
  if (!UUID_RE.test(eventId)) return jsonResponse({ error: "Evento inválido." }, 400);
  const url = appUrl();

  // ---------- Teste ----------
  if (body.test_to) {
    const secret = Deno.env.get("CRON_SECRET");
    if (!secret || req.headers.get("x-cron-secret") !== secret) return jsonResponse({ error: "Não autorizado." }, 401);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
    const d = await loadAnnouncementData(admin, eventId);
    if (!d) return jsonResponse({ error: "Evento não encontrado." }, 404);
    const variant = body.variant === "last_day" ? "last_day" : "new";
    const { subject, html } = buildAnnouncementEmail(d, "Romeu", url, `${url}/avisos/exemplo-de-teste`, variant);
    return jsonResponse({ ok: await sendMail(String(body.test_to), `[TESTE] ${subject}`, html) });
  }

  // ---------- Envio real ----------
  const authed = await getAuthedUser(req);
  if ("error" in authed) return authed.error;
  const { user, admin } = authed;
  if (!(await isAdmin(admin, user.id))) return jsonResponse({ error: "Apenas administradores." }, 403);

  const { data: ev } = await admin.from("events").select("id, status, starts_at").eq("id", eventId).maybeSingle();
  if (!ev) return jsonResponse({ error: "Evento não encontrado." }, 404);
  if (ev.status !== "published") return jsonResponse({ error: "O evento tem de estar publicado." }, 400);
  if (new Date(ev.starts_at).getTime() < Date.now()) return jsonResponse({ error: "O evento já começou." }, 400);

  // Reserva o envio (evita enviar duas vezes se o botão for carregado de novo).
  if (body.resend) {
    await admin.from("email_outbox").update({ status: "cancelled", last_error: "reenvio" })
      .eq("event_id", eventId).eq("kind", "announcement").eq("status", "pending");
    await admin.from("event_announcements").upsert({ event_id: eventId, sent_at: new Date().toISOString(), sent_count: 0, sent_by: user.id }, { onConflict: "event_id" });
  } else {
    const { data: claimed } = await admin.from("event_announcements")
      .upsert({ event_id: eventId, sent_by: user.id }, { onConflict: "event_id", ignoreDuplicates: true }).select("event_id");
    if (!claimed?.length) return jsonResponse({ ok: true, skipped: "já avisado" });
  }

  const d = await loadAnnouncementData(admin, eventId);
  const { data: recipients, error } = await admin.rpc("event_announcement_recipients", { _event_id: eventId });
  if (!d || error) {
    console.error("event-announce:", error);
    if (!body.resend) await admin.from("event_announcements").delete().eq("event_id", eventId);
    return jsonResponse({ error: "Não foi possível preparar o aviso." }, 500);
  }

  const expires = d.event.registration_deadline ?? ev.starts_at;
  const items = ((recipients ?? []) as { user_id: string; email: string; full_name: string | null; token: string }[]).map((r) => {
    const unsubscribeUrl = `${url}/avisos/${r.token}`;
    const { subject, html } = buildAnnouncementEmail(d, r.full_name, url, unsubscribeUrl);
    return {
      to: r.email, subject, html, headers: { "List-Unsubscribe": `<${unsubscribeUrl}>` },
      kind: "announcement", priority: 3 as const, user_id: r.user_id, event_id: eventId, expires_at: expires,
    };
  });
  if (!(await enqueueMails(admin, items))) {
    if (!body.resend) await admin.from("event_announcements").delete().eq("event_id", eventId);
    return jsonResponse({ error: "Não foi possível preparar o aviso." }, 500);
  }
  await admin.from("event_announcements").update({ sent_at: new Date().toISOString() }).eq("event_id", eventId);
  // Envia já o que couber no dia (o contador do aviso é actualizado a cada envio).
  const flushed = items.length ? await flushOutbox(admin) : null;
  const { count: waiting } = await admin.from("email_outbox").select("id", { count: "exact", head: true })
    .eq("event_id", eventId).eq("kind", "announcement").in("status", ["pending", "sending"]);
  const { data: a } = await admin.from("event_announcements").select("sent_count").eq("event_id", eventId).maybeSingle();
  return jsonResponse({ ok: true, sent: a?.sent_count ?? 0, waiting: waiting ?? 0, total: items.length, quota: flushed?.quota ?? false });
});
