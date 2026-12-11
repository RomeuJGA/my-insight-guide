// Envia os emails de uma inscrição: confirmação, opção alterada e pagamento confirmado.
//
// POST { type: "registration" | "option_changed" | "payment_confirmed", registration_id }
//  - registration / option_changed: a própria pessoa (ou um administrador)
//  - payment_confirmed: só administradores
//  - registration é enviado uma única vez (confirmation_sent_at); um administrador pode reenviar com resend: true
//  - se o Resend recusar (ex.: limite diário), o email fica na fila e sai mais tarde (resposta queued: true)
//
// Teste (só com o segredo CRON_SECRET no cabeçalho x-cron-secret):
// POST { type: "test", to, kinds: [...] } envia exemplos com os dados do evento publicado mais recente.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { corsHeaders, getAuthedUser, isAdmin, jsonResponse } from "../_shared/auth.ts";
import {
  appUrl, buildEmail, deliverMail, lastEnd, loadPrivateInfo, loadRegistrationContext, MailKind, RegistrationContext, sendMail,
} from "../_shared/event-mail.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  const body = await req.json().catch(() => ({}));
  const type = String(body.type ?? "");

  // ---------- Modo de teste ----------
  if (type === "test") {
    const secret = Deno.env.get("CRON_SECRET");
    if (!secret || req.headers.get("x-cron-secret") !== secret) return jsonResponse({ error: "Não autorizado." }, 401);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
    const to = String(body.to ?? "");
    const kinds = (Array.isArray(body.kinds) ? body.kinds : ["registration"]) as MailKind[];

    // Teste com uma inscrição real (ex.: evento de teste em rascunho): cria o código do link.
    if (body.registration_id) {
      const ctx = await loadRegistrationContext(admin, String(body.registration_id));
      if (!ctx) return jsonResponse({ error: "Inscrição não encontrada." }, 404);
      const { data: tok } = await admin.from("event_action_tokens")
        .upsert({ registration_id: ctx.reg.id }, { onConflict: "registration_id" }).select("token").single();
      const results: Record<string, boolean> = {};
      ctx.access = await loadPrivateInfo(admin, ctx.parts.map((p) => p.id));
      for (const k of kinds) {
        const { subject, html } = buildEmail(k, ctx, appUrl(), tok?.token);
        results[k] = await sendMail(to || ctx.reg.email, `[TESTE] ${subject}`, html);
      }
      return jsonResponse({ ok: true, results });
    }

    const { data: ev } = await admin.from("events").select("id, title, payment_instructions, image_url")
      .eq("status", "published").order("starts_at", { ascending: false }).limit(1).maybeSingle();
    if (!ev) return jsonResponse({ error: "Não há eventos publicados para o exemplo." }, 400);
    const event = { ...ev, series_id: ev.id };
    const { data: option } = await admin.from("event_options").select("id, name, price_eur, pay_on_day")
      .eq("event_id", event.id).order("sort_order").limit(1).single();
    const { data: links } = await admin.from("event_option_parts").select("part_id").eq("option_id", option!.id);
    const { data: parts } = await admin.from("event_parts").select("*")
      .in("id", (links ?? []).map((l: { part_id: string }) => l.part_id)).order("sort_order");

    const ctx: RegistrationContext = {
      reg: {
        id: "teste", event_id: event.id, option_id: option!.id, user_id: "teste", full_name: "Romeu (teste)", email: to,
        payment_status: "unpaid", source: "direct", renewal_status: null, confirmation_sent_at: null, proof_path: null,
      },
      event, option: option!, parts: parts ?? [], autoRenew: true,
    };
    const results: Record<string, boolean> = {};
    for (const k of kinds) {
      const { subject, html } = buildEmail(k, ctx, appUrl(), "exemplo-de-teste");
      results[k] = await sendMail(to, `[TESTE] ${subject}`, html);
    }
    return jsonResponse({ ok: true, results, app_url: appUrl() });
  }

  // ---------- Envio normal ----------
  if (!["registration", "option_changed", "payment_confirmed"].includes(type)) {
    return jsonResponse({ error: "Tipo de email inválido." }, 400);
  }
  const registrationId = String(body.registration_id ?? "");
  if (!registrationId) return jsonResponse({ error: "Falta a inscrição." }, 400);

  const authed = await getAuthedUser(req);
  if ("error" in authed) return authed.error;
  const { user, admin } = authed;
  const userIsAdmin = await isAdmin(admin, user.id);

  const ctx = await loadRegistrationContext(admin, registrationId);
  if (!ctx) return jsonResponse({ error: "Inscrição não encontrada." }, 404);
  if (type === "payment_confirmed" ? !userIsAdmin : ctx.reg.user_id !== user.id && !userIsAdmin) {
    return jsonResponse({ error: "Não autorizado." }, 403);
  }
  const resend = body.resend === true && userIsAdmin;
  if (type === "registration" && ctx.reg.confirmation_sent_at && !resend) {
    return jsonResponse({ ok: true, skipped: "já enviado" });
  }
  // Não deixa o mesmo email duas vezes na fila.
  await admin.from("email_outbox").update({ status: "cancelled", last_error: "substituído" })
    .eq("registration_id", registrationId).eq("kind", type).eq("status", "pending");

  // Inscrição já na véspera (ou no dia): o email leva logo o local e o acesso, em vez do lembrete.
  let dueNow: string[] = [];
  if (type === "registration") {
    const { data: vis } = await admin.rpc("parts_info_visible", { _part_ids: ctx.parts.map((p) => p.id) });
    dueNow = ((vis ?? []) as (string | Record<string, string>)[])
      .map((x) => (typeof x === "string" ? x : x.parts_info_visible));
    ctx.access = await loadPrivateInfo(admin, dueNow);
  }

  const { subject, html } = buildEmail(type as MailKind, ctx, appUrl());
  const result = await deliverMail(admin, { to: ctx.reg.email, subject, html }, {
    kind: type, priority: 1, user_id: ctx.reg.user_id, event_id: ctx.event.id, registration_id: registrationId,
    expires_at: lastEnd(ctx.parts),
  });
  const sent = result === "sent";
  if (sent && type === "registration") {
    await admin.from("event_registrations").update({ confirmation_sent_at: new Date().toISOString() }).eq("id", registrationId);
    if (dueNow.length) {
      await admin.from("event_reminder_log").upsert(
        dueNow.map((part_id) => ({ registration_id: registrationId, part_id })),
        { onConflict: "registration_id,part_id", ignoreDuplicates: true },
      );
    }
  }
  return jsonResponse({ ok: result !== "failed", queued: result === "queued" });
});
