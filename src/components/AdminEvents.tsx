import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CalendarDays, Plus, Pencil, Users, Loader2, ArrowLeft, FileText, Check, X,
  Download, Trash2, ImagePlus, Eye, EyeOff, Ban, Copy, Undo2, ChevronUp, ChevronDown, Layers, Mail, Link2, MessageCircle,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import AdminAddRegistration from "@/components/AdminAddRegistration";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  type EventItem, type EventStatus, type EventPart, type Registration,
  type PaymentStatus, type Recurrence, type EventsData,
  PAYMENT_LABELS, PAYMENT_CLASSES, loadEventsData, fmtShort, fmtPrice, errorText, openProof,
  localDate, localTime, toLocalInputSafe, describePartSchedule, endOfMonth, WEEKDAYS_PLURAL,
  sendEventEmail, runRenewals, lisbonMonth, partSessions, deadlineLabel,
} from "@/lib/events";

/** Endereço público do site (no computador de desenvolvimento usa o site real, para os links partilhados funcionarem). */
const SITE_URL = import.meta.env.PROD ? window.location.origin : "https://www.umavatar.pt";
const eventLink = (id: string) => `${SITE_URL}/eventos?evento=${id}`;

const copyEventLink = async (ev: { id: string }) => {
  try {
    await navigator.clipboard.writeText(eventLink(ev.id));
    toast.success("Link copiado. Já o pode colar no WhatsApp ou noutro sítio.");
  } catch {
    window.prompt("Copie o link:", eventLink(ev.id));
  }
};

const shareOnWhatsApp = (ev: { id: string; title: string; registration_deadline: string | null }) => {
  const dl = deadlineLabel(ev);
  const text = [ev.title, dl && !dl.closed ? `${dl.text}.` : null, `Veja os detalhes e inscreva-se aqui: ${eventLink(ev.id)}`]
    .filter(Boolean).join("\n");
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank", "noopener,noreferrer");
};

const EVENT_STATUS_LABELS: Record<EventStatus, string> = {
  draft: "Rascunho",
  published: "Publicado",
  cancelled: "Cancelado",
};
const EVENT_STATUS_CLASSES: Record<EventStatus, string> = {
  draft: "bg-muted text-muted-foreground",
  published: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
  cancelled: "bg-destructive/10 text-destructive",
};

// ---------- Formulário ----------

type PartForm = {
  id: string;
  name: string;
  date: string;        // AAAA-MM-DD
  start_time: string;  // HH:MM
  end_time: string;    // HH:MM
  recurrence: Recurrence;
  repeat_until: string; // AAAA-MM-DD (vazio = fim do mês)
  location: string;
  maps_url: string;
  capacity: string;
  private_info: string;
};

type OptionForm = {
  id: string;
  series_key: string; // vazio = opção nova
  name: string;
  description: string;
  price_eur: string;
  pay_on_day: boolean;
  active: boolean;
  part_ids: string[];
  requires_series_id: string; // vazio = para todos; senão, preço especial para inscritos nessa série no mesmo mês
  has_registrations: boolean;
};

type FormState = {
  id: string;
  series_id: string; // vazio = série nova
  title: string;
  description: string;
  image_url: string;
  payment_instructions: string;
  registration_deadline: string; // datetime-local
  multi: boolean;
  parts: PartForm[];
  options: OptionForm[];
};

const uuid = () => crypto.randomUUID();

const newPart = (name = ""): PartForm => ({
  id: uuid(), name, date: "", start_time: "", end_time: "", recurrence: "none", repeat_until: "",
  location: "", maps_url: "", capacity: "", private_info: "",
});

const newOption = (name = "", partIds: string[] = []): OptionForm => ({
  id: uuid(), series_key: "", name, description: "", price_eur: "", pay_on_day: false, active: true, part_ids: partIds,
  requires_series_id: "", has_registrations: false,
});

const emptyForm = (): FormState => {
  const part = newPart("Evento");
  return {
    id: uuid(), series_id: "", title: "", description: "", image_url: "", payment_instructions: "", registration_deadline: "",
    multi: false, parts: [part], options: [newOption("Inscrição", [part.id])],
  };
};

type EditorMode = "new" | "edit" | "duplicate";

// Rascunho automático do editor (guardado no navegador) para não perder o que se escreveu.
const DRAFT_KEY = "umavatar_admin_event_draft_v1";
type Draft = { mode: EditorMode; form: FormState; status: EventStatus; savedAt: number };
const readDraft = (): Draft | null => {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    return raw ? (JSON.parse(raw) as Draft) : null;
  } catch {
    return null;
  }
};
const clearDraft = () => { try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignorar */ } };
const timeAgo = (ts: number) => {
  const min = Math.round((Date.now() - ts) / 60000);
  if (min < 1) return "agora mesmo";
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  return h < 24 ? `há ${h} h` : `em ${new Date(ts).toLocaleDateString("pt-PT")}`;
};

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const isHttps = (v: string) => /^https:\/\/\S+$/i.test(v.trim());

