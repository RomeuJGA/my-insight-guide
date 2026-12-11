import { supabase } from "@/integrations/supabase/client";

export type EventStatus = "draft" | "published" | "cancelled";
export type PaymentStatus = "unpaid" | "proof_submitted" | "paid" | "proof_rejected";
export type Recurrence = "none" | "weekly";

export type EventItem = {
  id: string;
  series_id: string; // eventos mensais da mesma série (o duplicado herda)
  title: string;
  description: string;
  starts_at: string; // primeira sessão do evento
  payment_instructions: string | null;
  registration_deadline: string | null;
  image_url: string | null;
  status: EventStatus;
};

/** Parte do evento: uma actividade com data, local, vagas e link reservado. */
export type EventPart = {
  id: string;
  event_id: string;
  name: string;
  starts_at: string;
  ends_at: string | null;
  recurrence: Recurrence;
  repeat_until: string | null; // AAAA-MM-DD
  location: string | null;
  maps_url: string | null;
  capacity: number | null;
  sort_order: number;
};

/** Tipo de inscrição: o que a pessoa escolhe, com preço e partes incluídas. */
export type EventOption = {
  id: string;
  event_id: string;
  series_key: string; // a "mesma" opção de mês para mês
  name: string;
  description: string | null;
  price_eur: number | null;
  pay_on_day: boolean;
  active: boolean;
  sort_order: number;
  part_ids: string[];
  /** Preço especial: só para quem está inscrito no evento desta série no mesmo mês. */
  requires_series_id: string | null;
};

export type Registration = {
  id: string;
  event_id: string;
  option_id: string;
  /** Vazio quando o administrador inscreveu alguém sem conta no site. */
  user_id: string | null;
  full_name: string;
  email: string;
  phone: string;
  notes: string | null;
  payment_status: PaymentStatus;
  proof_path: string | null;
  proof_uploaded_at: string | null;
  rejection_reason: string | null;
  source: "direct" | "renewal" | "admin";
  renewal_status: "pending" | "confirmed" | null;
  confirmation_sent_at: string | null;
  created_at: string;
};

export type Subscription = {
  id: string;
  user_id: string;
  series_id: string;
  option_series_key: string;
  full_name: string;
  email: string;
  active: boolean;
};

/** Envia um email de inscrição pelo servidor. Não bloqueia a interface se falhar. */
/** Envia um email de inscrição. "queued": o Resend recusou (ex.: limite diário) e sai mais tarde.
 *  resend: só administradores, volta a enviar a confirmação. */
export async function sendEventEmail(
  type: "registration" | "option_changed" | "payment_confirmed", registrationId: string, resend = false,
): Promise<"sent" | "queued" | "failed"> {
  try {
    const { data, error } = await supabase.functions.invoke("event-email", {
      body: { type, registration_id: registrationId, ...(resend ? { resend: true } : {}) },
    });
    if (error || !data?.ok) return "failed";
    return data.queued ? "queued" : "sent";
  } catch {
    return "failed";
  }
}

/** Corre as renovações automáticas (o servidor só inscreve em eventos cujo mês já começou). */
export async function runRenewals(): Promise<Record<string, number> | null> {
  try {
    const { data, error } = await supabase.functions.invoke("process-event-renewals", { body: {} });
    return error ? null : (data?.summary ?? {});
  } catch {
    return null;
  }
}

export type EventsData = {
  events: EventItem[];
  parts: EventPart[];
  options: EventOption[];
  seats: Record<string, number>; // part_id -> lugares ocupados
  hasInfo: Record<string, boolean>; // part_id -> tem informação reservada
  qualified: Set<string>; // opções de preço especial a que a pessoa tem direito
};

