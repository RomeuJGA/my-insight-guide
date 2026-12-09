import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CalendarDays, Plus, Pencil, Users, Loader2, ArrowLeft, FileText, Check, X,
  Download, Trash2, ImagePlus, Eye, EyeOff, Ban,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  type EventItem, type EventStatus, type Registration, type RegistrationStatus,
  REGISTRATION_LABELS, REGISTRATION_CLASSES, fmtShort, fmtPrice, errorText, openProof,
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
  starts_at: string;
  ends_at: string;
  location: string;
  price_eur: string;
  payment_instructions: string;
  capacity: string;
  registration_deadline: string;
  image_url: string;
  status: EventStatus;
  private_info: string;
};

const EMPTY_FORM: FormState = {
  title: "", description: "", starts_at: "", ends_at: "", location: "", price_eur: "",
  payment_instructions: "", capacity: "", registration_deadline: "", image_url: "",
  status: "draft", private_info: "",
};

/** ISO -> valor de <input type="datetime-local"> na hora local */
const toLocalInput = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  const off = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - off).toISOString().slice(0, 16);
};
const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : null);

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

const AdminEvents = () => {
  const [events, setEvents] = useState<EventItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [editing, setEditing] = useState<EventItem | "new" | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);

  const [selected, setSelected] = useState<EventItem | null>(null);
  const [regs, setRegs] = useState<Registration[]>([]);
  const [regsLoading, setRegsLoading] = useState(false);
  const [emails, setEmails] = useState<Record<string, string>>({});
  const [busyReg, setBusyReg] = useState<string | null>(null);
  const [filter, setFilter] = useState<RegistrationStatus | "all">("all");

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

    if (Object.keys(emails).length === 0) {
      const { data: u } = await supabase.functions.invoke("admin-list-users");
      const map: Record<string, string> = {};
      for (const user of (u?.users ?? []) as { id: string; email: string }[]) map[user.id] = user.email;
      setEmails(map);
    }
  }, [emails]);

  // ---------- Editor ----------

  const openEditor = async (ev: EventItem | "new") => {
    if (ev === "new") {
      setForm(EMPTY_FORM);
    } else {
      const { data } = await supabase
        .from("event_private_info" as never)
        .select("info")
        .eq("event_id", ev.id)
        .maybeSingle();
      setForm({
        title: ev.title,
        description: ev.description ?? "",
        starts_at: toLocalInput(ev.starts_at),
        ends_at: toLocalInput(ev.ends_at),
        location: ev.location ?? "",
        price_eur: ev.price_eur === null ? "" : String(ev.price_eur),
        payment_instructions: ev.payment_instructions ?? "",
        capacity: ev.capacity === null ? "" : String(ev.capacity),
        registration_deadline: toLocalInput(ev.registration_deadline),
        image_url: ev.image_url ?? "",
        status: ev.status,
        private_info: (data as { info?: string } | null)?.info ?? "",
      });
    }
    setEditing(ev);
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

  const save = async () => {
    if (!form.title.trim()) return toast.error("Indique o título.");
    if (!form.starts_at) return toast.error("Indique a data e hora de início.");
    if (form.ends_at && form.ends_at < form.starts_at) return toast.error("O fim não pode ser antes do início.");
    if (form.registration_deadline && form.registration_deadline > form.starts_at) {
      return toast.error("O prazo de inscrição tem de ser antes do início do evento.");
    }
    const price = form.price_eur.trim() === "" ? null : Number(form.price_eur.replace(",", "."));
    if (price !== null && (Number.isNaN(price) || price < 0)) return toast.error("Preço inválido.");
    const capacity = form.capacity.trim() === "" ? null : parseInt(form.capacity, 10);
    if (capacity !== null && (Number.isNaN(capacity) || capacity < 1)) return toast.error("Número de vagas inválido.");

    const payload = {
      title: form.title.trim(),
      description: form.description.trim(),
      starts_at: fromLocalInput(form.starts_at),
      ends_at: fromLocalInput(form.ends_at),
      location: form.location.trim() || null,
      price_eur: price,
      payment_instructions: form.payment_instructions.trim() || null,
      capacity,
      registration_deadline: fromLocalInput(form.registration_deadline),
      image_url: form.image_url.trim() || null,
      status: form.status,
    };

    setSaving(true);
    let eventId: string;
    if (editing === "new") {
      const { data, error } = await supabase
        .from("events" as never)
        .insert(payload as never)
        .select("id")
        .single();
      if (error) { setSaving(false); return toast.error(errorText(error)); }
      eventId = (data as { id: string }).id;
    } else {
      eventId = (editing as EventItem).id;
      const { error } = await supabase.from("events" as never).update(payload as never).eq("id", eventId);
      if (error) { setSaving(false); return toast.error(errorText(error)); }
    }

    const { error: infoErr } = await supabase
      .from("event_private_info" as never)
      .upsert({ event_id: eventId, info: form.private_info.trim() } as never);
    setSaving(false);
    if (infoErr) toast.error(`Evento guardado, mas a informação reservada falhou: ${errorText(infoErr)}`);
    else toast.success("Evento guardado.");

    setEditing(null);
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

  const confirmReg = (reg: Registration) =>
    updateReg(reg, { status: "confirmed", rejection_reason: null }, "Inscrição confirmada.");

  const submitReject = async () => {
    if (!rejecting) return;
    await updateReg(
      rejecting,
      { status: "rejected", rejection_reason: rejectReason.trim() || null },
      "Inscrição recusada.",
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
    const header = ["Nome", "Email", "Telemóvel", "Estado", "Observações", "Inscrito em", "Comprovativo enviado em"];
    const lines = regs.map((r) => [
      r.full_name, emails[r.user_id] ?? "", r.phone ?? "", REGISTRATION_LABELS[r.status], r.notes ?? "",
      fmtShort(r.created_at), r.proof_uploaded_at ? fmtShort(r.proof_uploaded_at) : "",
    ].map(csvCell).join(";"));
    const csv = "﻿" + [header.map(csvCell).join(";"), ...lines].join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    const date = new Date(selected.starts_at).toISOString().slice(0, 10);
    a.href = url;
    a.download = `inscritos-${date}-${selected.title.toLowerCase().replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: regs.length };
    for (const r of regs) c[r.status] = (c[r.status] ?? 0) + 1;
    return c;
  }, [regs]);

  const visibleRegs = filter === "all" ? regs : regs.filter((r) => r.status === filter);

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
              {fmtShort(selected.starts_at)}
              {selected.capacity !== null && ` · ${counts.all - (counts.rejected ?? 0)}/${selected.capacity} vagas ocupadas`}
            </p>
          </div>
          <Button variant="outline" size="sm" className="rounded-full" onClick={exportCsv} disabled={regs.length === 0}>
            <Download className="w-4 h-4" /> Exportar CSV
          </Button>
        </div>

        <div className="flex flex-wrap gap-1.5 mb-5">
          {(["all", "proof_submitted", "pending_payment", "confirmed", "rejected"] as const).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setFilter(s)}
              className={`text-xs px-3 py-1.5 rounded-full border transition-smooth ${
                filter === s ? "bg-primary text-primary-foreground border-primary" : "border-border hover:bg-muted"
              }`}
            >
              {s === "all" ? "Todas" : REGISTRATION_LABELS[s]} ({counts[s] ?? 0})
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
                      {emails[r.user_id] ?? "…"}{r.phone && ` · ${r.phone}`}
                    </p>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Inscrito em {fmtShort(r.created_at)}
                      {r.proof_uploaded_at && ` · comprovativo em ${fmtShort(r.proof_uploaded_at)}`}
                    </p>
                  </div>
                  <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${REGISTRATION_CLASSES[r.status]}`}>
                    {REGISTRATION_LABELS[r.status]}
                  </span>
                </div>
                {r.notes && <p className="text-sm mt-2 whitespace-pre-line bg-muted/50 rounded-lg px-3 py-2">{r.notes}</p>}
                {r.status === "rejected" && r.rejection_reason && (
                  <p className="text-xs text-destructive mt-2">Motivo: {r.rejection_reason}</p>
                )}
                <div className="flex flex-wrap gap-1.5 mt-3">
                  {r.proof_path && (
                    <Button size="sm" variant="outline" className="rounded-full h-8" onClick={() => viewProof(r.proof_path!)}>
                      <FileText className="w-3.5 h-3.5" /> Comprovativo
                    </Button>
                  )}
                  {r.status !== "confirmed" && (
                    <Button size="sm" className="rounded-full h-8" disabled={busyReg === r.id} onClick={() => confirmReg(r)}>
                      <Check className="w-3.5 h-3.5" /> Confirmar
                    </Button>
                  )}
                  {r.status !== "rejected" && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="rounded-full h-8"
                      disabled={busyReg === r.id}
                      onClick={() => { setRejecting(r); setRejectReason(""); }}
                    >
                      <X className="w-3.5 h-3.5" /> Recusar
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
              <DialogTitle>Recusar inscrição</DialogTitle>
              <DialogDescription>
                {rejecting?.full_name}. O motivo aparece à pessoa, que pode enviar um novo comprovativo.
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
  return (
    <section className="rounded-2xl border border-border bg-card p-6">
      <div className="flex items-center gap-3 mb-6">
        <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center">
          <CalendarDays className="w-5 h-5 text-primary" />
        </div>
        <div className="flex-1">
          <h2 className="font-serif text-xl">Eventos</h2>
          <p className="text-sm text-muted-foreground">Crie eventos e verifique os comprovativos de pagamento.</p>
        </div>
        <Button size="sm" className="rounded-full" onClick={() => openEditor("new")}>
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
              <li key={ev.id} className={`py-4 ${past ? "opacity-60" : ""}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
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
                  <Button size="sm" variant="outline" className="rounded-full h-8" onClick={() => openEditor(ev)}>
                    <Pencil className="w-3.5 h-3.5" /> Editar
                  </Button>
                  {ev.status === "draft" && (
                    <Button size="sm" variant="outline" className="rounded-full h-8" onClick={() => setStatus(ev, "published")}>
                      <Eye className="w-3.5 h-3.5" /> Publicar
                    </Button>
                  )}
                  {ev.status === "published" && (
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
      <Dialog open={!!editing} onOpenChange={(o) => !o && !saving && setEditing(null)}>
        <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editing === "new" ? "Novo evento" : "Editar evento"}</DialogTitle>
            <DialogDescription>As pessoas só vêem o evento depois de publicado.</DialogDescription>
          </DialogHeader>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2 space-y-1.5">
              <Label htmlFor="ev-title">Título</Label>
              <Input id="ev-title" value={form.title} onChange={(e) => set("title", e.target.value)} />
            </div>
            <div className="sm:col-span-2 space-y-1.5">
              <Label htmlFor="ev-desc">Descrição</Label>
              <Textarea id="ev-desc" rows={5} value={form.description} onChange={(e) => set("description", e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ev-start">Início</Label>
              <Input id="ev-start" type="datetime-local" value={form.starts_at} onChange={(e) => set("starts_at", e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ev-end">Fim <span className="text-muted-foreground font-normal">(opcional)</span></Label>
              <Input id="ev-end" type="datetime-local" value={form.ends_at} onChange={(e) => set("ends_at", e.target.value)} />
            </div>
            <div className="sm:col-span-2 space-y-1.5">
              <Label htmlFor="ev-loc">Local</Label>
              <Input
                id="ev-loc"
                placeholder="Ex.: Lisboa (a morada exacta segue para os confirmados) ou Online"
                value={form.location}
                onChange={(e) => set("location", e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ev-price">Preço (€)</Label>
              <Input
                id="ev-price"
                inputMode="decimal"
                placeholder="0 = gratuito; vazio = não mostrar"
                value={form.price_eur}
                onChange={(e) => set("price_eur", e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ev-cap">Vagas <span className="text-muted-foreground font-normal">(vazio = sem limite)</span></Label>
              <Input id="ev-cap" inputMode="numeric" value={form.capacity} onChange={(e) => set("capacity", e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ev-deadline">Inscrições até <span className="text-muted-foreground font-normal">(opcional)</span></Label>
              <Input
                id="ev-deadline"
                type="datetime-local"
                value={form.registration_deadline}
                onChange={(e) => set("registration_deadline", e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ev-status">Estado</Label>
              <select
                id="ev-status"
                value={form.status}
                onChange={(e) => set("status", e.target.value as EventStatus)}
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              >
                <option value="draft">Rascunho (não visível)</option>
                <option value="published">Publicado</option>
                <option value="cancelled">Cancelado</option>
              </select>
            </div>
            <div className="sm:col-span-2 space-y-1.5">
              <Label htmlFor="ev-pay">Instruções de pagamento</Label>
              <Textarea
                id="ev-pay"
                rows={3}
                placeholder={"Ex.: MB WAY para 9XX XXX XXX ou transferência para o IBAN PT50 ...\nIndique o seu nome no descritivo."}
                value={form.payment_instructions}
                onChange={(e) => set("payment_instructions", e.target.value)}
              />
            </div>
            <div className="sm:col-span-2 space-y-1.5">
              <Label htmlFor="ev-private">Informação só para confirmados <span className="text-muted-foreground font-normal">(opcional)</span></Label>
              <Textarea
                id="ev-private"
                rows={2}
                placeholder="Ex.: link da sessão online, morada exacta, o que trazer."
                value={form.private_info}
                onChange={(e) => set("private_info", e.target.value)}
              />
            </div>
            <div className="sm:col-span-2 space-y-1.5">
              <Label>Imagem <span className="text-muted-foreground font-normal">(opcional)</span></Label>
              <div className="flex items-center gap-3">
                {form.image_url && <img src={form.image_url} alt="" className="h-16 w-28 object-cover rounded-lg border" />}
                <label className="inline-flex items-center gap-1.5 text-sm px-3 py-2 rounded-full border border-border hover:bg-muted cursor-pointer">
                  {uploadingImage ? <Loader2 className="w-4 h-4 animate-spin" /> : <ImagePlus className="w-4 h-4" />}
                  {form.image_url ? "Trocar imagem" : "Enviar imagem"}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    className="hidden"
                    onChange={(e) => { uploadImage(e.target.files?.[0]); e.target.value = ""; }}
                  />
                </label>
                {form.image_url && (
                  <button type="button" className="text-sm text-muted-foreground hover:text-destructive" onClick={() => set("image_url", "")}>
                    Remover
                  </button>
                )}
              </div>
            </div>
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditing(null)} disabled={saving}>Cancelar</Button>
            <Button onClick={save} disabled={saving || uploadingImage}>
              {saving && <Loader2 className="w-4 h-4 animate-spin" />}
              Guardar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
};

export default AdminEvents;