const AdminEvents = () => {
  const [data, setData] = useState<EventsData>({ events: [], parts: [], options: [], seats: {}, hasInfo: {}, qualified: new Set() });
  const [regCounts, setRegCounts] = useState<Record<string, number>>({});
  const [optionRegs, setOptionRegs] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);

  const [editor, setEditor] = useState<EditorMode | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm());
  const [editingStatus, setEditingStatus] = useState<EventStatus>("draft");
  const [saving, setSaving] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  /** Ao publicar: avisar por email as pessoas com acesso aos eventos. */
  const [notify, setNotify] = useState(true);
  const [announced, setAnnounced] = useState<Record<string, { sent_at: string; sent_count: number }>>({});
  const [announcing, setAnnouncing] = useState<string | null>(null);
  const [lastDaySent, setLastDaySent] = useState<Record<string, { sent_at: string; sent_count: number }>>({});
  /** Emails em espera (limite diário do Resend), por evento: avisos e lembretes do último dia. */
  const [waiting, setWaiting] = useState<Record<string, { announcement: number; last_day: number }>>({});
  /** Inscrições cuja confirmação está na fila de espera. */
  const [confirmWaiting, setConfirmWaiting] = useState<Set<string>>(new Set());
  const [pendingDraft, setPendingDraft] = useState<Draft | null>(() => readDraft());

  // Guarda o formulário a cada alteração enquanto o editor está aberto.
  useEffect(() => {
    if (!editor) return;
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({ mode: editor, form, status: editingStatus, savedAt: Date.now() }));
    } catch { /* sem espaço ou navegação privada: ignora */ }
  }, [editor, form, editingStatus]);

  /** Antes de abrir outro evento, confirma se pode descartar o rascunho pendente. */
  const okToReplaceDraft = () => {
    if (!pendingDraft) return true;
    if (!window.confirm(`Tem um evento por guardar ("${pendingDraft.form.title || "sem título"}"). Descartá-lo?`)) return false;
    clearDraft();
    setPendingDraft(null);
    return true;
  };

  const resumeDraft = () => {
    if (!pendingDraft) return;
    setForm(pendingDraft.form);
    setEditingStatus(pendingDraft.status);
    setEditor(pendingDraft.mode);
    setPendingDraft(null);
  };

  const discardDraft = () => {
    clearDraft();
    setPendingDraft(null);
  };

  /** Fechar pelo X ou Escape: fecha mas mantém o rascunho para continuar depois. */
  const closeKeepingDraft = () => {
    setEditor(null);
    setPendingDraft(readDraft());
  };

  /** Botão "Cancelar": fecha e descarta o rascunho. */
  const cancelEditor = () => {
    setEditor(null);
    clearDraft();
    setPendingDraft(null);
  };

  const [selected, setSelected] = useState<EventItem | null>(null);
  const [regs, setRegs] = useState<Registration[]>([]);
  const [regsLoading, setRegsLoading] = useState(false);
  const [renewers, setRenewers] = useState<Set<string>>(new Set());
  // user_id -> inscrição no evento que dá direito ao preço especial (mesmo mês)
  const [prereq, setPrereq] = useState<Record<string, { title: string; status: PaymentStatus }>>({});
  const [busyReg, setBusyReg] = useState<string | null>(null);
  const [filter, setFilter] = useState<PaymentStatus | "all">("all");
  const [partFilter, setPartFilter] = useState<string>("all");
  const [regSort, setRegSort] = useState<"oldest" | "newest" | "name">("oldest");
  const [adding, setAdding] = useState(false); // janela "Adicionar inscrição"

  const [rejecting, setRejecting] = useState<Registration | null>(null);
  const [rejectReason, setRejectReason] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [d, r, a, ld, w] = await Promise.all([
        loadEventsData(),
        supabase.from("event_registrations" as never).select("event_id, option_id"),
        supabase.from("event_announcements" as never).select("event_id, sent_at, sent_count"),
        supabase.from("event_deadline_reminders" as never).select("event_id, sent_at, sent_count"),
        supabase.from("email_outbox" as never).select("event_id, kind")
          .in("kind", ["announcement", "last_day"]).in("status", ["pending", "sending"]),
      ]);
      const wmap: Record<string, { announcement: number; last_day: number }> = {};
      for (const x of (w.data ?? []) as unknown as { event_id: string; kind: "announcement" | "last_day" }[]) {
        (wmap[x.event_id] ??= { announcement: 0, last_day: 0 })[x.kind]++;
      }
      setWaiting(wmap);
      setLastDaySent(Object.fromEntries(((ld.data ?? []) as unknown as { event_id: string; sent_at: string; sent_count: number }[])
        .map((x) => [x.event_id, { sent_at: x.sent_at, sent_count: x.sent_count }])));
      if (r.error) throw r.error;
      setAnnounced(Object.fromEntries(((a.data ?? []) as unknown as { event_id: string; sent_at: string; sent_count: number }[])
        .map((x) => [x.event_id, { sent_at: x.sent_at, sent_count: x.sent_count }])));
      const counts: Record<string, number> = {};
      const withRegs = new Set<string>();
      for (const row of (r.data ?? []) as unknown as { event_id: string; option_id: string }[]) {
        counts[row.event_id] = (counts[row.event_id] ?? 0) + 1;
        withRegs.add(row.option_id);
      }
      d.events.sort((a, b) => +new Date(b.starts_at) - +new Date(a.starts_at));
      setData(d);
      setRegCounts(counts);
      setOptionRegs(withRegs);
    } catch (err) {
      toast.error(errorText(err));
    }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const { events, parts, options } = data;
  // Lista: próximos (por omissão), anteriores ou todos. Um evento é anterior quando acabou a última sessão.
  const [listFilter, setListFilter] = useState<"upcoming" | "past" | "all">("upcoming");
  const eventEnded = useCallback((eventId: string) => {
    const ends = parts.filter((p) => p.event_id === eventId).flatMap((p) => {
      const dur = p.ends_at ? Math.max(0, +new Date(p.ends_at) - +new Date(p.starts_at)) : 0;
      return partSessions(p).map((d) => +d + dur);
    });
    return ends.length > 0 && Math.max(...ends) < Date.now();
  }, [parts]);
  const listedEvents = useMemo(() => {
    if (listFilter === "all") return events;
    const list = events.filter((e) => (listFilter === "past") === eventEnded(e.id));
    // Próximos: o mais próximo primeiro.
    return listFilter === "upcoming" ? [...list].sort((a, b) => +new Date(a.starts_at) - +new Date(b.starts_at)) : list;
  }, [events, listFilter, eventEnded]);
  const partsById = useMemo(() => Object.fromEntries(parts.map((p) => [p.id, p])), [parts]);
  const optionById = useMemo(() => Object.fromEntries(options.map((o) => [o.id, o])), [options]);
  const partsOf = (eventId: string) => parts.filter((p) => p.event_id === eventId);
  const optionsOf = (eventId: string) => options.filter((o) => o.event_id === eventId);

  /** Séries de eventos (o título do evento mais recente), para o preço especial das opções. */
  const seriesChoices = useMemo(() => {
    const latest: Record<string, EventItem> = {};
    for (const e of events) {
      if (!latest[e.series_id] || +new Date(e.starts_at) > +new Date(latest[e.series_id].starts_at)) latest[e.series_id] = e;
    }
    return Object.values(latest).sort((a, b) => a.title.localeCompare(b.title, "pt"));
  }, [events]);

  // ---------- Abrir o editor ----------

  const formFromEvent = async (ev: EventItem, duplicate: boolean): Promise<FormState> => {
    const evParts = partsOf(ev.id);
    const evOptions = optionsOf(ev.id);
    const { data: infos } = await supabase
      .from("event_part_private" as never)
      .select("part_id, info")
      .in("part_id", evParts.map((p) => p.id));
    const infoMap = Object.fromEntries(((infos ?? []) as unknown as { part_id: string; info: string }[]).map((i) => [i.part_id, i.info]));

    // Ao duplicar, cada parte e opção recebe um id novo; as ligações são refeitas.
    const idMap: Record<string, string> = {};
    for (const p of evParts) idMap[p.id] = duplicate ? uuid() : p.id;

    const partsForm: PartForm[] = evParts.map((p) => {
      const start = new Date(p.starts_at);
      return {
        id: idMap[p.id],
        name: p.name,
        date: duplicate ? "" : localDate(start),
        start_time: localTime(start),
        end_time: p.ends_at ? localTime(new Date(p.ends_at)) : "",
        recurrence: p.recurrence,
        repeat_until: duplicate ? "" : (p.repeat_until ?? ""),
        location: p.location ?? "",
        maps_url: p.maps_url ?? "",
        capacity: p.capacity === null ? "" : String(p.capacity),
        private_info: infoMap[p.id] ?? "",
      };
    });
    const optionsForm: OptionForm[] = evOptions.map((o) => ({
      id: duplicate ? uuid() : o.id,
      series_key: o.series_key, // ao duplicar, a opção continua a ser "a mesma" (renovações)
      name: o.name,
      description: o.description ?? "",
      price_eur: o.price_eur === null ? "" : String(o.price_eur),
      pay_on_day: o.pay_on_day,
      active: o.active,
      part_ids: o.part_ids.map((id) => idMap[id]).filter(Boolean),
      requires_series_id: o.requires_series_id ?? "", // ao duplicar, continua ligado à mesma série
      has_registrations: !duplicate && optionRegs.has(o.id),
    }));
    const simple = partsForm.length === 1 && optionsForm.length === 1 && partsForm[0].recurrence === "none";
    return {
      id: duplicate ? uuid() : ev.id,
      series_id: ev.series_id, // o duplicado fica na mesma série
      title: ev.title,
      description: ev.description ?? "",
      image_url: ev.image_url ?? "",
      payment_instructions: ev.payment_instructions ?? "",
      registration_deadline: duplicate ? "" : toLocalInputSafe(ev.registration_deadline),
      multi: !simple,
      parts: partsForm.length ? partsForm : [newPart("Evento")],
      options: optionsForm,
    };
  };

  const openNew = () => {
    if (!okToReplaceDraft()) return;
    const f = emptyForm();
    const last = events[0];
    if (last) {
      // Dados práticos do último evento.
      f.payment_instructions = last.payment_instructions ?? "";
      const lp = partsOf(last.id)[0];
      if (lp) { f.parts[0].location = lp.location ?? ""; f.parts[0].maps_url = lp.maps_url ?? ""; }
    }
    setForm(f);
    setEditingStatus("draft");
    setNotify(true);
    setEditor("new");
  };

  const openEdit = async (ev: EventItem) => {
    if (!okToReplaceDraft()) return;
    setForm(await formFromEvent(ev, false));
    setEditingStatus(ev.status);
    setNotify(true);
    setEditor("edit");
  };

  const openDuplicate = async (ev: EventItem) => {
    if (!okToReplaceDraft()) return;
    setForm(await formFromEvent(ev, true));
    setEditingStatus("draft");
    setNotify(true);
    setEditor("duplicate");
  };

  // ---------- Edição do formulário ----------

  const setField = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));
  const setPart = (id: string, patch: Partial<PartForm>) =>
    setForm((f) => ({ ...f, parts: f.parts.map((p) => (p.id === id ? { ...p, ...patch } : p)) }));
  const setOption = (id: string, patch: Partial<OptionForm>) =>
    setForm((f) => ({ ...f, options: f.options.map((o) => (o.id === id ? { ...o, ...patch } : o)) }));

  const addPart = () => setForm((f) => ({ ...f, parts: [...f.parts, newPart()] }));
  const removePart = (id: string) => setForm((f) => ({
    ...f,
    parts: f.parts.filter((p) => p.id !== id),
    options: f.options.map((o) => ({ ...o, part_ids: o.part_ids.filter((x) => x !== id) })),
  }));
  const addOption = () => setForm((f) => ({ ...f, options: [...f.options, newOption()] }));
  const removeOption = (id: string) => setForm((f) => ({ ...f, options: f.options.filter((o) => o.id !== id) }));
  const moveOption = (id: string, dir: -1 | 1) => setForm((f) => {
    const i = f.options.findIndex((o) => o.id === id);
    const j = i + dir;
    if (j < 0 || j >= f.options.length) return f;
    const next = [...f.options];
    [next[i], next[j]] = [next[j], next[i]];
    return { ...f, options: next };
  });
  const toggleOptionPart = (optionId: string, partId: string) => setForm((f) => ({
    ...f,
    options: f.options.map((o) => (o.id !== optionId ? o : {
      ...o,
      part_ids: o.part_ids.includes(partId) ? o.part_ids.filter((x) => x !== partId) : [...o.part_ids, partId],
    })),
  }));

  const uploadImage = async (file: File | undefined) => {
    if (!file) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) return toast.error("Use uma imagem JPG, PNG ou WEBP.");
    if (file.size > 5 * 1024 * 1024) return toast.error("A imagem tem mais de 5 MB.");
    setUploadingImage(true);
    const ext = file.type.split("/")[1].replace("jpeg", "jpg");
    const path = `${uuid()}.${ext}`;
    const { error } = await supabase.storage.from("event-images").upload(path, file, { contentType: file.type });
    setUploadingImage(false);
    if (error) return toast.error(errorText(error));
    setField("image_url", supabase.storage.from("event-images").getPublicUrl(path).data.publicUrl);
  };

  // ---------- Guardar ----------

  const save = async (status: EventStatus) => {
    const f = form;
    if (!f.title.trim()) return toast.error("Indique o título.");

    const partsPayload = [];
    for (const [i, p] of f.parts.entries()) {
      const label = f.multi ? `"${p.name || `Actividade ${i + 1}`}"` : "o evento";
      if (f.multi && !p.name.trim()) return toast.error(`Dê um nome à actividade ${i + 1}.`);
      if (!p.date) return toast.error(`Escolha a data de ${label}.`);
      if (!p.start_time) return toast.error(`Indique a hora de início de ${label}.`);
      if (p.maps_url.trim() && !isHttps(p.maps_url)) return toast.error(`O link do mapa de ${label} tem de começar por https://`);
      const cap = p.capacity.trim() === "" ? null : parseInt(p.capacity, 10);
      if (cap !== null && (Number.isNaN(cap) || cap < 1)) return toast.error(`Número de vagas inválido em ${label}.`);
      const start = new Date(`${p.date}T${p.start_time}`);
      let end: Date | null = null;
      if (p.end_time) {
        end = new Date(`${p.date}T${p.end_time}`);
        if (end <= start) end = new Date(end.getTime() + 24 * 60 * 60 * 1000);
      }
      const repeatUntil = p.recurrence === "weekly" ? (p.repeat_until || endOfMonth(start.toISOString())) : "";
      if (p.recurrence === "weekly" && repeatUntil < p.date) return toast.error(`"Repetir até" tem de ser depois da primeira data de ${label}.`);
      partsPayload.push({
        id: p.id,
        name: f.multi ? p.name.trim() : "Evento",
        starts_at: start.toISOString(),
        ends_at: end ? end.toISOString() : "",
        recurrence: p.recurrence,
        repeat_until: repeatUntil,
        location: p.location.trim(),
        maps_url: p.maps_url.trim(),
        capacity: cap === null ? "" : String(cap),
        sort_order: i,
        private_info: p.private_info.trim(),
      });
    }

    const optionsPayload = [];
    for (const [i, o] of f.options.entries()) {
      const label = f.multi ? `"${o.name || `Opção ${i + 1}`}"` : "a inscrição";
      if (f.multi && !o.name.trim()) return toast.error(`Dê um nome à opção ${i + 1}.`);
      const price = o.price_eur.trim() === "" ? null : Number(o.price_eur.replace(",", "."));
      if (price !== null && (Number.isNaN(price) || price < 0)) return toast.error(`Preço inválido em ${label}.`);
      const partIds = f.multi ? o.part_ids : [f.parts[0].id];
      if (partIds.length === 0) return toast.error(`Escolha o que a opção ${label} inclui.`);
      optionsPayload.push({
        id: o.id,
        series_key: o.series_key,
        name: f.multi ? o.name.trim() : "Inscrição",
        description: o.description.trim(),
        price_eur: price === null ? "" : String(price),
        pay_on_day: o.pay_on_day,
        active: o.active,
        sort_order: i,
        part_ids: partIds,
        requires_series_id: f.multi ? (o.requires_series_id ?? "") : "",
      });
    }
    if (optionsPayload.length === 0) return toast.error("Crie pelo menos uma opção de inscrição.");

    const firstStart = Math.min(...partsPayload.map((p) => +new Date(p.starts_at)));
    if (f.registration_deadline && +new Date(f.registration_deadline) > firstStart) {
      return toast.error("O prazo de inscrição tem de ser antes da primeira sessão.");
    }

    setSaving(true);
    const { data: savedId, error } = await supabase.rpc("admin_save_event" as never, {
      _event: {
        id: f.id,
        series_id: f.series_id,
        title: f.title.trim(),
        description: f.description.trim(),
        payment_instructions: f.payment_instructions.trim(),
        registration_deadline: f.registration_deadline ? new Date(f.registration_deadline).toISOString() : "",
        image_url: f.image_url.trim(),
        status,
      },
      _parts: partsPayload,
      _options: optionsPayload,
    } as never);
    setSaving(false);
    if (error) return toast.error(errorText(error));
    toast.success(status === "published" ? "Evento publicado." : "Evento guardado.");
    if (status === "published") void announceRenewals();
    // Aviso só quando o evento passa a publicado (não ao guardar alterações de um já publicado).
    if (status === "published" && editingStatus !== "published" && notify && savedId) {
      void announceEvent(String(savedId));
    }
    setEditor(null);
    clearDraft();
    setPendingDraft(null);
    load();
  };

  /** Depois de publicar: inscreve quem tem renovação automática (se o mês do evento já começou). */
  const announceRenewals = async () => {
    const r = await runRenewals();
    const n = r?.renewed ?? 0;
    if (n > 0) {
      toast.success(`${n} ${n === 1 ? "pessoa renovada" : "pessoas renovadas"} automaticamente. Já receberam o email.`);
      load();
    }
  };

  /** Envia o aviso de novo evento por email (uma vez por evento, salvo reenvio). */
  const announceEvent = async (eventId: string, resend = false) => {
    setAnnouncing(eventId);
    try {
      const { data, error } = await supabase.functions.invoke("event-announce", { body: { event_id: eventId, resend } });
      if (error) {
        let msg = "Não foi possível enviar o aviso.";
        try {
          const body = await (error as { context?: Response }).context?.json();
          if (body?.error) msg = body.error;
        } catch { /* manter a mensagem genérica */ }
        toast.error(msg);
      } else if (data?.skipped) {
        toast.info("O aviso deste evento já tinha sido enviado.");
      } else {
        const n = data?.sent ?? 0;
        const w = data?.waiting ?? 0;
        if (n === 0 && w === 0) toast.success("Aviso: não havia ninguém para avisar.");
        else toast.success(`Aviso enviado a ${n} ${n === 1 ? "pessoa" : "pessoas"}.`
          + (w ? ` ${w} ficam em espera e saem automaticamente nos próximos dias (limite diário de emails).` : ""));
      }
    } catch {
      toast.error("Não foi possível enviar o aviso.");
    }
    setAnnouncing(null);
    load();
  };

  const setStatus = async (ev: EventItem, status: EventStatus) => {
    const askNotify = status === "published" && !announced[ev.id] && new Date(ev.starts_at).getTime() > Date.now();
    const doNotify = askNotify && window.confirm(`Avisar por email as pessoas com acesso aos eventos de que "${ev.title}" está disponível?`);
    const { error } = await supabase.from("events" as never).update({ status } as never).eq("id", ev.id);
    if (error) return toast.error(errorText(error));
    toast.success(`Evento ${EVENT_STATUS_LABELS[status].toLowerCase()}.`);
    if (status === "published") void announceRenewals();
    if (doNotify) void announceEvent(ev.id);
    load();
  };

  const deleteEvent = async (ev: EventItem) => {
    if ((regCounts[ev.id] ?? 0) > 0) return toast.error("Este evento tem inscrições. Cancele-o em vez de o apagar.");
    if (!window.confirm(`Apagar definitivamente "${ev.title}"?`)) return;
    const { error } = await supabase.from("events" as never).delete().eq("id", ev.id);
    if (error) return toast.error(errorText(error));
    toast.success("Evento apagado.");
    load();
  };

  // ---------- Inscrições ----------

  const openRegs = async (ev: EventItem) => {
    setSelected(ev);
    setFilter("all");
    setPartFilter("all");
    setRegsLoading(true);
    const { data: rows, error } = await supabase
      .from("event_registrations" as never)
      .select("*")
      .eq("event_id", ev.id)
      .order("created_at", { ascending: true });
    if (error) toast.error(errorText(error));
    else setRegs((rows ?? []) as unknown as Registration[]);
    const { data: queued } = await supabase
      .from("email_outbox" as never)
      .select("registration_id")
      .eq("event_id", ev.id)
      .eq("kind", "registration")
      .in("status", ["pending", "sending"]);
    setConfirmWaiting(new Set(((queued ?? []) as unknown as { registration_id: string }[]).map((x) => x.registration_id)));
    const { data: subs } = await supabase
      .from("event_subscriptions" as never)
      .select("user_id")
      .eq("series_id", ev.series_id)
      .eq("active", true);
    setRenewers(new Set(((subs ?? []) as unknown as { user_id: string }[]).map((x) => x.user_id)));

    const reqSeries = new Set(optionsOf(ev.id).map((o) => o.requires_series_id).filter(Boolean));
    const month = lisbonMonth(ev.starts_at);
    const prereqEvents = events.filter((e) => reqSeries.has(e.series_id) && e.id !== ev.id && lisbonMonth(e.starts_at) === month);
    const map: Record<string, { title: string; status: PaymentStatus }> = {};
    if (prereqEvents.length) {
      const titles = Object.fromEntries(prereqEvents.map((e) => [e.id, e.title]));
      const { data: pr } = await supabase
        .from("event_registrations" as never)
        .select("user_id, event_id, payment_status")
        .in("event_id", prereqEvents.map((e) => e.id));
      for (const x of (pr ?? []) as unknown as { user_id: string; event_id: string; payment_status: PaymentStatus }[]) {
        map[x.user_id] = { title: titles[x.event_id], status: x.payment_status };
      }
    }
    setPrereq(map);
    setRegsLoading(false);
  };

  const updateReg = async (reg: Registration, patch: Partial<Registration>, msg: string) => {
    setBusyReg(reg.id);
    const { error } = await supabase.from("event_registrations" as never).update(patch as never).eq("id", reg.id);
    setBusyReg(null);
    if (error) return toast.error(errorText(error));
    toast.success(msg);
    setRegs((prev) => prev.map((r) => (r.id === reg.id ? { ...r, ...patch } : r)));
  };

  const markPaid = async (reg: Registration) => {
    await updateReg(reg, { payment_status: "paid", rejection_reason: null }, `${reg.full_name}: pagamento confirmado.`);
    const sent = await sendEventEmail("payment_confirmed", reg.id);
    if (sent === "sent") toast.success(`Email de pagamento confirmado enviado a ${reg.email}.`);
    else if (sent === "queued") toast.info("O email de pagamento confirmado ficou em espera (limite diário) e sai mais tarde.");
    else toast.error("O pagamento ficou marcado, mas o email não foi enviado.");
  };

  /** Volta a enviar a confirmação de inscrição (ex.: a pessoa diz que não a recebeu). */
  const resendConfirmation = async (reg: Registration) => {
    setBusyReg(reg.id);
    const sent = await sendEventEmail("registration", reg.id, true);
    setBusyReg(null);
    if (sent === "sent") {
      toast.success(`Confirmação reenviada a ${reg.email}.`);
      setConfirmWaiting((prev) => { const n = new Set(prev); n.delete(reg.id); return n; });
    } else if (sent === "queued") {
      toast.info("O limite diário de emails foi atingido. A confirmação fica em espera e sai mais tarde.");
      setConfirmWaiting((prev) => new Set(prev).add(reg.id));
    } else toast.error("Não foi possível enviar a confirmação.");
  };
  const unmarkPaid = (reg: Registration) =>
    updateReg(reg, { payment_status: reg.proof_path ? "proof_submitted" : "unpaid" }, `${reg.full_name}: pagamento desmarcado.`);
  const changeOption = (reg: Registration, optionId: string) =>
    updateReg(reg, { option_id: optionId }, `${reg.full_name}: opção alterada para "${optionById[optionId]?.name}".`);

  const submitReject = async () => {
    if (!rejecting) return;
    await updateReg(rejecting, { payment_status: "proof_rejected", rejection_reason: rejectReason.trim() || null },
      "Comprovativo recusado. A pessoa continua inscrita.");
    setRejecting(null);
    setRejectReason("");
  };

  const removeReg = async (reg: Registration) => {
    if (!window.confirm(`Remover a inscrição de ${reg.full_name}? O comprovativo também é apagado.`)) return;
    setBusyReg(reg.id);
    const { error } = await supabase.from("event_registrations" as never).delete().eq("id", reg.id);
    if (!error && reg.proof_path) await supabase.storage.from("event-proofs").remove([reg.proof_path]);
    setBusyReg(null);
    if (error) return toast.error(errorText(error));
    toast.success("Inscrição removida.");
    setRegs((prev) => prev.filter((r) => r.id !== reg.id));
  };

  const viewProof = async (path: string) => {
    try { await openProof(path); } catch (err) { toast.error(errorText(err)); }
  };

  const regHasPart = (r: Registration, partId: string) => optionById[r.option_id]?.part_ids.includes(partId);

  const visibleRegs = regs
    .filter((r) => (filter === "all" || r.payment_status === filter) && (partFilter === "all" || regHasPart(r, partFilter)))
    .sort((a, b) => regSort === "name"
      ? a.full_name.localeCompare(b.full_name, "pt", { sensitivity: "base" })
      : (+new Date(a.created_at) - +new Date(b.created_at)) * (regSort === "newest" ? -1 : 1));

  const exportCsv = () => {
    if (!selected) return;
    const header = ["Nome", "Email", "Telemóvel", "Opção", "Valor", "Pagamento", "Observações", "Inscrito em", "Comprovativo enviado em"];
    const lines = visibleRegs.map((r) => {
      const o = optionById[r.option_id];
      return [
        r.full_name, r.email, r.phone, o?.name ?? "", o?.price_eur ?? "", PAYMENT_LABELS[r.payment_status], r.notes ?? "",
        fmtShort(r.created_at), r.proof_uploaded_at ? fmtShort(r.proof_uploaded_at) : "",
      ].map(csvCell).join(";");
    });
    const csv = "﻿" + [header.map(csvCell).join(";"), ...lines].join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    const partName = partFilter === "all" ? "" : `-${partsById[partFilter]?.name ?? ""}`;
    a.href = url;
    a.download = `inscritos-${localDate(new Date(selected.starts_at))}-${(selected.title + partName).toLowerCase().replace(/[^a-z0-9]+/gi, "-").slice(0, 50)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: 0 };
    for (const r of regs) {
      if (partFilter !== "all" && !regHasPart(r, partFilter)) continue;
      c.all += 1;
      c[r.payment_status] = (c[r.payment_status] ?? 0) + 1;
    }
    return c;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [regs, partFilter, optionById]);

  // ---------- Vista: inscrições de um evento ----------
  if (selected) {
    const evParts = partsOf(selected.id);
    const evOptions = optionsOf(selected.id);
    const total = counts.all;
    return (
      <section className="rounded-2xl border border-border bg-card p-6">
        <button
          type="button"
          onClick={() => { setSelected(null); load(); }}
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4"
        >
          <ArrowLeft className="w-4 h-4" /> Todos os eventos
        </button>
        <div className="flex flex-wrap items-start justify-between gap-3 mb-5">
          <div>
            <h2 className="font-serif text-2xl">{selected.title}</h2>
            <p className="text-sm text-muted-foreground">
              {fmtShort(selected.starts_at)} · {total} {total === 1 ? "inscrito" : "inscritos"} · {counts.paid ?? 0} pagos
              {renewers.size > 0 && ` · ${renewers.size} com renovação automática`}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" className="rounded-full" onClick={() => setAdding(true)}>
              <Plus className="w-4 h-4" /> Adicionar inscrição
            </Button>
            <Button variant="outline" size="sm" className="rounded-full" onClick={exportCsv} disabled={visibleRegs.length === 0}>
              <Download className="w-4 h-4" /> Exportar CSV
            </Button>
          </div>
          <AdminAddRegistration
            event={adding ? selected : null}
            options={evOptions}
            registeredEmails={new Set(regs.map((r) => r.email.toLowerCase()))}
            onClose={() => setAdding(false)}
            onAdded={() => openRegs(selected)}
          />
        </div>

        {evParts.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5 mb-3">
            <span className="text-xs text-muted-foreground mr-1">Actividade:</span>
            {[{ id: "all", name: "Todas" }, ...evParts].map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setPartFilter(p.id)}
                className={`text-xs px-3 py-1.5 rounded-full border transition-smooth ${
                  partFilter === p.id ? "bg-foreground text-background border-foreground" : "border-border hover:bg-muted"
                }`}
              >
                {p.name}
                {p.id !== "all" && ` (${regs.filter((r) => regHasPart(r, p.id)).length}${(p as EventPart).capacity ? `/${(p as EventPart).capacity}` : ""})`}
              </button>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1.5 mb-5">
          <label className="order-last sm:ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
            Ordenar por
            <select
              value={regSort}
              onChange={(e) => setRegSort(e.target.value as typeof regSort)}
              className="rounded-full border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
            >
              <option value="oldest">Data de inscrição (mais antigas)</option>
              <option value="newest">Data de inscrição (mais recentes)</option>
              <option value="name">Nome (A-Z)</option>
            </select>
          </label>
          {(["all", "proof_submitted", "unpaid", "paid", "proof_rejected"] as const).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setFilter(s)}
              className={`text-xs px-3 py-1.5 rounded-full border transition-smooth ${
                filter === s ? "bg-primary text-primary-foreground border-primary" : "border-border hover:bg-muted"
              }`}
            >
              {s === "all" ? "Todos" : PAYMENT_LABELS[s]} ({counts[s] ?? 0})
            </button>
          ))}
        </div>

        {regsLoading ? (
          <div className="py-10 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-muted-foreground" /></div>
        ) : visibleRegs.length === 0 ? (
          <p className="text-sm text-muted-foreground py-8 text-center">Sem inscrições.</p>
        ) : (
          <ul className="divide-y divide-border">
            {visibleRegs.map((r) => {
              const o = optionById[r.option_id];
              return (
                <li key={r.id} className="py-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-medium">{r.full_name}</p>
                      <p className="text-sm text-muted-foreground break-all">
                        <a href={`mailto:${r.email}`} className="hover:text-foreground">{r.email}</a>
                        {" · "}
                        <a href={`tel:${r.phone.replace(/\s/g, "")}`} className="hover:text-foreground">{r.phone}</a>
                      </p>
                      {(r.source === "renewal" || r.source === "admin" || !r.user_id || renewers.has(r.user_id ?? "") || prereq[r.user_id ?? ""] || confirmWaiting.has(r.id)) && (
                        <p className="flex flex-wrap gap-1 mt-1">
                          {confirmWaiting.has(r.id) && (
                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
                              title="O limite diário de emails foi atingido. A confirmação sai automaticamente mais tarde.">
                              Confirmação em espera
                            </span>
                          )}
                          {r.source === "admin" && (
                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground">Inscrito pelo administrador</span>
                          )}
                          {!r.user_id && (
                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">Sem conta no site</span>
                          )}
                          {r.source === "renewal" && (
                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                              {r.renewal_status === "confirmed" ? "Renovada · confirmada" : "Renovada · a aguardar confirmação"}
                            </span>
                          )}
                          {renewers.has(r.user_id ?? "") && (
                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-primary/10 text-primary">Renova todos os meses</span>
                          )}
                          {prereq[r.user_id ?? ""] && (
                            <span className="text-[11px] px-2 py-0.5 rounded-full bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400">
                              Inscrito em «{prereq[r.user_id ?? ""].title}» · {PAYMENT_LABELS[prereq[r.user_id ?? ""].status]}
                            </span>
                          )}
                        </p>
                      )}
                      <p className="text-sm mt-1">
                        <span className="font-medium">{o?.name}</span>
                        {o && fmtPrice(o.price_eur) && <span className="text-muted-foreground"> · {fmtPrice(o.price_eur)}</span>}
                      </p>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        Inscrito em {fmtShort(r.created_at)}
                        {r.proof_uploaded_at && ` · comprovativo em ${fmtShort(r.proof_uploaded_at)}`}
                      </p>
                    </div>
                    <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${PAYMENT_CLASSES[r.payment_status]}`}>
                      {PAYMENT_LABELS[r.payment_status]}
                    </span>
                  </div>
                  {r.notes && <p className="text-sm mt-2 whitespace-pre-line bg-muted/50 rounded-lg px-3 py-2">{r.notes}</p>}
                  {r.payment_status === "proof_rejected" && r.rejection_reason && (
                    <p className="text-xs text-destructive mt-2">Motivo: {r.rejection_reason}</p>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5 mt-3">
                    {r.proof_path && (
                      <Button size="sm" variant="outline" className="rounded-full h-8" onClick={() => viewProof(r.proof_path!)}>
                        <FileText className="w-3.5 h-3.5" /> Comprovativo
                      </Button>
                    )}
                    {r.payment_status !== "paid" ? (
                      <Button size="sm" className="rounded-full h-8" disabled={busyReg === r.id} onClick={() => markPaid(r)}>
                        <Check className="w-3.5 h-3.5" /> Marcar como pago
                      </Button>
                    ) : (
                      <Button size="sm" variant="ghost" className="rounded-full h-8" disabled={busyReg === r.id} onClick={() => unmarkPaid(r)}>
                        <Undo2 className="w-3.5 h-3.5" /> Desmarcar pago
                      </Button>
                    )}
                    {r.payment_status === "proof_submitted" && (
                      <Button size="sm" variant="outline" className="rounded-full h-8" disabled={busyReg === r.id}
                        onClick={() => { setRejecting(r); setRejectReason(""); }}>
                        <X className="w-3.5 h-3.5" /> Recusar comprovativo
                      </Button>
                    )}
                    {evOptions.length > 1 && (
                      <select
                        aria-label="Mudar opção"
                        value={r.option_id}
                        disabled={busyReg === r.id}
                        onChange={(e) => changeOption(r, e.target.value)}
                        className="h-8 rounded-full border border-input bg-background px-3 text-xs"
                      >
                        {evOptions.map((x) => <option key={x.id} value={x.id}>{x.name}{x.active ? "" : " (escondida)"}</option>)}
                      </select>
                    )}
                    <Button size="sm" variant="ghost" className="rounded-full h-8" disabled={busyReg === r.id}
                      onClick={() => resendConfirmation(r)}>
                      <Mail className="w-3.5 h-3.5" /> Reenviar confirmação
                    </Button>
                    <Button size="sm" variant="ghost" className="rounded-full h-8 text-destructive hover:text-destructive ml-auto"
                      disabled={busyReg === r.id} onClick={() => removeReg(r)}>
                      <Trash2 className="w-3.5 h-3.5" /> Remover
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <Dialog open={!!rejecting} onOpenChange={(o) => !o && setRejecting(null)}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Recusar comprovativo</DialogTitle>
              <DialogDescription>
                {rejecting?.full_name} continua inscrito. O motivo aparece à pessoa, que pode enviar outro comprovativo.
              </DialogDescription>
            </DialogHeader>
            <Textarea rows={3} placeholder="Ex.: o valor do comprovativo não corresponde ao preço da opção."
              value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} />
            <DialogFooter>
              <Button variant="ghost" onClick={() => setRejecting(null)}>Voltar</Button>
              <Button variant="destructive" onClick={submitReject} disabled={busyReg === rejecting?.id}>Recusar</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </section>
    );
  }

  // ---------- Editor: blocos ----------

  const PartFields = ({ p, index }: { p: PartForm; index: number }) => {
    const weekday = p.date ? WEEKDAYS_PLURAL[new Date(`${p.date}T12:00`).getDay()] : null;
    const preview = p.date && p.start_time
      ? describePartSchedule({
          id: p.id, event_id: "", name: p.name, sort_order: 0, location: null, maps_url: null, capacity: null,
          starts_at: new Date(`${p.date}T${p.start_time}`).toISOString(),
          ends_at: p.end_time ? new Date(`${p.date}T${p.end_time}`).toISOString() : null,
          recurrence: p.recurrence,
          repeat_until: p.recurrence === "weekly" ? (p.repeat_until || endOfMonth(`${p.date}T12:00`)) : null,
        })
      : null;
    return (
      <div className="grid gap-3 sm:grid-cols-6">
        {form.multi && (
          <div className="sm:col-span-6 flex items-end gap-2">
            <div className="flex-1 space-y-1.5">
              <Label htmlFor={`pn-${p.id}`}>Nome da actividade *</Label>
              <Input id={`pn-${p.id}`} placeholder="Ex.: Curso presencial, Curso online, Meditações online"
                value={p.name} onChange={(e) => setPart(p.id, { name: e.target.value })} />
            </div>
            {form.parts.length > 1 && (
              <Button type="button" variant="ghost" size="icon" className="text-destructive" title="Apagar actividade"
                onClick={() => removePart(p.id)}>
                <Trash2 className="w-4 h-4" />
              </Button>
            )}
          </div>
        )}
        <div className="sm:col-span-2 space-y-1.5">
          <Label htmlFor={`pd-${p.id}`}>{p.recurrence === "weekly" ? "Primeira data *" : "Data *"}</Label>
          <Input id={`pd-${p.id}`} type="date" value={p.date} onChange={(e) => setPart(p.id, { date: e.target.value })}
            className={editor === "duplicate" && !p.date ? "ring-2 ring-primary" : ""} autoFocus={editor === "duplicate" && index === 0} />
        </div>
        <div className="sm:col-span-2 space-y-1.5">
          <Label htmlFor={`ps-${p.id}`}>Começa às *</Label>
          <Input id={`ps-${p.id}`} type="time" value={p.start_time} onChange={(e) => setPart(p.id, { start_time: e.target.value })} />
        </div>
        <div className="sm:col-span-2 space-y-1.5">
          <Label htmlFor={`pe-${p.id}`}>Termina às</Label>
          <Input id={`pe-${p.id}`} type="time" value={p.end_time} onChange={(e) => setPart(p.id, { end_time: e.target.value })} />
        </div>
        {form.multi && (
          <div className="sm:col-span-6 flex flex-wrap items-center gap-3 rounded-lg bg-muted/50 px-3 py-2">
            <Switch id={`pw-${p.id}`} checked={p.recurrence === "weekly"}
              onCheckedChange={(v) => setPart(p.id, { recurrence: v ? "weekly" : "none" })} />
            <Label htmlFor={`pw-${p.id}`} className="cursor-pointer font-normal">
              Repete todas as semanas{weekday ? ` (${weekday})` : ""}
            </Label>
            {p.recurrence === "weekly" && (
              <div className="flex items-center gap-2 ml-auto">
                <Label htmlFor={`pu-${p.id}`} className="font-normal text-xs whitespace-nowrap">até</Label>
                <Input id={`pu-${p.id}`} type="date" className="h-8 w-40" value={p.repeat_until}
                  placeholder="fim do mês" onChange={(e) => setPart(p.id, { repeat_until: e.target.value })} />
              </div>
            )}
          </div>
        )}
        {preview && (
          <p className="sm:col-span-6 text-xs text-muted-foreground first-letter:uppercase -mt-1">{preview}</p>
        )}
        <div className="sm:col-span-4 space-y-1.5">
          <Label htmlFor={`pl-${p.id}`}>Local</Label>
          <Input id={`pl-${p.id}`} placeholder="Ex.: Lisboa, ou Online (Zoom)" value={p.location}
            onChange={(e) => setPart(p.id, { location: e.target.value })} />
        </div>
        <div className="sm:col-span-2 space-y-1.5">
          <Label htmlFor={`pc-${p.id}`}>Vagas</Label>
          <Input id={`pc-${p.id}`} inputMode="numeric" placeholder="Sem limite" value={p.capacity}
            onChange={(e) => setPart(p.id, { capacity: e.target.value })} />
        </div>
        <div className="sm:col-span-6 space-y-1.5">
          <Label htmlFor={`pm-${p.id}`}>Link do Google Maps</Label>
          <Input id={`pm-${p.id}`} type="url" inputMode="url" placeholder="https://maps.app.goo.gl/..." value={p.maps_url}
            onChange={(e) => setPart(p.id, { maps_url: e.target.value })} />
          {p.maps_url.trim() && isHttps(p.maps_url) && (
            <a href={p.maps_url.trim()} target="_blank" rel="noopener noreferrer" className="text-xs text-primary hover:underline">Testar link</a>
          )}
        </div>
        <div className="sm:col-span-6 space-y-1.5">
          <Label htmlFor={`pi-${p.id}`}>Link Zoom / informação para inscritos</Label>
          <Textarea id={`pi-${p.id}`} rows={2} placeholder="Ex.: link Zoom, morada exacta, o que trazer."
            value={p.private_info} onChange={(e) => setPart(p.id, { private_info: e.target.value })} />
          <p className="text-xs text-muted-foreground">
            Só aparece a quem tem {form.multi ? "esta actividade na sua opção" : "inscrição"}, a partir do dia anterior à primeira sessão.
          </p>
        </div>
      </div>
    );
  };

  const editorTitle = editor === "edit" ? "Editar evento" : editor === "duplicate" ? "Duplicar evento" : "Novo evento";

  // ---------- Vista: lista de eventos ----------
  return (
    <section className="rounded-2xl border border-border bg-card p-6">
      <div className="flex items-center gap-3 mb-6">
        <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center">
          <CalendarDays className="w-5 h-5 text-primary" />
        </div>
        <div className="flex-1">
          <h2 className="font-serif text-xl">Eventos</h2>
          <p className="text-sm text-muted-foreground">Crie eventos, duplique anteriores e acompanhe as inscrições.</p>
        </div>
        <Button size="sm" className="rounded-full" onClick={openNew}>
          <Plus className="w-4 h-4" /> Novo evento
        </Button>
      </div>

      {pendingDraft && !editor && (
        <div className="mb-5 flex flex-wrap items-center gap-3 rounded-xl border border-primary/40 bg-primary/5 px-4 py-3 text-sm">
          <Pencil className="w-4 h-4 text-primary shrink-0" />
          <span className="flex-1 min-w-0">
            Tem um evento por guardar: <strong>{pendingDraft.form.title || "sem título"}</strong>
            <span className="text-muted-foreground"> ({timeAgo(pendingDraft.savedAt)})</span>
          </span>
          <Button size="sm" className="rounded-full h-8" onClick={resumeDraft}>Continuar</Button>
          <Button size="sm" variant="ghost" className="rounded-full h-8" onClick={discardDraft}>Descartar</Button>
        </div>
      )}

      {!loading && events.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-3" role="tablist" aria-label="Filtrar eventos">
          {([["upcoming", "Próximos"], ["past", "Anteriores"], ["all", "Todos"]] as const).map(([key, label]) => {
            const n = key === "all" ? events.length : events.filter((e) => (key === "past") === eventEnded(e.id)).length;
            return (
              <button key={key} type="button" role="tab" aria-selected={listFilter === key} onClick={() => setListFilter(key)}
                className={`px-3.5 py-1 rounded-full text-sm border transition-smooth ${listFilter === key ? "bg-primary text-primary-foreground border-primary" : "border-border text-muted-foreground hover:text-foreground"}`}>
                {label} <span className="opacity-70">({n})</span>
              </button>
            );
          })}
        </div>
      )}

      {loading ? (
        <div className="py-10 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-muted-foreground" /></div>
      ) : events.length === 0 ? (
        <p className="text-sm text-muted-foreground py-8 text-center">Ainda não há eventos. Crie o primeiro.</p>
      ) : listedEvents.length === 0 ? (
        <p className="text-sm text-muted-foreground py-8 text-center">
          {listFilter === "past" ? "Ainda não há eventos anteriores." : "Não há eventos próximos. Crie um novo ou duplique um anterior."}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {listedEvents.map((ev) => {
            const past = new Date(ev.starts_at).getTime() < Date.now();
            const n = regCounts[ev.id] ?? 0;
            const nOpt = optionsOf(ev.id).length;
            return (
              <li key={ev.id} className="py-4">
                <div className={`flex flex-wrap items-start justify-between gap-2 ${past ? "opacity-60" : ""}`}>
                  <div className="min-w-0">
                    <p className="font-medium">{ev.title}</p>
                    <p className="text-sm text-muted-foreground">
                      {fmtShort(ev.starts_at)}{past && " · já começou"}
                      {nOpt > 1 && ` · ${nOpt} opções`}
                      {` · ${n} ${n === 1 ? "inscrito" : "inscritos"}`}
                    </p>
                    {announced[ev.id] && (
                      <p className="text-xs text-muted-foreground flex items-center gap-1 mt-0.5">
                        <Mail className="w-3 h-3" />
                        Aviso enviado a {announced[ev.id].sent_count} {announced[ev.id].sent_count === 1 ? "pessoa" : "pessoas"}
                        {waiting[ev.id]?.announcement ? `, ${waiting[ev.id].announcement} em espera` : ""} · {fmtShort(announced[ev.id].sent_at)}
                      </p>
                    )}
                    {lastDaySent[ev.id] && (
                      <p className="text-xs text-muted-foreground flex items-center gap-1 mt-0.5">
                        <Mail className="w-3 h-3" />
                        Lembrete do último dia enviado a {lastDaySent[ev.id].sent_count} {lastDaySent[ev.id].sent_count === 1 ? "pessoa" : "pessoas"}
                        {waiting[ev.id]?.last_day ? `, ${waiting[ev.id].last_day} em espera` : ""} · {fmtShort(lastDaySent[ev.id].sent_at)}
                      </p>
                    )}
                  </div>
                  <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${EVENT_STATUS_CLASSES[ev.status]}`}>
                    {EVENT_STATUS_LABELS[ev.status]}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5 mt-3">
                  <Button size="sm" className="rounded-full h-8" onClick={() => openRegs(ev)}>
                    <Users className="w-3.5 h-3.5" /> Inscrições
                  </Button>
                  <Button size="sm" variant="outline" className="rounded-full h-8" onClick={() => openEdit(ev)}>
                    <Pencil className="w-3.5 h-3.5" /> Editar
                  </Button>
                  <Button size="sm" variant="outline" className="rounded-full h-8" onClick={() => openDuplicate(ev)}>
                    <Copy className="w-3.5 h-3.5" /> Duplicar
                  </Button>
                  {ev.status === "draft" && (
                    <Button size="sm" variant="outline" className="rounded-full h-8" asChild>
                      <a href={`/eventos?previsualizar=${ev.id}`} target="_blank" rel="noopener noreferrer">
                        <Eye className="w-3.5 h-3.5" /> Pré-visualizar
                      </a>
                    </Button>
                  )}
                  {ev.status === "draft" && (
                    <Button size="sm" variant="outline" className="rounded-full h-8" onClick={() => setStatus(ev, "published")}>
                      <Eye className="w-3.5 h-3.5" /> Publicar
                    </Button>
                  )}
                  {ev.status === "published" && !past && (
                    <>
                      <Button size="sm" variant="outline" className="rounded-full h-8" onClick={() => copyEventLink(ev)}>
                        <Link2 className="w-3.5 h-3.5" /> Copiar link
                      </Button>
                      <Button size="sm" variant="outline" className="rounded-full h-8" onClick={() => shareOnWhatsApp(ev)}>
                        <MessageCircle className="w-3.5 h-3.5" /> WhatsApp
                      </Button>
                    </>
                  )}
                  {ev.status === "published" && (
                    <>
                      <Button size="sm" variant="outline" className="rounded-full h-8" onClick={() => setStatus(ev, "draft")}>
                        <EyeOff className="w-3.5 h-3.5" /> Ocultar
                      </Button>
                      {!past && (
                        <Button size="sm" variant="outline" className="rounded-full h-8" disabled={announcing === ev.id}
                          onClick={() => window.confirm(announced[ev.id]
                            ? `Reenviar o aviso de "${ev.title}"? Quem já o recebeu volta a recebê-lo.`
                            : `Avisar por email as pessoas com acesso aos eventos de que "${ev.title}" está disponível?`)
                            && announceEvent(ev.id, !!announced[ev.id])}>
                          {announcing === ev.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Mail className="w-3.5 h-3.5" />}
                          {announced[ev.id] ? "Reenviar aviso" : "Avisar por email"}
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" className="rounded-full h-8 text-destructive hover:text-destructive"
                        onClick={() => window.confirm(`Cancelar "${ev.title}"? Os inscritos vão ver o evento como cancelado.`) && setStatus(ev, "cancelled")}>
                        <Ban className="w-3.5 h-3.5" /> Cancelar evento
                      </Button>
                    </>
                  )}
                  {n === 0 && (
                    <Button size="sm" variant="ghost" className="rounded-full h-8 text-destructive hover:text-destructive ml-auto"
                      onClick={() => deleteEvent(ev)}>
                      <Trash2 className="w-3.5 h-3.5" /> Apagar
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {/* ---------- Editor ---------- */}
      <Dialog open={!!editor} onOpenChange={(o) => !o && !saving && closeKeepingDraft()}>
        <DialogContent
          className="sm:max-w-3xl max-h-[92vh] overflow-y-auto"
          onInteractOutside={(e) => e.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle>{editorTitle}</DialogTitle>
            <DialogDescription>
              {editor === "duplicate"
                ? "Copiámos tudo do evento anterior (opções, preços e links). Escolha as novas datas."
                : "As pessoas só vêem o evento depois de publicado."}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-6">
            {/* Foto de capa */}
            <div className="space-y-1.5">
              <Label>Foto de capa</Label>
              {form.image_url ? (
                <div className="relative rounded-xl overflow-hidden border border-border">
                  <img src={form.image_url} alt="" className="w-full h-44 object-cover" />
                  <div className="absolute bottom-2 right-2 flex gap-2">
                    <label className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-full bg-background/90 backdrop-blur border border-border hover:bg-background cursor-pointer">
                      {uploadingImage ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ImagePlus className="w-3.5 h-3.5" />}
                      Trocar
                      <input type="file" accept="image/jpeg,image/png,image/webp" className="hidden"
                        onChange={(e) => { uploadImage(e.target.files?.[0]); e.target.value = ""; }} />
                    </label>
                    <button type="button" onClick={() => setField("image_url", "")}
                      className="text-xs font-medium px-3 py-1.5 rounded-full bg-background/90 backdrop-blur border border-border hover:text-destructive">
                      Remover
                    </button>
                  </div>
                </div>
              ) : (
                <label className="flex flex-col items-center justify-center gap-2 h-28 rounded-xl border-2 border-dashed border-border hover:border-primary/50 hover:bg-muted/40 cursor-pointer text-sm text-muted-foreground transition-smooth">
                  {uploadingImage ? <Loader2 className="w-5 h-5 animate-spin" /> : <ImagePlus className="w-5 h-5" />}
                  {uploadingImage ? "A enviar..." : "Escolher foto de capa (JPG, PNG ou WEBP, até 5 MB)"}
                  <input type="file" accept="image/jpeg,image/png,image/webp" className="hidden"
                    onChange={(e) => { uploadImage(e.target.files?.[0]); e.target.value = ""; }} />
                </label>
              )}
            </div>

            <div className="grid gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="ev-title">Título *</Label>
                <Input id="ev-title" value={form.title} onChange={(e) => setField("title", e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ev-desc">Descrição</Label>
                <Textarea id="ev-desc" rows={4} value={form.description} onChange={(e) => setField("description", e.target.value)} />
              </div>
            </div>

            {/* Modo */}
            <div className="flex items-center justify-between gap-4 rounded-xl border border-border px-4 py-3">
              <div>
                <Label htmlFor="ev-multi" className="cursor-pointer flex items-center gap-2">
                  <Layers className="w-4 h-4" /> Várias actividades e opções de inscrição
                </Label>
                <p className="text-xs text-muted-foreground">
                  Para eventos com curso, sessões online, meditações semanais e packs com preços diferentes.
                </p>
              </div>
              <Switch
                id="ev-multi"
                checked={form.multi}
                disabled={form.multi && (form.parts.length > 1 || form.options.length > 1)}
                onCheckedChange={(v) => setForm((f) => ({
                  ...f,
                  multi: v,
                  parts: f.parts.map((p, i) => (v && i === 0 && p.name === "Evento" ? { ...p, name: "" } : p)),
                  options: f.options.map((o, i) => (v && i === 0 && o.name === "Inscrição" ? { ...o, name: "" } : o)),
                }))}
              />
            </div>

            {/* Actividades */}
            {form.multi ? (
              <div className="space-y-3">
                <div>
                  <h3 className="font-medium">Actividades do evento</h3>
                  <p className="text-xs text-muted-foreground">As actividades, cada uma com a sua data, local, vagas e link.</p>
                </div>
                {form.parts.map((p, i) => (
                  <div key={p.id} className="rounded-xl border border-border p-4">
                    {PartFields({ p, index: i })}
                  </div>
                ))}
                <Button type="button" variant="outline" size="sm" className="rounded-full" onClick={addPart}>
                  <Plus className="w-4 h-4" /> Acrescentar actividade
                </Button>
              </div>
            ) : (
              PartFields({ p: form.parts[0], index: 0 })
            )}

            {/* Opções */}
            {form.multi ? (
              <div className="space-y-3">
                <div>
                  <h3 className="font-medium">Opções de inscrição</h3>
                  <p className="text-xs text-muted-foreground">O que as pessoas escolhem, com o preço e as actividades incluídas.</p>
                </div>
                {form.options.map((o, i) => (
                  <div key={o.id} className={`rounded-xl border p-4 space-y-3 ${o.active ? "border-border" : "border-dashed border-border opacity-70"}`}>
                    <div className="flex items-end gap-2">
                      <div className="flex-1 space-y-1.5">
                        <Label htmlFor={`on-${o.id}`}>Nome da opção *</Label>
                        <Input id={`on-${o.id}`} placeholder="Ex.: Pack Curso + Meditação Online"
                          value={o.name} onChange={(e) => setOption(o.id, { name: e.target.value })} />
                      </div>
                      <div className="w-28 space-y-1.5">
                        <Label htmlFor={`op-${o.id}`}>Preço (€)</Label>
                        <Input id={`op-${o.id}`} inputMode="decimal" placeholder="0" value={o.price_eur}
                          onChange={(e) => setOption(o.id, { price_eur: e.target.value })} />
                      </div>
                      <div className="flex flex-col">
                        <Button type="button" variant="ghost" size="icon" className="h-5 w-8" title="Subir"
                          disabled={i === 0} onClick={() => moveOption(o.id, -1)}><ChevronUp className="w-4 h-4" /></Button>
                        <Button type="button" variant="ghost" size="icon" className="h-5 w-8" title="Descer"
                          disabled={i === form.options.length - 1} onClick={() => moveOption(o.id, 1)}><ChevronDown className="w-4 h-4" /></Button>
                      </div>
                    </div>
                    <div>
                      <p className="text-xs font-medium mb-1.5">Inclui:</p>
                      <div className="flex flex-wrap gap-1.5">
                        {form.parts.map((p, pi) => {
                          const on = o.part_ids.includes(p.id);
                          return (
                            <button key={p.id} type="button" onClick={() => toggleOptionPart(o.id, p.id)}
                              className={`text-xs px-3 py-1.5 rounded-full border transition-smooth ${
                                on ? "bg-primary text-primary-foreground border-primary" : "border-border hover:bg-muted"
                              }`}>
                              {on && <Check className="w-3 h-3 inline mr-1" />}
                              {p.name || `Actividade ${pi + 1}`}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <Input placeholder="Descrição curta (opcional)" value={o.description}
                      onChange={(e) => setOption(o.id, { description: e.target.value })} />
                    <div className="space-y-1.5">
                      <Label htmlFor={`oq-${o.id}`}>Quem pode escolher</Label>
                      <select
                        id={`oq-${o.id}`}
                        value={o.requires_series_id ?? ""}
                        onChange={(e) => setOption(o.id, { requires_series_id: e.target.value })}
                        className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                      >
                        <option value="">Todos</option>
                        {seriesChoices
                          .filter((e) => e.series_id !== form.series_id && e.series_id !== form.id)
                          .map((e) => (
                            <option key={e.series_id} value={e.series_id}>Só quem está inscrito em «{e.title}» no mesmo mês</option>
                          ))}
                        {o.requires_series_id && !seriesChoices.some((e) => e.series_id === o.requires_series_id) && (
                          <option value={o.requires_series_id}>Só quem está inscrito noutro evento (já apagado)</option>
                        )}
                      </select>
                      {o.requires_series_id && (
                        <p className="text-xs text-muted-foreground">
                          Preço especial. Quem tem direito vê esta opção em vez da opção normal com as mesmas actividades.
                          Crie também a opção normal, para quem não está inscrito.
                        </p>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <Switch checked={o.pay_on_day} onCheckedChange={(v) => setOption(o.id, { pay_on_day: v })} />
                        Pode pagar no dia
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <Switch checked={o.active} onCheckedChange={(v) => setOption(o.id, { active: v })} />
                        Visível
                      </label>
                      {!o.has_registrations ? (
                        <button type="button" className="ml-auto text-xs text-muted-foreground hover:text-destructive flex items-center gap-1"
                          onClick={() => removeOption(o.id)}>
                          <Trash2 className="w-3.5 h-3.5" /> Apagar opção
                        </button>
                      ) : (
                        <span className="ml-auto text-xs text-muted-foreground">Tem inscritos: pode escondê-la, mas não apagá-la.</span>
                      )}
                    </div>
                  </div>
                ))}
                <Button type="button" variant="outline" size="sm" className="rounded-full" onClick={addOption}>
                  <Plus className="w-4 h-4" /> Acrescentar opção
                </Button>
              </div>
            ) : (
              <div className="grid gap-3 sm:grid-cols-6">
                <div className="sm:col-span-2 space-y-1.5">
                  <Label htmlFor="so-price">Preço (€)</Label>
                  <Input id="so-price" inputMode="decimal" placeholder="0 = gratuito" value={form.options[0]?.price_eur ?? ""}
                    onChange={(e) => form.options[0] && setOption(form.options[0].id, { price_eur: e.target.value })} />
                </div>
                <label className="sm:col-span-4 flex items-center gap-2 cursor-pointer self-end h-10 text-sm">
                  <Switch checked={form.options[0]?.pay_on_day ?? false}
                    onCheckedChange={(v) => form.options[0] && setOption(form.options[0].id, { pay_on_day: v })} />
                  Aceita pagamento no dia
                </label>
              </div>
            )}

            {/* Pagamento e prazo */}
            <div className="grid gap-3 sm:grid-cols-6">
              <div className="sm:col-span-6 space-y-1.5">
                <Label htmlFor="ev-pay">Instruções de pagamento antecipado</Label>
                <Textarea id="ev-pay" rows={3}
                  placeholder={"Ex.: MB WAY para 9XX XXX XXX ou transferência para o IBAN PT50 ...\nIndique o seu nome no descritivo."}
                  value={form.payment_instructions} onChange={(e) => setField("payment_instructions", e.target.value)} />
              </div>
              <div className="sm:col-span-3 space-y-1.5">
                <Label htmlFor="ev-deadline">Inscrições até <span className="text-muted-foreground font-normal">(opcional)</span></Label>
                <Input id="ev-deadline" type="datetime-local" value={form.registration_deadline}
                  onChange={(e) => setField("registration_deadline", e.target.value)} />
              </div>
            </div>
          </div>

          {!(editor === "edit" && editingStatus !== "draft") && (
            <label className="flex items-start gap-2.5 rounded-xl border border-border px-4 py-3 cursor-pointer">
              <input type="checkbox" className="mt-1" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
              <span className="text-sm">
                Avisar por email as pessoas com acesso aos eventos
                <span className="block text-xs text-muted-foreground">
                  Só ao publicar, uma vez. Não recebem quem já está inscrito, quem tem renovação automática neste evento e quem pediu para não receber avisos.
                </span>
              </span>
            </label>
          )}
          <DialogFooter className="gap-2 sm:gap-2">
            <Button
              variant="ghost"
              disabled={saving}
              onClick={() => window.confirm("Sair sem guardar? O que escreveu neste evento perde-se.") && cancelEditor()}
            >
              Cancelar
            </Button>
            {editor === "edit" && editingStatus !== "draft" ? (
              <Button onClick={() => save(editingStatus)} disabled={saving || uploadingImage}>
                {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                Guardar alterações
              </Button>
            ) : (
              <>
                <Button variant="outline" onClick={() => save("draft")} disabled={saving || uploadingImage}>Guardar rascunho</Button>
                <Button onClick={() => save("published")} disabled={saving || uploadingImage}>
                  {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                  Guardar e publicar
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
};

export default AdminEvents;
