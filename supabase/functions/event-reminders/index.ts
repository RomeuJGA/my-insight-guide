// Lembrete na véspera (pg_cron de hora a hora, com o cabeçalho x-cron-secret).
// Uma inscrição recebe um email com as actividades que começam no dia seguinte,
// com o local e o link / informações de acesso. Cada actividade só é lembrada uma vez.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { corsHeaders, jsonResponse } from "../_shared/auth.ts";
import {
  appUrl, buildAnnouncementEmail, buildEmail, loadAnnouncementData, loadPrivateInfo, loadRegistrationContext, sendMail, sendMailBatch,
} from "../_shared/event-mail.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
  const secret = Deno.env.get("CRON_SECRET");
  if (!secret || req.headers.get("x-cron-secret") !== secret) return jsonResponse({ error: "Não autorizado." }, 401);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  const { data, error } = await admin.rpc("due_event_reminders");
  if (error) {
    console.error("due_event_reminders:", error);
    return jsonResponse({ error: "Erro ao procurar lembretes." }, 500);
  }

  const byReg: Record<string, string[]> = {};
  for (const r of (data ?? []) as { registration_id: string; part_id: string }[]) {
    (byReg[r.registration_id] ??= []).push(r.part_id);
  }

  let sent = 0, failed = 0;
  for (const [regId, partIds] of Object.entries(byReg)) {
    const ctx = await loadRegistrationContext(admin, regId);
    if (!ctx) continue;
    ctx.parts = ctx.parts.filter((p) => partIds.includes(p.id));
    ctx.access = await loadPrivateInfo(admin, partIds);
    const { subject, html } = buildEmail("reminder", ctx, appUrl());
    if (await sendMail(ctx.reg.email, subject, html)) {
      sent++;
      await admin.from("event_reminder_log").upsert(
        partIds.map((part_id) => ({ registration_id: regId, part_id })),
        { onConflict: "registration_id,part_id", ignoreDuplicates: true },
      );
    } else {
      failed++;
    }
  }

  // ---------- Último dia de inscrição ----------
  // Quem se inscreveu em eventos dos 3 meses anteriores e ainda não está inscrito recebe um lembrete.
  const lastDay: Record<string, number> = {};
  const { data: due } = await admin.rpc("due_deadline_reminder_events");
  const url = appUrl();
  for (const row of (due ?? []) as (string | Record<string, string>)[]) {
    const eventId = typeof row === "string" ? row : Object.values(row)[0];
    // Reserva o envio antes de enviar (evita repetir se a tarefa correr duas vezes).
    const { data: claimed } = await admin.from("event_deadline_reminders")
      .upsert({ event_id: eventId }, { onConflict: "event_id", ignoreDuplicates: true }).select("event_id");
    if (!claimed?.length) continue;
    const d = await loadAnnouncementData(admin, eventId);
    const { data: recipients } = await admin.rpc("deadline_reminder_recipients", { _event_id: eventId });
    if (!d) continue;
    const items = ((recipients ?? []) as { email: string; full_name: string | null; token: string }[]).map((r) => {
      const unsubscribeUrl = `${url}/avisos/${r.token}`;
      const { subject, html } = buildAnnouncementEmail(d, r.full_name, url, unsubscribeUrl, "last_day");
      return { to: r.email, subject, html, unsubscribeUrl };
    });
    const n = items.length ? await sendMailBatch(items) : 0;
    await admin.from("event_deadline_reminders").update({ sent_count: n, sent_at: new Date().toISOString() }).eq("event_id", eventId);
    lastDay[eventId] = n;
  }

  console.log("event-reminders:", JSON.stringify({ sent, failed, lastDay }));
  return jsonResponse({ ok: true, sent, failed, last_day: lastDay });
});
