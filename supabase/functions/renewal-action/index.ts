// Botões "Confirmar" e "Cancelar" do email de renovação (sem iniciar sessão; o código do link
// identifica a inscrição). A página /renovacao/:token chama esta função; o email nunca age sozinho,
// porque os antivírus abrem os links automaticamente.
//
// POST { token, action: "view" | "confirm" | "cancel", scope?: "month" | "all" }
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { corsHeaders, jsonResponse } from "../_shared/auth.ts";
import { changeDeadline, describeSchedule, fmtDeadline, loadRegistrationContext } from "../_shared/event-mail.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  const body = await req.json().catch(() => ({}));
  const token = String(body.token ?? "");
  const action = String(body.action ?? "view");
  const scope = body.scope === "all" ? "all" : "month";
  if (!UUID_RE.test(token)) return jsonResponse({ error: "Link inválido ou expirado." }, 404);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  const { data: tok } = await admin.from("event_action_tokens").select("registration_id").eq("token", token).maybeSingle();
  if (!tok) return jsonResponse({ error: "Este link já não é válido. A inscrição pode ter sido cancelada." }, 404);

  const ctx = await loadRegistrationContext(admin, tok.registration_id);
  if (!ctx) return jsonResponse({ error: "Este link já não é válido. A inscrição pode ter sido cancelada." }, 404);

  const deadline = changeDeadline(ctx.parts);
  const canCancel = !!deadline && Date.now() <= deadline.getTime();
  const { data: ev } = await admin.from("events").select("status").eq("id", ctx.event.id).single();

  const summary = {
    event_title: ctx.event.title,
    option_name: ctx.option.name,
    price_eur: ctx.option.price_eur,
    full_name: ctx.reg.full_name,
    parts: ctx.parts.map((p) => ({ name: p.name, schedule: describeSchedule(p), location: p.location, maps_url: p.maps_url })),
    renewal_status: ctx.reg.renewal_status,
    payment_status: ctx.reg.payment_status,
    event_status: ev?.status,
    can_cancel: canCancel,
    cancel_deadline: deadline ? fmtDeadline(deadline) : null,
    auto_renew: ctx.autoRenew,
  };

  if (action === "view") return jsonResponse({ ok: true, summary });

  if (action === "confirm") {
    await admin.from("event_registrations").update({ renewal_status: "confirmed" })
      .eq("id", ctx.reg.id).eq("source", "renewal");
    return jsonResponse({ ok: true, done: "confirmed", summary: { ...summary, renewal_status: "confirmed" } });
  }

  if (action === "cancel") {
    if (!canCancel) {
      return jsonResponse({ error: "Já não é possível cancelar: faltam menos de 3 dias para a primeira sessão. Se precisar, fale connosco." }, 400);
    }
    const { data: sub } = await admin.from("event_subscriptions").select("id")
      .eq("user_id", ctx.reg.user_id).eq("series_id", ctx.event.series_id).maybeSingle();

    const { error: delErr } = await admin.from("event_registrations").delete().eq("id", ctx.reg.id);
    if (delErr) {
      console.error("cancel:", delErr);
      return jsonResponse({ error: "Não foi possível cancelar. Tente novamente." }, 500);
    }
    if (ctx.reg.proof_path) await admin.storage.from("event-proofs").remove([ctx.reg.proof_path]);
    if (sub) {
      await admin.from("event_renewal_log").update({ outcome: "cancelled" })
        .eq("subscription_id", sub.id).eq("event_id", ctx.event.id);
      if (scope === "all") await admin.from("event_subscriptions").update({ active: false }).eq("id", sub.id);
    }
    return jsonResponse({ ok: true, done: scope === "all" ? "cancelled_all" : "cancelled_month" });
  }

  return jsonResponse({ error: "Acção inválida." }, 400);
});
