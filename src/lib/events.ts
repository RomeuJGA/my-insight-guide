import { supabase } from "@/integrations/supabase/client";

export type EventStatus = "draft" | "published" | "cancelled";
export type PaymentStatus = "unpaid" | "proof_submitted" | "paid" | "proof_rejected";

export type EventItem = {
  id: string;
  title: string;
  description: string;
  starts_at: string;
  ends_at: string | null;
  location: string | null;
  maps_url: string | null;
  price_eur: number | null;
  payment_instructions: string | null;
  capacity: number | null;
  registration_deadline: string | null;
  image_url: string | null;
  pay_on_day: boolean;
  status: EventStatus;
  seats_taken: number;
};

export type Registration = {
  id: string;
  event_id: string;
  user_id: string;
  full_name: string;
  email: string;
  phone: string;
  notes: string | null;
  payment_status: PaymentStatus;
  proof_path: string | null;
  proof_uploaded_at: string | null;
  rejection_reason: string | null;
  created_at: string;
};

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

export const isValidEmail = (v: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.trim());
export const isValidPhone = (v: string) => {
  const digits = v.replace(/\D/g, "");
  return digits.length >= 9 && digits.length <= 15;
};

export const PROOF_MAX_BYTES = 5 * 1024 * 1024;
export const PROOF_ACCEPT = "application/pdf,image/jpeg,image/png,image/webp";
const PROOF_TYPES = PROOF_ACCEPT.split(",");

const CANCEL_LIMIT_MS = 24 * 60 * 60 * 1000;

export const fmtDateTime = (iso: string) =>
  new Date(iso).toLocaleString("pt-PT", {
    weekday: "long", day: "numeric", month: "long", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });

export const fmtShort = (iso: string) =>
  new Date(iso).toLocaleString("pt-PT", { dateStyle: "short", timeStyle: "short" });

export const fmtPrice = (v: number | null) =>
  v === null || v === undefined
    ? null
    : Number(v) === 0
      ? "Gratuito"
      : Number(v).toLocaleString("pt-PT", { style: "currency", currency: "EUR" });

/** A pessoa pode cancelar até 24 horas antes do início (regra repetida no servidor). */
export const cancelDeadline = (ev: Pick<EventItem, "starts_at">) =>
  new Date(new Date(ev.starts_at).getTime() - CANCEL_LIMIT_MS);

export const canCancel = (ev: Pick<EventItem, "starts_at">) => Date.now() <= cancelDeadline(ev).getTime();

export const registrationOpen = (ev: EventItem) => {
  if (ev.status !== "published") return false;
  const close = new Date(ev.registration_deadline ?? ev.starts_at).getTime();
  if (Date.now() >= close) return false;
  if (ev.capacity !== null && ev.seats_taken >= ev.capacity) return false;
  return true;
};

export const seatsLeft = (ev: EventItem) =>
  ev.capacity === null ? null : Math.max(0, ev.capacity - ev.seats_taken);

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

  // O comprovativo anterior (se havia) deixa de ser necessário.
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
