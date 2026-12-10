// Link "Não quero receber avisos de novos eventos" (sem iniciar sessão; o código identifica a pessoa).
// A página /avisos/:token chama esta função; o email nunca age sozinho (os antivírus abrem os links).
//
// POST { token, action: "view" | "off" | "on" }
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { corsHeaders, jsonResponse } from "../_shared/auth.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  const body = await req.json().catch(() => ({}));
  const token = String(body.token ?? "");
  const action = String(body.action ?? "view");
  if (!UUID_RE.test(token)) return jsonResponse({ error: "Link inválido." }, 404);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const { data: pref } = await admin.from("event_mail_prefs").select("user_id, announcements").eq("token", token).maybeSingle();
  if (!pref) return jsonResponse({ error: "Este link já não é válido." }, 404);

  if (action === "off" || action === "on") {
    const announcements = action === "on";
    await admin.from("event_mail_prefs").update({ announcements, updated_at: new Date().toISOString() }).eq("token", token);
    return jsonResponse({ ok: true, announcements });
  }
  return jsonResponse({ ok: true, announcements: pref.announcements });
});
