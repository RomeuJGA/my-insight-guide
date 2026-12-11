// Acesso à área de eventos (só administradores).
//
// POST { action: "approve" | "reject" | "revoke", user_id }
//  - approve: dá acesso (para sempre, até ser retirado) e envia o email à pessoa, só na primeira vez
//  - reject:  recusa um pedido (sem email)
//  - revoke:  retira o acesso (sem email)
import { corsHeaders, getAuthedUser, isAdmin, jsonResponse } from "../_shared/auth.ts";
import { appUrl, buildAccessApprovedEmail, deliverMail } from "../_shared/event-mail.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  const authed = await getAuthedUser(req);
  if ("error" in authed) return authed.error;
  const { user, admin } = authed;
  if (!(await isAdmin(admin, user.id))) return jsonResponse({ error: "Apenas administradores." }, 403);

  const body = await req.json().catch(() => ({}));
  const action = String(body.action ?? "");
  const userId = String(body.user_id ?? "");
  if (!UUID_RE.test(userId)) return jsonResponse({ error: "Utilizador inválido." }, 400);
  if (!["approve", "reject", "revoke"].includes(action)) return jsonResponse({ error: "Acção inválida." }, 400);

  const { data: target, error: uErr } = await admin.auth.admin.getUserById(userId);
  if (uErr || !target?.user) return jsonResponse({ error: "Utilizador não encontrado." }, 404);
  const meta = (target.user.user_metadata ?? {}) as Record<string, string>;

  const { data: current } = await admin.from("event_access").select("status, full_name").eq("user_id", userId).maybeSingle();
  const name = current?.full_name ?? meta.full_name ?? meta.name ?? null;
  const status = action === "approve" ? "approved" : "rejected";

  const { error } = await admin.from("event_access").upsert({
    user_id: userId,
    status,
    full_name: name,
    email: target.user.email ?? null,
    decided_at: new Date().toISOString(),
  }, { onConflict: "user_id" });
  if (error) {
    console.error("event-access:", error);
    return jsonResponse({ error: "Não foi possível guardar." }, 500);
  }

  let emailSent = false;
  if (action === "approve" && current?.status !== "approved" && target.user.email) {
    const { subject, html } = buildAccessApprovedEmail(name, appUrl());
    emailSent = await deliverMail(admin, { to: target.user.email, subject, html }, {
      kind: "access_approved", priority: 2, user_id: userId,
      expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
    }) !== "failed";
  }
  return jsonResponse({ ok: true, status, email_sent: emailSent });
});