/** Carrega eventos, partes, opções e lugares ocupados (as regras de acesso filtram o que cada um vê). */
export async function loadEventsData(): Promise<EventsData> {
  const [ev, pt, op, st, ql] = await Promise.all([
    supabase.from("events" as never).select("*").order("starts_at", { ascending: true }),
    supabase.from("event_parts" as never).select("*").order("sort_order").order("starts_at"),
    supabase.from("event_options" as never).select("*, event_option_parts(part_id)").order("sort_order"),
    supabase.rpc("event_part_seats" as never),
    supabase.rpc("my_qualified_options" as never),
  ]);
  const err = ev.error || pt.error || op.error || st.error;
  if (err) throw err;

  type RawOption = Omit<EventOption, "part_ids"> & { event_option_parts: { part_id: string }[] };
  const seats: Record<string, number> = {};
  const hasInfo: Record<string, boolean> = {};
  for (const row of (st.data ?? []) as unknown as { part_id: string; taken: number; has_info: boolean }[]) {
    seats[row.part_id] = row.taken;
    hasInfo[row.part_id] = row.has_info;
  }

  return {
    events: (ev.data ?? []) as unknown as EventItem[],
    parts: (pt.data ?? []) as unknown as EventPart[],
    options: ((op.data ?? []) as unknown as RawOption[]).map(({ event_option_parts, ...o }) => ({
      ...o,
      part_ids: (event_option_parts ?? []).map((x) => x.part_id),
    })),
    seats,
    hasInfo,
    // Sem sessão (ou erro) fica vazio: as opções de preço especial não aparecem.
    qualified: new Set(
      ((ql.data ?? []) as unknown as (string | Record<string, string>)[])
        .map((x) => (typeof x === "string" ? x : x?.my_qualified_options))
        .filter(Boolean),
    ),
  };
}

