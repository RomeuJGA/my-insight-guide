import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CalendarDays, Plus, Pencil, Users, Loader2, ArrowLeft, FileText, Check, X,
  Download, Trash2, ImagePlus, Eye, EyeOff, Ban, Copy, Undo2,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  type EventItem, type EventStatus, type Registration, type PaymentStatus,
  PAYMENT_LABELS, PAYMENT_CLASSES, fmtShort, fmtPrice, errorText, openProof,
} from "@/lib/events";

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

type FormState = {
  title: string;
  description: string;
  date: string;        // AAAA-MM-DD
  start_time: string;  // HH:MM
  end_time: string;    // HH:MM (opcional; se for menor que o início, termina no dia seguinte)
  location: string;
  maps_url: string;
  price_eur: string;
  pay_on_day: boolean;
  payment_instructions: string;
  capacity: string;
  registration_deadline: string; // datetime-local (opcional)
  image_url: string;
  private_info: string;
};

const EMPTY_FORM: FormState = {
  title: "", description: "", date: "", start_time: "", end_time: "", location: "", maps_url: "", price_eur: "",
  pay_on_day: true, payment_instructions: "", capacity: "", registration_deadline: "", image_url: "",
  private_info: "",
};

type EditorMode = { kind: "new" } | { kind: "edit"; event: EventItem } | { kind: "duplicate"; from: EventItem };

const pad = (n: number) => String(n).padStart(2, "0");
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localTime = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const toLocalInput = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return `${localDate(d)}T${localTime(d)}`;
};
const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : null);

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

