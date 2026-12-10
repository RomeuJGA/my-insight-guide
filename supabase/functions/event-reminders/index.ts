// Lembrete na véspera (pg_cron de hora a hora, com o cabeçalho x-cron-secret).
// Uma inscrição recebe um email com as actividades que começam no dia seguinte,
// com o local e o link / informações de acesso. Cada actividade só é lembrada uma vez.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { corsHeaders, jsonResponse } from "../_shared/auth.ts";
import { appUrl, buildEmail, loadPrivateInfo, loadRegistrationContext, sendMail } from "../_shared/event-mail.ts";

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

  console.log("event-reminders:", JSON.stringify({ sent, failed }));
  return jsonResponse({ ok: true, sent, failed });
});