/** Mês (hora de Lisboa) de uma data, no formato AAAA-MM. */
export const lisbonMonth = (iso: string) =>
  new Date(iso).toLocaleDateString("en-CA", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit" });

/**
 * Opções que a pessoa pode escolher: as de preço especial só para quem tem direito; quem tem direito
 * deixa de ver a opção normal com as mesmas partes (vê só a mais barata).
 */
export function visibleOptions(opts: EventOption[], qualified: Set<string>): EventOption[] {
  const allowed = opts.filter((o) => !o.requires_series_id || qualified.has(o.id));
  const key = (o: EventOption) => [...o.part_ids].sort().join(",");
  const special = new Set(allowed.filter((o) => o.requires_series_id).map(key));
  return allowed.filter((o) => o.requires_series_id || !special.has(key(o)));
}

// ---------- Etiquetas ----------

export const PAYMENT_LABELS: Record<PaymentStatus, string> = {
  unpaid: "Por pagar",
  proof_submitted: "Comprovativo enviado",
  paid: "Pago",
  proof_rejected: "Comprovativo recusado",
};

export const PAYMENT_CLASSES: Record<PaymentStatus, string> = {
  unpaid: "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300",
  proof_submitted: "bg-primary/10 text-primary",
  paid: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
  proof_rejected: "bg-destructive/10 text-destructive",
};

export const REGISTERED_BADGE = "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400";

// ---------- Datas ----------

const pad = (n: number) => String(n).padStart(2, "0");
export const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const localTime = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
/** ISO -> valor de <input type="datetime-local"> (hora local); vazio se não houver data. */
export const toLocalInputSafe = (iso: string | null) => (iso ? `${localDate(new Date(iso))}T${localTime(new Date(iso))}` : "");

export const fmtDateTime = (iso: string) =>
  new Date(iso).toLocaleString("pt-PT", {
    weekday: "long", day: "numeric", month: "long", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });

export const fmtShort = (iso: string) =>
  new Date(iso).toLocaleString("pt-PT", { dateStyle: "short", timeStyle: "short" });

/** Prazo de inscrição do evento, para mostrar ao cliente (null se não houver prazo). */
export function deadlineLabel(ev: Pick<EventItem, "registration_deadline">): { closed: boolean; text: string } | null {
  if (!ev.registration_deadline) return null;
  const d = new Date(ev.registration_deadline);
  if (Date.now() >= d.getTime()) return { closed: true, text: "Inscrições encerradas" };
  const day = d.toLocaleDateString("pt-PT", { timeZone: "Europe/Lisbon", day: "numeric", month: "long" });
  const time = d.toLocaleTimeString("pt-PT", { timeZone: "Europe/Lisbon", hour: "2-digit", minute: "2-digit" });
  return { closed: false, text: `Inscrições até ${day}, às ${time}` };
}

export const fmtDay = (d: Date) => d.toLocaleDateString("pt-PT", { day: "numeric", month: "long" });
export const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" });

export const WEEKDAYS_PLURAL = ["domingos", "segundas-feiras", "terças-feiras", "quartas-feiras", "quintas-feiras", "sextas-feiras", "sábados"];

/** Último dia do mês da data (AAAA-MM-DD). */
export const endOfMonth = (iso: string) => {
  const d = new Date(iso);
  return localDate(new Date(d.getFullYear(), d.getMonth() + 1, 0));
};

/** Todas as sessões de uma parte (uma, ou uma por semana até repeat_until / fim do mês). */
export function partSessions(part: Pick<EventPart, "starts_at" | "recurrence" | "repeat_until">): Date[] {
  const first = new Date(part.starts_at);
  if (part.recurrence !== "weekly") return [first];
  const until = new Date(`${part.repeat_until ?? endOfMonth(part.starts_at)}T23:59:59`);
  const out: Date[] = [];
  for (let d = new Date(first); d <= until && out.length < 60; d.setDate(d.getDate() + 7)) out.push(new Date(d));
  return out;
}

/** Texto curto com as datas de uma parte. */
export function describePartSchedule(part: EventPart): string {
  const time = fmtTime(part.starts_at) + (part.ends_at ? ` - ${fmtTime(part.ends_at)}` : "");
  if (part.recurrence !== "weekly") {
    const d = new Date(part.starts_at).toLocaleDateString("pt-PT", { weekday: "long", day: "numeric", month: "long" });
    return `${d}, ${time}`;
  }
  const sessions = partSessions(part);
  const wd = WEEKDAYS_PLURAL[new Date(part.starts_at).getDay()];
  const month = sessions[0].toLocaleDateString("pt-PT", { month: "long" });
  const sameMonth = sessions.every((s) => s.getMonth() === sessions[0].getMonth());
  const days = sameMonth
    ? `${sessions.map((s) => s.getDate()).join(", ")} de ${month}`
    : sessions.map(fmtDay).join(", ");
  return `Às ${wd}, ${time}: ${days}`;
}

/** Se todas as partes (2 ou mais) têm o mesmo horário, devolve-o, para o mostrar uma só vez. */
export function sharedSchedule(parts: EventPart[]): string | null {
  if (parts.length < 2) return null;
  const first = describePartSchedule(parts[0]);
  return parts.every((p) => describePartSchedule(p) === first) ? first : null;
}

/** 00:00 do dia anterior à primeira sessão: quando o link reservado fica visível. */
export function linkAvailableFrom(part: Pick<EventPart, "starts_at">): Date {
  const d = new Date(part.starts_at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 0, 0, 0);
}

export function optionParts(option: EventOption, partsById: Record<string, EventPart>): EventPart[] {
  return option.part_ids
    .map((id) => partsById[id])
    .filter(Boolean)
    .sort((a, b) => a.sort_order - b.sort_order || +new Date(a.starts_at) - +new Date(b.starts_at));
}

export function optionFirstStart(option: EventOption, partsById: Record<string, EventPart>): Date | null {
  const times = optionParts(option, partsById).map((p) => +new Date(p.starts_at));
  return times.length ? new Date(Math.min(...times)) : null;
}

/** Até quantos dias antes da primeira sessão o cliente pode mudar de opção ou cancelar (regra repetida no servidor). */
export const CHANGE_LIMIT_DAYS = 3;
const CHANGE_LIMIT_MS = CHANGE_LIMIT_DAYS * 24 * 60 * 60 * 1000;

/** Cancelar ou mudar de opção: até 3 dias antes da primeira sessão. Depois, só o administrador. */
export function changeDeadline(option: EventOption, partsById: Record<string, EventPart>): Date | null {
  const first = optionFirstStart(option, partsById);
  return first ? new Date(first.getTime() - CHANGE_LIMIT_MS) : null;
}

export function canChange(option: EventOption, partsById: Record<string, EventPart>): boolean {
  const dl = changeDeadline(option, partsById);
  return !!dl && Date.now() <= dl.getTime();
}

export function partSeatsLeft(part: EventPart, seats: Record<string, number>): number | null {
  return part.capacity === null ? null : Math.max(0, part.capacity - (seats[part.id] ?? 0));
}

/** Uma opção está disponível se o evento está publicado, antes do prazo e com vagas em todas as partes. */
export function optionAvailable(
  ev: EventItem, option: EventOption, partsById: Record<string, EventPart>, seats: Record<string, number>,
): { ok: boolean; reason?: string } {
  if (ev.status !== "published" || !option.active) return { ok: false, reason: "Indisponível" };
  const first = optionFirstStart(option, partsById);
  if (!first) return { ok: false, reason: "Indisponível" };
  const close = ev.registration_deadline ? new Date(ev.registration_deadline) : first;
  if (Date.now() >= close.getTime()) return { ok: false, reason: "Inscrições fechadas" };
  const full = optionParts(option, partsById).find((p) => partSeatsLeft(p, seats) === 0);
  if (full) return { ok: false, reason: "Esgotado" };
  return { ok: true };
}

export const fmtPrice = (v: number | null) =>
  v === null || v === undefined
    ? null
    : Number(v) === 0
      ? "Gratuito"
      : Number(v).toLocaleString("pt-PT", { style: "currency", currency: "EUR" });

// ---------- Validação e erros ----------

export const PROOF_MAX_BYTES = 5 * 1024 * 1024;
export const PROOF_ACCEPT = "application/pdf,image/jpeg,image/png,image/webp";
const PROOF_TYPES = PROOF_ACCEPT.split(",");

export const isValidEmail = (v: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.trim());
export const isValidPhone = (v: string) => {
  const digits = v.replace(/\D/g, "");
  return digits.length >= 9 && digits.length <= 15;
};

/** Mensagem legível a partir de um erro do Supabase (as funções já devolvem texto em português). */
export const errorText = (err: unknown, fallback = "Ocorreu um erro. Tente novamente.") => {
  const msg = (err as { message?: string })?.message;
  if (!msg) return fallback;
  if (/mime type|not supported/i.test(msg)) return "Formato não aceite. Use PDF, JPG, PNG ou WEBP.";
  if (/exceeded|too large|maximum allowed size/i.test(msg)) return "O ficheiro tem mais de 5 MB.";
  return msg;
};

export const validateProofFile = (file: File): string | null => {
  if (!PROOF_TYPES.includes(file.type)) return "Formato não aceite. Use PDF, JPG, PNG ou WEBP.";
  if (file.size > PROOF_MAX_BYTES) return "O ficheiro tem mais de 5 MB.";
  return null;
};

// ---------- Comprovativos ----------

/** Envia o comprovativo para a pasta privada do utilizador e associa-o à inscrição. */
export async function uploadProof(userId: string, reg: Registration, file: File) {
  const ext = (file.name.split(".").pop() || "bin").toLowerCase().replace(/[^a-z0-9]/g, "");
  const path = `${userId}/${reg.id}-${Date.now()}.${ext}`;

  const { error: upErr } = await supabase.storage
    .from("event-proofs")
    .upload(path, file, { contentType: file.type, upsert: false });
  if (upErr) throw upErr;

  const { error: rpcErr } = await supabase.rpc("submit_payment_proof" as never, {
    _registration_id: reg.id,
    _path: path,
  } as never);
  if (rpcErr) {
    await supabase.storage.from("event-proofs").remove([path]);
    throw rpcErr;
  }

  if (reg.proof_path && reg.proof_path !== path) {
    await supabase.storage.from("event-proofs").remove([reg.proof_path]);
  }
  return path;
}

/** Abre um comprovativo num separador novo através de um link temporário (5 minutos). */
export async function openProof(path: string) {
  const win = window.open("", "_blank");
  const { data, error } = await supabase.storage.from("event-proofs").createSignedUrl(path, 300);
  if (error || !data?.signedUrl) {
    win?.close();
    throw error ?? new Error("Não foi possível abrir o comprovativo.");
  }
  if (win) win.location.href = data.signedUrl;
  else window.location.href = data.signedUrl;
}
