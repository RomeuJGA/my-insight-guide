// Limpeza automática (RGPD): apaga as inscrições e os comprovativos de pagamento
// de eventos que terminaram há mais de 6 meses. Os eventos em si ficam (não têm
// dados pessoais e servem para duplicar).
//
// Chamada todos os dias pelo pg_cron (ver migração 20261210140000_schedule_event_jobs.sql), com o cabeçalho x-cron-secret.
// É idempotente e só faz o que a Política de Privacidade promete, por isso não faz
// mal se for chamada mais vezes.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { jsonResponse } from "../_shared/auth.ts";

const RETENTION_MONTHS = 6;
const BATCH = 100;

Deno.serve(async (req) => {
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
  const secret = Deno.env.get("CRON_SECRET");
  if (!secret || req.headers.get("x-cron-secret") !== secret) return jsonResponse({ error: "Não autorizado." }, 401);

  const admin = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - RETENTION_MONTHS);

  // Eventos que terminaram antes do limite (usa o início quando não há hora de fim).
  const { data: events, error: evErr } = await admin
    .from("events")
    .select("id, starts_at, ends_at")
    .lt("starts_at", cutoff.toISOString());
  if (evErr) {
    console.error("events:", evErr);
    return jsonResponse({ error: "Erro ao ler eventos." }, 500);
  }
  const oldIds = (events ?? [])
    .filter((e) => new Date(e.ends_at ?? e.starts_at) < cutoff)
    .map((e) => e.id as string);

  let registrations = 0;
  let files = 0;

  for (let i = 0; i < oldIds.length; i += BATCH) {
    const ids = oldIds.slice(i, i + BATCH);
    const { data: regs, error: regErr } = await admin
      .from("event_registrations")
      .select("id, proof_path")
      .in("event_id", ids);
    if (regErr) {
      console.error("registrations:", regErr);
      return jsonResponse({ error: "Erro ao ler inscrições." }, 500);
    }
    if (!regs?.length) continue;

    // Primeiro os ficheiros: se falhar, as inscrições ficam e tenta-se no dia seguinte.
    const paths = regs.map((r) => r.proof_path).filter((p): p is string => !!p);
    for (let j = 0; j < paths.length; j += BATCH) {
      const chunk = paths.slice(j, j + BATCH);
      const { error: rmErr } = await admin.storage.from("event-proofs").remove(chunk);
      if (rmErr) {
        console.error("storage remove:", rmErr);
        return jsonResponse({ error: "Erro ao apagar comprovativos." }, 500);
      }
      files += chunk.length;
    }

    const { error: delErr } = await admin
      .from("event_registrations")
      .delete()
      .in("id", regs.map((r) => r.id));
    if (delErr) {
      console.error("delete registrations:", delErr);
      return jsonResponse({ error: "Erro ao apagar inscrições." }, 500);
    }
    registrations += regs.length;
  }

  console.log(`cleanup-event-data: ${registrations} inscrições e ${files} comprovativos apagados (antes de ${cutoff.toISOString()})`);
  return jsonResponse({ ok: true, cutoff: cutoff.toISOString(), registrations, files });
});
