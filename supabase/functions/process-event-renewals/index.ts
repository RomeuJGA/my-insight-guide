// Renovação automática mensal. Corre todos os dias (pg_cron, com o cabeçalho x-cron-secret)
// e também quando o administrador publica um evento. Inscreve quem tem a renovação ligada no
// evento do mês da série e envia o email com os botões Confirmar / Cancelar.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { corsHeaders, getAuthedUser, isAdmin, jsonResponse } from "../_shared/auth.ts";
import { appUrl, buildEmail, loadRegistrationContext, deliverMail, lastEnd } from "../_shared/event-mail.ts";

type Row = { outcome: string; subscription_id: string; event_id: string; registration_id: string | null };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  // Autorizado: agendamento (segredo) ou administrador com sessão.
  const secret = Deno.env.get("CRON_SECRET");
  const fromCron = !!secret && req.headers.get("x-cron-secret") === secret;
  if (!fromCron) {
    const authed = await getAuthedUser(req);
    if ("error" in authed) return authed.error;
    if (!(await isAdmin(authed.admin, authed.user.id))) return jsonResponse({ error: "Apenas administradores." }, 403);
  }

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  const { data, error } = await admin.rpc("process_event_renewals");
  if (error) {
    console.error("process_event_renewals:", error);
    return jsonResponse({ error: "Erro ao processar renovações." }, 500);
  }

  const rows = (data ?? []) as Row[];
  const summary: Record<string, number> = {};
  for (const r of rows) {
    summary[r.outcome] = (summary[r.outcome] ?? 0) + 1;
    if (r.outcome === "closed") continue;

    const { data: sub } = await admin.from("event_subscriptions").select("*").eq("id", r.subscription_id).single();
    if (!sub) continue;

    let sent = false;
    if (r.outcome === "renewed" && r.registration_id) {
      const { data: tok } = await admin.from("event_action_tokens")
        .upsert({ registration_id: r.registration_id }, { onConflict: "registration_id" })
        .select("token").single();
      const ctx = await loadRegistrationContext(admin, r.registration_id);
      if (ctx && tok) {
        const { subject, html } = buildEmail("renewed", ctx, appUrl(), tok.token);
        sent = await deliverMail(admin, { to: ctx.reg.email, subject, html }, {
          kind: "renewed", priority: 1, user_id: sub.user_id, event_id: r.event_id, registration_id: r.registration_id,
          subscription_id: r.subscription_id, expires_at: lastEnd(ctx.parts),
        }) === "sent";
      }
    } else {
      // Sem vagas ou opção indisponível: avisa a pessoa com os dados do evento novo.
      const { data: event } = await admin.from("events").select("id, title, series_id, payment_instructions, image_url")
        .eq("id", r.event_id).single();
      if (event) {
        const ctx = {
          reg: {
            id: "", event_id: event.id, option_id: "", user_id: sub.user_id, full_name: sub.full_name, email: sub.email,
            payment_status: "unpaid", source: "renewal", renewal_status: null, confirmation_sent_at: null, proof_path: null,
          },
          event, option: { id: "", name: "", price_eur: null, pay_on_day: false }, parts: [], autoRenew: true,
        };
        const kind = r.outcome === "no_seats" ? "renewal_no_seats" : "renewal_option_unavailable";
        const { subject, html } = buildEmail(kind, ctx, appUrl());
        sent = await deliverMail(admin, { to: sub.email, subject, html }, {
          kind, priority: 1, user_id: sub.user_id, event_id: event.id, subscription_id: r.subscription_id,
        }) === "sent";
      }
    }
    if (sent) {
      await admin.from("event_renewal_log").update({ email_sent_at: new Date().toISOString() })
        .eq("subscription_id", r.subscription_id).eq("event_id", r.event_id);
    }
  }

  console.log("process-event-renewals:", JSON.stringify(summary));
  return jsonResponse({ ok: true, summary });
});