const AdminEvents = () => {
  const [events, setEvents] = useState<EventItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [editor, setEditor] = useState<EditorMode | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [currentStatus, setCurrentStatus] = useState<EventStatus>("draft");
  const [saving, setSaving] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);

  const [selected, setSelected] = useState<EventItem | null>(null);
  const [regs, setRegs] = useState<Registration[]>([]);
  const [regsLoading, setRegsLoading] = useState(false);
  const [busyReg, setBusyReg] = useState<string | null>(null);
  const [filter, setFilter] = useState<PaymentStatus | "all">("all");

  const [rejecting, setRejecting] = useState<Registration | null>(null);
  const [rejectReason, setRejectReason] = useState("");

  const loadEvents = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase.rpc("list_events" as never);
    if (error) toast.error(errorText(error));
    else setEvents(((data ?? []) as unknown as EventItem[]).slice().sort(
      (a, b) => +new Date(b.starts_at) - +new Date(a.starts_at),
    ));
    setLoading(false);
  }, []);

  useEffect(() => { loadEvents(); }, [loadEvents]);

  const loadRegs = useCallback(async (ev: EventItem) => {
    setRegsLoading(true);
    const { data, error } = await supabase
      .from("event_registrations" as never)
      .select("*")
      .eq("event_id", ev.id)
      .order("created_at", { ascending: true });
    if (error) toast.error(errorText(error));
    else setRegs((data ?? []) as unknown as Registration[]);
    setRegsLoading(false);
  }, []);

  // ---------- Editor ----------

  const fetchPrivateInfo = async (eventId: string) => {
    const { data } = await supabase
      .from("event_private_info" as never)
      .select("info")
      .eq("event_id", eventId)
      .maybeSingle();
    return (data as { info?: string } | null)?.info ?? "";
  };

  const formFromEvent = async (ev: EventItem, keepDates: boolean): Promise<FormState> => {
    const start = new Date(ev.starts_at);
    const end = ev.ends_at ? new Date(ev.ends_at) : null;
    return {
      title: ev.title,
      description: ev.description ?? "",
      date: keepDates ? localDate(start) : "",
      start_time: localTime(start),
      end_time: end ? localTime(end) : "",
      location: ev.location ?? "",
      maps_url: ev.maps_url ?? "",
      price_eur: ev.price_eur === null ? "" : String(ev.price_eur),
      pay_on_day: ev.pay_on_day ?? true,
      payment_instructions: ev.payment_instructions ?? "",
      capacity: ev.capacity === null ? "" : String(ev.capacity),
      registration_deadline: keepDates ? toLocalInput(ev.registration_deadline) : "",
      image_url: ev.image_url ?? "",
      private_info: await fetchPrivateInfo(ev.id),
    };
  };

  const openNew = () => {
    // Começa com os dados práticos do evento mais recente (local, preço, pagamento).
    const last = events[0];
    setForm({
      ...EMPTY_FORM,
      location: last?.location ?? "",
      maps_url: last?.maps_url ?? "",
      price_eur: last?.price_eur === null || last?.price_eur === undefined ? "" : String(last.price_eur),
      pay_on_day: last?.pay_on_day ?? true,
      payment_instructions: last?.payment_instructions ?? "",
    });
    setCurrentStatus("draft");
    setEditor({ kind: "new" });
  };

  const openEdit = async (ev: EventItem) => {
    setForm(await formFromEvent(ev, true));
    setCurrentStatus(ev.status);
    setEditor({ kind: "edit", event: ev });
  };

  const openDuplicate = async (ev: EventItem) => {
    setForm(await formFromEvent(ev, false));
    setCurrentStatus("draft");
    setEditor({ kind: "duplicate", from: ev });
  };

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));

  const uploadImage = async (file: File | undefined) => {
    if (!file) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      toast.error("Use uma imagem JPG, PNG ou WEBP.");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast.error("A imagem tem mais de 5 MB.");
      return;
    }
    setUploadingImage(true);
    const ext = file.type.split("/")[1].replace("jpeg", "jpg");
    const path = `${crypto.randomUUID()}.${ext}`;
    const { error } = await supabase.storage.from("event-images").upload(path, file, { contentType: file.type });
    setUploadingImage(false);
    if (error) {
      toast.error(errorText(error));
      return;
    }
    set("image_url", supabase.storage.from("event-images").getPublicUrl(path).data.publicUrl);
  };

  const save = async (status: EventStatus) => {
    if (!editor) return;
    if (!form.title.trim()) return toast.error("Indique o título.");
    if (!form.date) return toast.error("Escolha a data do evento.");
    if (!form.start_time) return toast.error("Indique a hora de início.");

    const start = new Date(`${form.date}T${form.start_time}`);
    let end: Date | null = null;
    if (form.end_time) {
      end = new Date(`${form.date}T${form.end_time}`);
      if (end <= start) end = new Date(end.getTime() + 24 * 60 * 60 * 1000); // acaba depois da meia-noite
    }
    if (form.registration_deadline && new Date(form.registration_deadline) > start) {
      return toast.error("O prazo de inscrição tem de ser antes do início do evento.");
    }
    const mapsUrl = form.maps_url.trim();
    if (mapsUrl && !/^https:\/\/\S+$/i.test(mapsUrl)) {
      return toast.error("O link do mapa tem de começar por https://");
    }
    const price = form.price_eur.trim() === "" ? null : Number(form.price_eur.replace(",", "."));
    if (price !== null && (Number.isNaN(price) || price < 0)) return toast.error("Preço inválido.");
    const capacity = form.capacity.trim() === "" ? null : parseInt(form.capacity, 10);
    if (capacity !== null && (Number.isNaN(capacity) || capacity < 1)) return toast.error("Número de vagas inválido.");

    const payload = {
      title: form.title.trim(),
      description: form.description.trim(),
      starts_at: start.toISOString(),
      ends_at: end ? end.toISOString() : null,
      location: form.location.trim() || null,
      maps_url: mapsUrl || null,
      price_eur: price,
      pay_on_day: form.pay_on_day,
      payment_instructions: form.payment_instructions.trim() || null,
      capacity,
      registration_deadline: fromLocalInput(form.registration_deadline),
      image_url: form.image_url.trim() || null,
      status,
    };

    setSaving(true);
    let eventId: string;
    if (editor.kind === "edit") {
      eventId = editor.event.id;
      const { error } = await supabase.from("events" as never).update(payload as never).eq("id", eventId);
      if (error) { setSaving(false); return toast.error(errorText(error)); }
    } else {
      const { data, error } = await supabase
        .from("events" as never)
        .insert(payload as never)
        .select("id")
        .single();
      if (error) { setSaving(false); return toast.error(errorText(error)); }
      eventId = (data as { id: string }).id;
    }

    const { error: infoErr } = await supabase
      .from("event_private_info" as never)
      .upsert({ event_id: eventId, info: form.private_info.trim() } as never);
    setSaving(false);
    if (infoErr) toast.error(`Evento guardado, mas a informação para inscritos falhou: ${errorText(infoErr)}`);
    else toast.success(status === "published" ? "Evento publicado." : "Evento guardado.");

    setEditor(null);
    await loadEvents();
  };

  const setStatus = async (ev: EventItem, status: EventStatus) => {
    const { error } = await supabase.from("events" as never).update({ status } as never).eq("id", ev.id);
    if (error) return toast.error(errorText(error));
    toast.success(`Evento ${EVENT_STATUS_LABELS[status].toLowerCase()}.`);
    loadEvents();
  };

  const deleteEvent = async (ev: EventItem) => {
    if (ev.seats_taken > 0) {
      toast.error("Este evento tem inscrições. Cancele-o em vez de o apagar.");
      return;
    }
    if (!window.confirm(`Apagar definitivamente "${ev.title}"?`)) return;
    const { error } = await supabase.from("events" as never).delete().eq("id", ev.id);
    if (error) return toast.error(errorText(error));
    toast.success("Evento apagado.");
    loadEvents();
  };

  // ---------- Inscrições ----------

  const openRegs = (ev: EventItem) => {
    setSelected(ev);
    setFilter("all");
    loadRegs(ev);
  };

  const updateReg = async (reg: Registration, patch: Partial<Registration>, msg: string) => {
    setBusyReg(reg.id);
    const { error } = await supabase.from("event_registrations" as never).update(patch as never).eq("id", reg.id);
    setBusyReg(null);
    if (error) return toast.error(errorText(error));
    toast.success(msg);
    setRegs((prev) => prev.map((r) => (r.id === reg.id ? { ...r, ...patch } : r)));
  };

  const markPaid = (reg: Registration) =>
    updateReg(reg, { payment_status: "paid", rejection_reason: null }, `${reg.full_name}: pagamento confirmado.`);

  const unmarkPaid = (reg: Registration) =>
    updateReg(
      reg,
      { payment_status: reg.proof_path ? "proof_submitted" : "unpaid" },
      `${reg.full_name}: pagamento desmarcado.`,
    );

  const submitReject = async () => {
    if (!rejecting) return;
    await updateReg(
      rejecting,
      { payment_status: "proof_rejected", rejection_reason: rejectReason.trim() || null },
      "Comprovativo recusado. A pessoa continua inscrita.",
    );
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

  const exportCsv = () => {
    if (!selected) return;
    const header = ["Nome", "Email", "Telemóvel", "Pagamento", "Observações", "Inscrito em", "Comprovativo enviado em"];
    const lines = regs.map((r) => [
      r.full_name, r.email, r.phone, PAYMENT_LABELS[r.payment_status], r.notes ?? "",
      fmtShort(r.created_at), r.proof_uploaded_at ? fmtShort(r.proof_uploaded_at) : "",
    ].map(csvCell).join(";"));
    const csv = "﻿" + [header.map(csvCell).join(";"), ...lines].join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    const date = localDate(new Date(selected.starts_at));
    a.href = url;
    a.download = `inscritos-${date}-${selected.title.toLowerCase().replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: regs.length };
    for (const r of regs) c[r.payment_status] = (c[r.payment_status] ?? 0) + 1;
    return c;
  }, [regs]);

  const visibleRegs = filter === "all" ? regs : regs.filter((r) => r.payment_status === filter);

  // ---------- Vista: inscrições de um evento ----------
  if (selected) {
    return (
      <section className="rounded-2xl border border-border bg-card p-6">
        <button
          type="button"
          onClick={() => { setSelected(null); loadEvents(); }}
          className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4"
        >
          <ArrowLeft className="w-4 h-4" /> Todos os eventos
        </button>
        <div className="flex flex-wrap items-start justify-between gap-3 mb-5">
          <div>
            <h2 className="font-serif text-2xl">{selected.title}</h2>
            <p className="text-sm text-muted-foreground">
              {fmtShort(selected.starts_at)} · {counts.all} {counts.all === 1 ? "inscrito" : "inscritos"}
              {selected.capacity !== null && ` de ${selected.capacity} vagas`}
              {` · ${counts.paid ?? 0} pagos`}
            </p>
          </div>
          <Button variant="outline" size="sm" className="rounded-full" onClick={exportCsv} disabled={regs.length === 0}>
            <Download className="w-4 h-4" /> Exportar CSV
          </Button>
        </div>

        <div className="flex flex-wrap gap-1.5 mb-5">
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
            {visibleRegs.map((r) => (
              <li key={r.id} className="py-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium">{r.full_name}</p>
                    <p className="text-sm text-muted-foreground break-all">
                      <a href={`mailto:${r.email}`} className="hover:text-foreground">{r.email}</a>
                      {" · "}
                      <a href={`tel:${r.phone.replace(/\s/g, "")}`} className="hover:text-foreground">{r.phone}</a>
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
                <div className="flex flex-wrap gap-1.5 mt-3">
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
                    <Button
                      size="sm"
                      variant="outline"
                      className="rounded-full h-8"
                      disabled={busyReg === r.id}
                      onClick={() => { setRejecting(r); setRejectReason(""); }}
                    >
                      <X className="w-3.5 h-3.5" /> Recusar comprovativo
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="rounded-full h-8 text-destructive hover:text-destructive ml-auto"
                    disabled={busyReg === r.id}
                    onClick={() => removeReg(r)}
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Remover
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}

        <Dialog open={!!rejecting} onOpenChange={(o) => !o && setRejecting(null)}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Recusar comprovativo</DialogTitle>
              <DialogDescription>
                {rejecting?.full_name} continua inscrito. O motivo aparece à pessoa, que pode enviar outro comprovativo ou pagar no dia.
              </DialogDescription>
            </DialogHeader>
            <Textarea
              rows={3}
              placeholder="Ex.: o valor do comprovativo não corresponde ao preço do evento."
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
            />
            <DialogFooter>
              <Button variant="ghost" onClick={() => setRejecting(null)}>Voltar</Button>
              <Button variant="destructive" onClick={submitReject} disabled={busyReg === rejecting?.id}>Recusar</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </section>
    );
  }

  // ---------- Vista: lista de eventos ----------
  const editorTitle =
    editor?.kind === "edit" ? "Editar evento" : editor?.kind === "duplicate" ? "Duplicar evento" : "Novo evento";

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

      {loading ? (
        <div className="py-10 flex justify-center"><Loader2 className="w-5 h-5 animate-spin text-muted-foreground" /></div>
      ) : events.length === 0 ? (
        <p className="text-sm text-muted-foreground py-8 text-center">Ainda não há eventos. Crie o primeiro.</p>
      ) : (
        <ul className="divide-y divide-border">
          {events.map((ev) => {
            const past = new Date(ev.starts_at).getTime() < Date.now();
            return (
              <li key={ev.id} className="py-4">
                <div className={`flex flex-wrap items-start justify-between gap-2 ${past ? "opacity-60" : ""}`}>
                  <div className="min-w-0">
                    <p className="font-medium">{ev.title}</p>
                    <p className="text-sm text-muted-foreground">
                      {fmtShort(ev.starts_at)}{past && " · já decorreu"}
                      {fmtPrice(ev.price_eur) && ` · ${fmtPrice(ev.price_eur)}`}
                      {` · ${ev.seats_taken}${ev.capacity !== null ? `/${ev.capacity}` : ""} inscritos`}
                    </p>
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
                  {ev.status === "draft" && !past && (
                    <Button size="sm" variant="outline" className="rounded-full h-8" onClick={() => setStatus(ev, "published")}>
                      <Eye className="w-3.5 h-3.5" /> Publicar
                    </Button>
                  )}
                  {ev.status === "published" && !past && (
                    <>
                      <Button size="sm" variant="outline" className="rounded-full h-8" onClick={() => setStatus(ev, "draft")}>
                        <EyeOff className="w-3.5 h-3.5" /> Ocultar
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="rounded-full h-8 text-destructive hover:text-destructive"
                        onClick={() => window.confirm(`Cancelar "${ev.title}"? Os inscritos vão ver o evento como cancelado.`) && setStatus(ev, "cancelled")}
                      >
                        <Ban className="w-3.5 h-3.5" /> Cancelar evento
                      </Button>
                    </>
                  )}
                  {ev.seats_taken === 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="rounded-full h-8 text-destructive hover:text-destructive ml-auto"
                      onClick={() => deleteEvent(ev)}
                    >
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
      <Dialog open={!!editor} onOpenChange={(o) => !o && !saving && setEditor(null)}>
        <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editorTitle}</DialogTitle>
            <DialogDescription>
              {editor?.kind === "duplicate"
                ? "Copiámos tudo do evento anterior. Escolha a nova data e ajuste o que for preciso."
                : editor?.kind === "new" && events.length > 0
                  ? "O local, o preço e as instruções de pagamento vêm do último evento. Altere se precisar."
                  : "As pessoas só vêem o evento depois de publicado."}
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-4 sm:grid-cols-6">
            <div className="sm:col-span-6 space-y-1.5">
              <Label>Foto de capa</Label>
              {form.image_url ? (
                <div className="relative rounded-xl overflow-hidden border border-border">
                  <img src={form.image_url} alt="" className="w-full h-44 object-cover" />
                  <div className="absolute bottom-2 right-2 flex gap-2">
                    <label className="inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-full bg-background/90 backdrop-blur border border-border hover:bg-background cursor-pointer">
                      {uploadingImage ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ImagePlus className="w-3.5 h-3.5" />}
                      Trocar
                      <input
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        className="hidden"
                        onChange={(e) => { uploadImage(e.target.files?.[0]); e.target.value = ""; }}
                      />
                    </label>
                    <button
                      type="button"
                      className="text-xs font-medium px-3 py-1.5 rounded-full bg-background/90 backdrop-blur border border-border hover:text-destructive"
                      onClick={() => set("image_url", "")}
                    >
                      Remover
                    </button>
                  </div>
                </div>
              ) : (
                <label className="flex flex-col items-center justify-center gap-2 h-32 rounded-xl border-2 border-dashed border-border hover:border-primary/50 hover:bg-muted/40 cursor-pointer text-sm text-muted-foreground transition-smooth">
                  {uploadingImage ? <Loader2 className="w-5 h-5 animate-spin" /> : <ImagePlus className="w-5 h-5" />}
                  {uploadingImage ? "A enviar..." : "Escolher foto de capa (JPG, PNG ou WEBP, até 5 MB)"}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    className="hidden"
                    onChange={(e) => { uploadImage(e.target.files?.[0]); e.target.value = ""; }}
                  />
                </label>
              )}
              <p className="text-xs text-muted-foreground">Fica melhor uma foto horizontal (por exemplo 1600 x 900).</p>
            </div>

            <div className="sm:col-span-6 space-y-1.5">
              <Label htmlFor="ev-title">Título *</Label>
              <Input id="ev-title" value={form.title} onChange={(e) => set("title", e.target.value)} />
            </div>

            <div className="sm:col-span-2 space-y-1.5">
              <Label htmlFor="ev-date">Data *</Label>
              <Input
                id="ev-date"
                type="date"
                value={form.date}
                onChange={(e) => set("date", e.target.value)}
                className={editor?.kind === "duplicate" && !form.date ? "ring-2 ring-primary" : ""}
                autoFocus={editor?.kind === "duplicate"}
              />
            </div>
            <div className="sm:col-span-2 space-y-1.5">
              <Label htmlFor="ev-start">Começa às *</Label>
              <Input id="ev-start" type="time" value={form.start_time} onChange={(e) => set("start_time", e.target.value)} />
            </div>
            <div className="sm:col-span-2 space-y-1.5">
              <Label htmlFor="ev-end">Termina às</Label>
              <Input id="ev-end" type="time" value={form.end_time} onChange={(e) => set("end_time", e.target.value)} />
            </div>

            <div className="sm:col-span-6 space-y-1.5">
              <Label htmlFor="ev-loc">Local</Label>
              <Input
                id="ev-loc"
                placeholder="Ex.: Lisboa, ou Online"
                value={form.location}
                onChange={(e) => set("location", e.target.value)}
              />
            </div>

            <div className="sm:col-span-6 space-y-1.5">
              <Label htmlFor="ev-maps">Link do Google Maps</Label>
              <Input
                id="ev-maps"
                type="url"
                inputMode="url"
                placeholder="https://maps.app.goo.gl/..."
                value={form.maps_url}
                onChange={(e) => set("maps_url", e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                No Google Maps, procure o local, carregue em "Partilhar" e depois em "Copiar link".
                {form.maps_url.trim() && /^https:\/\//i.test(form.maps_url.trim()) && (
                  <> · <a href={form.maps_url.trim()} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Testar link</a></>
                )}
              </p>
            </div>

            <div className="sm:col-span-6 space-y-1.5">
              <Label htmlFor="ev-desc">Descrição</Label>
              <Textarea id="ev-desc" rows={4} value={form.description} onChange={(e) => set("description", e.target.value)} />
            </div>

            <div className="sm:col-span-2 space-y-1.5">
              <Label htmlFor="ev-price">Preço (€)</Label>
              <Input
                id="ev-price"
                inputMode="decimal"
                placeholder="0 = gratuito"
                value={form.price_eur}
                onChange={(e) => set("price_eur", e.target.value)}
              />
            </div>
            <div className="sm:col-span-2 space-y-1.5">
              <Label htmlFor="ev-cap">Vagas</Label>
              <Input
                id="ev-cap"
                inputMode="numeric"
                placeholder="Sem limite"
                value={form.capacity}
                onChange={(e) => set("capacity", e.target.value)}
              />
            </div>
            <div className="sm:col-span-2 space-y-1.5">
              <Label htmlFor="ev-deadline">Inscrições até</Label>
              <Input
                id="ev-deadline"
                type="datetime-local"
                value={form.registration_deadline}
                onChange={(e) => set("registration_deadline", e.target.value)}
              />
            </div>

            <div className="sm:col-span-6 flex items-center justify-between gap-4 rounded-xl border border-border px-4 py-3">
              <div>
                <Label htmlFor="ev-payday" className="cursor-pointer">Aceita pagamento no dia</Label>
                <p className="text-xs text-muted-foreground">Se estiver ligado, as pessoas vêem que podem pagar no próprio evento.</p>
              </div>
              <Switch id="ev-payday" checked={form.pay_on_day} onCheckedChange={(v) => set("pay_on_day", v)} />
            </div>

            <div className="sm:col-span-6 space-y-1.5">
              <Label htmlFor="ev-pay">Instruções de pagamento antecipado</Label>
              <Textarea
                id="ev-pay"
                rows={3}
                placeholder={"Ex.: MB WAY para 9XX XXX XXX ou transferência para o IBAN PT50 ...\nIndique o seu nome no descritivo."}
                value={form.payment_instructions}
                onChange={(e) => set("payment_instructions", e.target.value)}
              />
            </div>
            <div className="sm:col-span-6 space-y-1.5">
              <Label htmlFor="ev-private">Informação só para inscritos</Label>
              <Textarea
                id="ev-private"
                rows={2}
                placeholder="Ex.: link da sessão online, morada exacta, o que trazer."
                value={form.private_info}
                onChange={(e) => set("private_info", e.target.value)}
              />
            </div>
          </div>

          <DialogFooter className="gap-2 sm:gap-2">
            <Button variant="ghost" onClick={() => setEditor(null)} disabled={saving}>Cancelar</Button>
            {editor?.kind === "edit" && currentStatus !== "draft" ? (
              <Button onClick={() => save(currentStatus)} disabled={saving || uploadingImage}>
                {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                Guardar alterações
              </Button>
            ) : (
              <>
                <Button variant="outline" onClick={() => save("draft")} disabled={saving || uploadingImage}>
                  Guardar rascunho
                </Button>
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
