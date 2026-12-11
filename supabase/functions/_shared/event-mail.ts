// Emails dos eventos: carregar os dados de uma inscrição, montar o HTML e enviar pelo Resend.
import { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

export type MailKind =
  | "registration"
  | "option_changed"
  | "payment_confirmed"
  | "renewed"
  | "renewal_no_seats"
  | "renewal_option_unavailable"
  | "reminder";

type Part = {
  id: string; name: string; starts_at: string; ends_at: string | null; recurrence: string;
  repeat_until: string | null; location: string | null; maps_url: string | null; sort_order: number;
};

export type RegistrationContext = {
  reg: {
    id: string; event_id: string; option_id: string; user_id: string; full_name: string; email: string;
    payment_status: string; source: string; renewal_status: string | null; confirmation_sent_at: string | null;
    proof_path: string | null;
  };
  event: { id: string; title: string; series_id: string; payment_instructions: string | null; image_url: string | null };
  option: { id: string; name: string; price_eur: number | null; pay_on_day: boolean };
  parts: Part[];
  autoRenew: boolean;
  /** Informação reservada (link Zoom, etc.) já visível, por actividade. */
  access?: Record<string, string>;
};

/** Informação reservada das actividades indicadas (só o servidor a lê). */
export async function loadPrivateInfo(admin: SupabaseClient, partIds: string[]): Promise<Record<string, string>> {
  if (!partIds.length) return {};
  const { data } = await admin.from("event_part_private").select("part_id, info").in("part_id", partIds);
  return Object.fromEntries(((data ?? []) as { part_id: string; info: string }[])
    .filter((x) => x.info?.trim()).map((x) => [x.part_id, x.info]));
}

export async function loadRegistrationContext(admin: SupabaseClient, registrationId: string): Promise<RegistrationContext | null> {
  const { data: reg } = await admin.from("event_registrations").select("*").eq("id", registrationId).maybeSingle();
  if (!reg) return null;
  const [{ data: event }, { data: option }, { data: links }] = await Promise.all([
    admin.from("events").select("id, title, series_id, payment_instructions, image_url").eq("id", reg.event_id).single(),
    admin.from("event_options").select("id, name, price_eur, pay_on_day").eq("id", reg.option_id).single(),
    admin.from("event_option_parts").select("part_id").eq("option_id", reg.option_id),
  ]);
  const partIds = (links ?? []).map((l: { part_id: string }) => l.part_id);
  const { data: parts } = partIds.length
    ? await admin.from("event_parts").select("*").in("id", partIds).order("sort_order").order("starts_at")
    : { data: [] };
  const { data: sub } = await admin.from("event_subscriptions").select("active")
    .eq("user_id", reg.user_id).eq("series_id", event!.series_id).maybeSingle();
  return { reg, event: event!, option: option!, parts: (parts ?? []) as Part[], autoRenew: !!sub?.active };
}

// ---------- Datas (hora de Lisboa) ----------

const TZ = "Europe/Lisbon";
const fmt = (iso: string | Date, opts: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("pt-PT", { timeZone: TZ, ...opts }).format(new Date(iso));
const time = (iso: string) => fmt(iso, { hour: "2-digit", minute: "2-digit" });
const WEEKDAYS = ["domingos", "segundas-feiras", "terças-feiras", "quartas-feiras", "quintas-feiras", "sextas-feiras", "sábados"];

function lisbonParts(iso: string) {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" })
    .formatToParts(new Date(iso));
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return { y: +get("year"), m: +get("month"), d: +get("day") };
}

export function describeSchedule(part: Part): string {
  const t = time(part.starts_at) + (part.ends_at ? ` - ${time(part.ends_at)}` : "");
  if (part.recurrence !== "weekly") {
    return `${fmt(part.starts_at, { weekday: "long", day: "numeric", month: "long" })}, ${t}`;
  }
  const { y, m } = lisbonParts(part.starts_at);
  const until = part.repeat_until ? new Date(`${part.repeat_until}T23:59:59Z`) : new Date(Date.UTC(y, m, 0, 23, 59, 59));
  const days: number[] = [];
  for (let d = new Date(part.starts_at); d <= until && days.length < 60; d = new Date(d.getTime() + 7 * 86400000)) {
    days.push(lisbonParts(d.toISOString()).d);
  }
  const weekday = WEEKDAYS[new Date(fmt(part.starts_at, { year: "numeric", month: "2-digit", day: "2-digit" }).split("/").reverse().join("-") + "T12:00:00Z").getUTCDay()];
  return `Às ${weekday}, ${t}: ${days.join(", ")} de ${fmt(part.starts_at, { month: "long" })}`;
}

export function firstStart(parts: Part[]): Date | null {
  if (!parts.length) return null;
  return new Date(Math.min(...parts.map((p) => +new Date(p.starts_at))));
}

export const changeDeadline = (parts: Part[]) => {
  const f = firstStart(parts);
  return f ? new Date(f.getTime() - 3 * 24 * 3600 * 1000) : null; // 3 dias (regra repetida na base de dados)
};

export const fmtDeadline = (d: Date) => fmt(d, { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

const money = (v: number | null) =>
  v === null || v === undefined ? null
    : Number(v) === 0 ? "Gratuito"
      : `${Number(v).toFixed(2).replace(".", ",")} €`;

// ---------- HTML ----------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const nl2br = (s: string) => esc(s).replace(/\n/g, "<br>");

const button = (href: string, label: string, primary = true) =>
  `<a href="${esc(href)}" style="display:inline-block;margin:4px 6px 4px 0;padding:13px 26px;border-radius:999px;font-family:Arial,sans-serif;font-size:15px;font-weight:bold;text-decoration:none;${
    primary ? "background:#1a2e22;color:#ffffff;" : "background:#ffffff;color:#1a2e22;border:1px solid #1a2e22;"
  }">${esc(label)}</a>`;

const DEFAULT_FOOTER = "Recebeu este email porque se inscreveu num evento em";

function layout(appUrl: string, title: string, intro: string, body: string, footer = DEFAULT_FOOTER, footerExtra = "") {
  return `<!DOCTYPE html>
<html lang="pt"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f7f5f0;font-family:Georgia,serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f7f5f0;padding:40px 16px;"><tr><td align="center">
    <table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.06);">
      <tr><td style="background:#1a2e22;padding:28px 40px;text-align:center;">
        <img src="${appUrl}/logo-umavatar.png" alt="Um Ävatar" width="140" style="display:block;margin:0 auto;max-width:140px;" />
      </td></tr>
      <tr><td style="padding:36px 40px 32px;">
        <h1 style="margin:0 0 10px;font-size:25px;font-weight:400;color:#1a1a1a;">${esc(title)}</h1>
        <p style="margin:0 0 26px;font-size:15px;color:#555;line-height:1.6;">${intro}</p>
        ${body}
      </td></tr>
      <tr><td style="padding:20px 40px 28px;border-top:1px solid #eee;font-family:Arial,sans-serif;font-size:12px;color:#999;line-height:1.6;">
        ${esc(footer)} <a href="${appUrl}" style="color:#999;">umavatar.pt</a>.${footerExtra}
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`;
}

function summaryBox(ctx: RegistrationContext) {
  const price = money(ctx.option.price_eur);
  // Mesma data em todas as partes: mostrada uma só vez, por cima.
  const schedules = ctx.parts.map((p) => describeSchedule(p));
  const shared = schedules.length > 1 && schedules.every((s) => s === schedules[0]) ? schedules[0] : null;
  const parts = ctx.parts.map((p, i) => `
    <tr><td style="padding:10px 0;border-top:1px solid #e4dfd3;font-family:Arial,sans-serif;font-size:14px;color:#333;line-height:1.5;">
      <strong>${esc(p.name)}</strong>
      ${shared ? "" : `<br><span style="color:#666;">${esc(schedules[i])}</span>`}
      ${p.location ? `<br><span style="color:#666;">${esc(p.location)}</span>` : ""}
      ${p.maps_url ? ` · <a href="${esc(p.maps_url)}" style="color:#1a2e22;">Ver no mapa</a>` : ""}
    </td></tr>`).join("");
  return `
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0ede6;border-radius:12px;margin-bottom:24px;"><tr><td style="padding:22px 26px;">
    <p style="margin:0 0 4px;font-family:Arial,sans-serif;font-size:12px;letter-spacing:1px;text-transform:uppercase;color:#888;">Evento</p>
    <p style="margin:0 0 14px;font-size:20px;color:#1a1a1a;">${esc(ctx.event.title)}</p>
    <p style="margin:0 0 12px;font-family:Arial,sans-serif;font-size:14px;color:#333;">
      Opção: <strong>${esc(ctx.option.name)}</strong>${price ? ` · <strong>${price}</strong>` : ""}
    </p>
    ${shared ? `<p style="margin:0 0 10px;font-family:Arial,sans-serif;font-size:14px;color:#666;">${esc(shared.charAt(0).toUpperCase() + shared.slice(1))}</p>` : ""}
    <table width="100%" cellpadding="0" cellspacing="0">${parts}</table>
  </td></tr></table>`;
}

/** Texto com links clicáveis. */
const linkify = (s: string) =>
  nl2br(s).replace(/(https?:\/\/[^\s<]+)/g, (u) => `<a href="${u}" style="color:#1a2e22;word-break:break-all;">${u}</a>`);

/** Caixa com o link / informações de acesso de cada actividade (ex.: Zoom). */
function accessBox(ctx: RegistrationContext) {
  const items = ctx.parts.filter((p) => ctx.access?.[p.id]);
  if (!items.length) return "";
  return items.map((p) => `
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#e8f0ea;border-radius:12px;margin-bottom:20px;"><tr><td style="padding:18px 22px;">
    <p style="margin:0 0 6px;font-family:Arial,sans-serif;font-size:12px;letter-spacing:1px;text-transform:uppercase;color:#4a6b55;">Acesso${items.length > 1 ? ` · ${esc(p.name)}` : ""}</p>
    <p style="margin:0;font-family:Arial,sans-serif;font-size:14px;color:#1a1a1a;line-height:1.6;">${linkify(ctx.access![p.id])}</p>
  </td></tr></table>`).join("");
}

function paymentBox(ctx: RegistrationContext) {
  const price = money(ctx.option.price_eur);
  if (ctx.reg.payment_status === "paid" || !price || price === "Gratuito") return "";
  return `
  <h2 style="margin:0 0 8px;font-size:18px;font-weight:400;color:#1a1a1a;">Como pagar</h2>
  <p style="margin:0 0 6px;font-family:Arial,sans-serif;font-size:14px;color:#333;">Valor: <strong>${price}</strong></p>
  ${ctx.event.payment_instructions ? `<p style="margin:0 0 10px;font-family:Arial,sans-serif;font-size:14px;color:#333;line-height:1.6;">${nl2br(ctx.event.payment_instructions)}</p>` : ""}
  <p style="margin:0 0 20px;font-family:Arial,sans-serif;font-size:14px;color:#555;line-height:1.6;">
    ${ctx.option.pay_on_day
      ? "Pode pagar antes e enviar o comprovativo na sua área privada, ou pagar no dia."
      : "Depois de pagar, envie o comprovativo na sua área privada."}
  </p>`;
}

function deadlineNote(ctx: RegistrationContext) {
  const dl = changeDeadline(ctx.parts);
  if (!dl) return "";
  return `<p style="margin:20px 0 0;font-family:Arial,sans-serif;font-size:13px;color:#888;line-height:1.6;">
    Pode mudar de opção ou cancelar até ${esc(fmtDeadline(dl))} (3 dias antes da primeira sessão). Depois disso, se precisar de alterar alguma coisa, fale connosco.
    Na véspera enviamos-lhe um lembrete com o local e, nas sessões online, o link de acesso
    (que também aparece na sua área privada a partir do dia anterior).
  </p>`;
}

export function buildEmail(kind: MailKind, ctx: RegistrationContext, appUrl: string, token?: string) {
  const area = `${appUrl}/eventos`;
  const first = ctx.reg.full_name.split(" ")[0];
  switch (kind) {
    case "registration":
      return {
        subject: `Inscrição confirmada: ${ctx.event.title}`,
        html: layout(appUrl, "Está inscrito!", `Olá ${esc(first)}, obrigado pela sua inscrição. Aqui fica o resumo e a informação para o pagamento.`,
          summaryBox(ctx) + accessBox(ctx) + paymentBox(ctx) +
          button(area, ctx.reg.payment_status === "paid" ? "Ver a minha inscrição" : "Enviar comprovativo") +
          (ctx.autoRenew ? `<p style="margin:18px 0 0;font-family:Arial,sans-serif;font-size:13px;color:#555;">A renovação automática está ligada: no início de cada mês será inscrito no evento seguinte com a mesma opção. Pode desligá-la na sua área privada.</p>` : "") +
          deadlineNote(ctx)),
      };
    case "option_changed":
      return {
        subject: `Opção alterada: ${ctx.event.title}`,
        html: layout(appUrl, "A sua opção foi alterada", `Olá ${esc(first)}, a sua inscrição tem agora esta opção.`,
          summaryBox(ctx) + paymentBox(ctx) + button(area, "Ver a minha inscrição") + deadlineNote(ctx)),
      };
    case "payment_confirmed":
      return {
        subject: `Pagamento confirmado: ${ctx.event.title}`,
        html: layout(appUrl, "Pagamento confirmado", `Olá ${esc(first)}, recebemos o seu pagamento. Está tudo tratado. Até breve!`,
          summaryBox(ctx) + button(area, "Ver a minha inscrição") +
          `<p style="margin:20px 0 0;font-family:Arial,sans-serif;font-size:13px;color:#888;line-height:1.6;">Na véspera enviamos-lhe um lembrete com o local e, nas sessões online, o link de acesso.</p>`),
      };
    case "renewed": {
      const link = `${appUrl}/renovacao/${token}`;
      return {
        subject: `Inscrição renovada: ${ctx.event.title}`,
        html: layout(appUrl, "A sua inscrição foi renovada",
          `Olá ${esc(first)}, como pediu, foi inscrito no evento deste mês com a mesma opção. Confirme a sua presença ou cancele, se este mês não puder.`,
          summaryBox(ctx) +
          `<p style="margin:0 0 22px;">${button(`${link}?accao=confirmar`, "Confirmar")}${button(`${link}?accao=cancelar`, "Cancelar", false)}</p>` +
          paymentBox(ctx) + deadlineNote(ctx) +
          `<p style="margin:12px 0 0;font-family:Arial,sans-serif;font-size:13px;color:#888;line-height:1.6;">Se não fizer nada, a inscrição mantém-se.</p>`),
      };
    }
    case "reminder":
      return {
        subject: `Lembrete: ${ctx.event.title}`,
        html: layout(appUrl, "Até breve!",
          `Olá ${esc(first)}, lembramos a sua inscrição em «${esc(ctx.event.title)}». Aqui tem a data, o local${ctx.access && Object.keys(ctx.access).length ? " e o acesso" : ""}.`,
          summaryBox(ctx) + accessBox(ctx) + paymentBox(ctx) + button(area, "Ver a minha inscrição")),
      };
    case "renewal_no_seats":
    case "renewal_option_unavailable":
      return {
        subject: `Não foi possível renovar a sua inscrição: ${ctx.event.title}`,
        html: layout(appUrl, "Não foi possível renovar",
          `Olá ${esc(first)}, ${kind === "renewal_no_seats"
            ? "a sua opção habitual já não tem vagas este mês"
            : "a sua opção habitual não está disponível este mês"}. Pode escolher outra opção na sua área privada.`,
          button(area, "Ver eventos")),
      };
  }
}

export async function sendMail(to: string, subject: string, html: string): Promise<boolean> {
  const key = Deno.env.get("RESEND_API_KEY");
  if (!key) {
    console.error("RESEND_API_KEY em falta");
    return false;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: "Um Ävatar <noreply@umavatar.pt>", to: [to], subject, html }),
  });
  if (!res.ok) {
    console.error("Resend:", res.status, await res.text());
    return false;
  }
  return true;
}

/** Endereço do site para os links do email. APP_URL está guardado como "//www.umavatar.pt"
 *  (sem protocolo), o que não funciona em emails: acrescenta sempre https://. */
export const appUrl = () => {
  let u = (Deno.env.get("APP_URL") ?? "").trim() || "https://www.umavatar.pt";
  if (u.startsWith("//")) u = `https:${u}`;
  else if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  return u.replace(/\/+$/, "");
};

/** Email enviado quando o administrador dá acesso à área de eventos. */
export function buildAccessApprovedEmail(name: string | null, appUrl: string) {
  const first = (name ?? "").trim().split(/\s+/)[0];
  const subject = "O seu acesso aos eventos do Um Ävatar foi aprovado";
  const html = layout(
    appUrl,
    "Acesso aprovado",
    `${first ? `Olá ${esc(first)}, o` : "O"} seu acesso à área de eventos do Um Ävatar foi aprovado. Já pode ver os próximos eventos e inscrever-se.`,
    `<p style="margin:0 0 8px;">${button(`${appUrl}/eventos`, "Ver os eventos")}</p>
     <p style="margin:18px 0 0;font-family:Arial,sans-serif;font-size:13px;color:#888;line-height:1.6;">Entre com o mesmo email com que criou a sua conta.</p>`,
    "Recebeu este email porque tem uma conta em",
  );
  return { subject, html };
}

// ---------- Aviso de novo evento ----------

export type AnnouncementData = {
  event: { id: string; title: string; description: string | null; image_url: string | null; registration_deadline: string | null };
  parts: Part[];
  options: { name: string; price_eur: number | null }[];
};

/** Carrega o evento, as actividades e as opções activas para o aviso. */
export async function loadAnnouncementData(admin: SupabaseClient, eventId: string): Promise<AnnouncementData | null> {
  const { data: event } = await admin.from("events").select("id, title, description, image_url, status, starts_at, registration_deadline")
    .eq("id", eventId).maybeSingle();
  if (!event) return null;
  const [{ data: parts }, { data: options }] = await Promise.all([
    admin.from("event_parts").select("*").eq("event_id", eventId).order("sort_order").order("starts_at"),
    admin.from("event_options").select("name, price_eur").eq("event_id", eventId).eq("active", true).order("sort_order"),
  ]);
  return { event, parts: (parts ?? []) as Part[], options: options ?? [] };
}

/** "hoje", "amanhã" ou "a 1 de janeiro" (hora de Lisboa). */
function dayWord(iso: string) {
  const key = (d: Date) => fmt(d, { year: "numeric", month: "2-digit", day: "2-digit" });
  const d = new Date(iso);
  if (key(d) === key(new Date())) return "hoje";
  if (key(d) === key(new Date(Date.now() + 86400000))) return "amanhã";
  return `a ${fmt(d, { day: "numeric", month: "long" })}`;
}

/** Email "novo evento disponível" (ou "último dia para se inscrever") para uma pessoa. */
export function buildAnnouncementEmail(
  d: AnnouncementData, name: string | null, appUrl: string, unsubscribeUrl: string, variant: "new" | "last_day" = "new",
) {
  const first = (name ?? "").trim().split(/\s+/)[0];
  const desc = (d.event.description ?? "").trim();
  const short = desc.length > 420 ? `${desc.slice(0, 420).replace(/\s+\S*$/, "")}...` : desc;

  const schedules = d.parts.map((p) => describeSchedule(p));
  const shared = schedules.length > 1 && schedules.every((s) => s === schedules[0]) ? schedules[0] : null;
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const multi = d.parts.length > 1;
  const partsHtml = d.parts.map((p, i) => `
    <tr><td style="padding:8px 0;${multi ? "border-top:1px solid #e4dfd3;" : ""}font-family:Arial,sans-serif;font-size:14px;color:#333;line-height:1.5;">
      ${multi ? `<strong>${esc(p.name)}</strong><br>` : ""}
      ${shared ? "" : `<span style="color:#555;">${esc(cap(schedules[i]))}</span>`}
      ${p.location ? `${shared ? "" : "<br>"}<span style="color:#666;">${esc(p.location)}</span>` : ""}
    </td></tr>`).join("");
  const optionsHtml = d.options.length > 1 || (d.options[0] && money(d.options[0].price_eur))
    ? `<p style="margin:18px 0 8px;font-family:Arial,sans-serif;font-size:12px;letter-spacing:1px;text-transform:uppercase;color:#888;">${d.options.length > 1 ? "Opções" : "Valor"}</p>
       <table width="100%" cellpadding="0" cellspacing="0">${d.options.map((o) => `
         <tr><td style="padding:4px 0;font-family:Arial,sans-serif;font-size:14px;color:#333;">${d.options.length > 1 ? esc(o.name) : "Inscrição"}</td>
             <td align="right" style="padding:4px 0;font-family:Arial,sans-serif;font-size:14px;color:#1a1a1a;white-space:nowrap;"><strong>${money(o.price_eur) ?? ""}</strong></td></tr>`).join("")}
       </table>`
    : "";

  const box = `
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0ede6;border-radius:12px;margin-bottom:24px;"><tr><td style="padding:22px 26px;">
    <p style="margin:0 0 12px;font-size:20px;color:#1a1a1a;">${esc(d.event.title)}</p>
    ${shared ? `<p style="margin:0 0 6px;font-family:Arial,sans-serif;font-size:14px;color:#555;">${esc(cap(shared))}</p>` : ""}
    <table width="100%" cellpadding="0" cellspacing="0">${partsHtml}</table>
    ${d.event.registration_deadline
      ? `<p style="margin:14px 0 0;font-family:Arial,sans-serif;font-size:14px;color:#1a2e22;"><strong>Inscrições até ${esc(fmt(d.event.registration_deadline, { day: "numeric", month: "long" }))}, às ${esc(time(d.event.registration_deadline))}</strong></p>`
      : ""}
    ${optionsHtml}
  </td></tr></table>`;

  const image = d.event.image_url
    ? `<img src="${esc(d.event.image_url)}" alt="" width="480" style="display:block;width:100%;max-width:480px;height:auto;border-radius:12px;margin:0 0 22px;" />`
    : "";
  const about = short
    ? `<p style="margin:0 0 22px;font-family:Arial,sans-serif;font-size:14px;color:#444;line-height:1.7;">${nl2br(short)}</p>`
    : "";

  const lastDay = variant === "last_day";
  const dl = d.event.registration_deadline;
  const when = dl
    ? `${dayWord(dl)}, às ${time(dl)}`
    : "";
  const subject = lastDay ? `Último dia para se inscrever: ${d.event.title}` : `Novo evento: ${d.event.title}`;
  const html = layout(
    appUrl,
    lastDay ? "Ainda vai a tempo" : "Novo evento disponível",
    lastDay
      ? `${first ? `Olá ${esc(first)}, as` : "As"} inscrições em «${esc(d.event.title)}» terminam ${esc(when)}. Reparámos que ainda não está inscrito. Se tiver interesse em participar, ainda vai a tempo.`
      : `${first ? `Olá ${esc(first)}, já` : "Já"} pode inscrever-se em «${esc(d.event.title)}».`,
    (lastDay ? "" : image + about) + box + `<p style="margin:0;">${button(`${appUrl}/eventos`, lastDay ? "Inscrever-me" : "Ver e inscrever-me")}</p>`,
    "Recebeu este email porque tem acesso aos eventos em",
    `<br><a href="${esc(unsubscribeUrl)}" style="color:#999;">Não quero receber avisos de novos eventos</a>`,
  );
  return { subject, html };
}

/** Envia vários emails de uma vez (Resend, até 100 por pedido). Devolve quantos foram aceites. */
export async function sendMailBatch(items: { to: string; subject: string; html: string; unsubscribeUrl?: string }[]): Promise<number> {
  const key = Deno.env.get("RESEND_API_KEY");
  if (!key) {
    console.error("RESEND_API_KEY em falta");
    return 0;
  }
  let ok = 0;
  for (let i = 0; i < items.length; i += 100) {
    const chunk = items.slice(i, i + 100);
    const res = await fetch("https://api.resend.com/emails/batch", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(chunk.map((m) => ({
        from: "Um Ävatar <noreply@umavatar.pt>",
        to: [m.to],
        subject: m.subject,
        html: m.html,
        ...(m.unsubscribeUrl ? { headers: { "List-Unsubscribe": `<${m.unsubscribeUrl}>` } } : {}),
      }))),
    });
    if (res.ok) ok += chunk.length;
    else console.error("Resend batch:", res.status, await res.text());
  }
  return ok;
}
