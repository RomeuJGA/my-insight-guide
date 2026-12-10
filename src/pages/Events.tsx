import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  ArrowLeft, CalendarDays, MapPin, Users, Euro, Upload, FileText, Loader2,
  XCircle, Info, CheckCircle2, Clock,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useProfile } from "@/hooks/useProfile";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  type EventItem, type Registration,
  PAYMENT_LABELS, PAYMENT_CLASSES, REGISTERED_BADGE, PROOF_ACCEPT, isValidEmail, isValidPhone,
  fmtDateTime, fmtShort, fmtPrice, canCancel, cancelDeadline, registrationOpen, seatsLeft,
  errorText, validateProofFile, uploadProof, openProof,
} from "@/lib/events";

type PrivateInfo = { event_id: string; info: string };

const Events = () => {
  const navigate = useNavigate();
  const { user, loading: authLoading } = useAuth();
  const { profile } = useProfile();

  const [events, setEvents] = useState<EventItem[]>([]);
  const [regs, setRegs] = useState<Registration[]>([]);
  const [privateInfo, setPrivateInfo] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);

  const [registering, setRegistering] = useState<EventItem | null>(null);
  const [form, setForm] = useState({ full_name: "", email: "", phone: "", notes: "" });
  const [submitting, setSubmitting] = useState(false);

  const [uploadingId, setUploadingId] = useState<string | null>(null);
  const fileInputs = useRef<Record<string, HTMLInputElement | null>>({});

  const [cancelling, setCancelling] = useState<Registration | null>(null);
  const [cancelBusy, setCancelBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const [evRes, regRes, infoRes] = await Promise.all([
      supabase.rpc("list_events" as never),
      supabase.from("event_registrations" as never).select("*").order("created_at", { ascending: false }),
      supabase.from("event_private_info" as never).select("event_id, info"),
    ]);
    if (evRes.error || regRes.error) {
      toast.error("Não foi possível carregar os eventos.");
    } else {
      setEvents((evRes.data ?? []) as unknown as EventItem[]);
      setRegs((regRes.data ?? []) as unknown as Registration[]);
      const map: Record<string, string> = {};
      for (const row of ((infoRes.data ?? []) as unknown as PrivateInfo[])) {
        if (row.info?.trim()) map[row.event_id] = row.info;
      }
      setPrivateInfo(map);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      navigate("/auth");
      return;
    }
    load();
  }, [user, authLoading, navigate, load]);

  const eventById = useMemo(() => Object.fromEntries(events.map((e) => [e.id, e])), [events]);
  const regByEvent = useMemo(() => Object.fromEntries(regs.map((r) => [r.event_id, r])), [regs]);

  const upcoming = useMemo(
    () => events.filter((e) => e.status === "published" && new Date(e.starts_at).getTime() > Date.now()),
    [events],
  );

  const myRegs = useMemo(
    () => regs
      .filter((r) => eventById[r.event_id])
      .sort((a, b) => +new Date(eventById[a.event_id].starts_at) - +new Date(eventById[b.event_id].starts_at)),
    [regs, eventById],
  );

  const openRegister = (ev: EventItem) => {
    // Reaproveita os dados da última inscrição, se houver.
    const last = regs[0];
    setForm({
      full_name: last?.full_name ?? profile?.full_name ?? "",
      email: last?.email ?? user?.email ?? "",
      phone: last?.phone ?? "",
      notes: "",
    });
    setRegistering(ev);
  };

  const submitRegistration = async () => {
    if (!registering) return;
    if (form.full_name.trim().length < 2) {
      toast.error("Indique o seu nome completo.");
      return;
    }
    if (!isValidEmail(form.email)) {
      toast.error("Indique um email válido.");
      return;
    }
    if (!isValidPhone(form.phone)) {
      toast.error("Indique um número de telemóvel válido.");
      return;
    }
    setSubmitting(true);
    const { error } = await supabase.rpc("register_for_event" as never, {
      _event_id: registering.id,
      _full_name: form.full_name.trim(),
      _email: form.email.trim(),
      _phone: form.phone.trim(),
      _notes: form.notes.trim() || null,
    } as never);
    setSubmitting(false);
    if (error) {
      toast.error(errorText(error));
      return;
    }
    toast.success("Está inscrito! Veja abaixo como pagar.");
    setRegistering(null);
    await load();
    document.getElementById("minhas-inscricoes")?.scrollIntoView({ behavior: "smooth" });
  };

  const onFileChosen = async (reg: Registration, file: File | undefined) => {
    if (!file || !user) return;
    const problem = validateProofFile(file);
    if (problem) {
      toast.error(problem);
      return;
    }
    setUploadingId(reg.id);
    try {
      await uploadProof(user.id, reg, file);
      toast.success("Comprovativo enviado. Obrigado!");
      await load();
    } catch (err) {
      toast.error(errorText(err, "Não foi possível enviar o comprovativo."));
    } finally {
      setUploadingId(null);
      const input = fileInputs.current[reg.id];
      if (input) input.value = "";
    }
  };

  const confirmCancel = async () => {
    if (!cancelling) return;
    setCancelBusy(true);
    const { data, error } = await supabase.rpc("cancel_registration" as never, {
      _registration_id: cancelling.id,
    } as never);
    if (error) {
      setCancelBusy(false);
      toast.error(errorText(error));
      return;
    }
    const proofPath = data as unknown as string | null;
    if (proofPath) await supabase.storage.from("event-proofs").remove([proofPath]);
    setCancelBusy(false);
    setCancelling(null);
    toast.success("Inscrição cancelada.");
    load();
  };

  const viewProof = async (path: string) => {
    try {
      await openProof(path);
    } catch (err) {
      toast.error(errorText(err, "Não foi possível abrir o comprovativo."));
    }
  };

  return (
    <main className="min-h-screen bg-background">
      <Navbar />
      <section className="pt-28 pb-20">
        <div className="container max-w-3xl">
          <Link
            to="/"
            className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground transition-smooth mb-6"
          >
            <ArrowLeft className="w-4 h-4" />
            Voltar
          </Link>

          <header className="mb-10">
            <p className="text-sm font-medium text-primary uppercase tracking-wider mb-3">Área privada</p>
            <h1 className="font-serif text-3xl md:text-5xl mb-3">Eventos</h1>
            <p className="text-muted-foreground">
              Inscreva-se nos próximos eventos e envie aqui o comprovativo de pagamento.
              O pagamento é feito fora do site, de acordo com as instruções de cada evento.
            </p>
          </header>

          {loading ? (
            <div className="space-y-4">
              <Skeleton className="h-40 w-full rounded-2xl" />
              <Skeleton className="h-40 w-full rounded-2xl" />
            </div>
          ) : (
            <>
              {/* ---------- As minhas inscrições ---------- */}
              {myRegs.length > 0 && (
                <section id="minhas-inscricoes" className="mb-14 scroll-mt-24">
                  <h2 className="font-serif text-2xl mb-4">As minhas inscrições</h2>
                  <div className="space-y-4">
                    {myRegs.map((reg) => {
                      const ev = eventById[reg.event_id];
                      const past = new Date(ev.starts_at).getTime() < Date.now();
                      const needsProof = reg.payment_status === "unpaid" || reg.payment_status === "proof_rejected";
                      const cancellable = !past && canCancel(ev);
                      return (
                        <article key={reg.id} className="rounded-2xl border border-border bg-card p-5 md:p-6">
                          <div className="flex flex-wrap items-start justify-between gap-3 mb-2">
                            <div>
                              <h3 className="font-serif text-xl">{ev.title}</h3>
                              <p className="text-sm text-muted-foreground first-letter:uppercase">{fmtDateTime(ev.starts_at)}</p>
                              {(ev.location || ev.maps_url) && (
                                <p className="text-sm text-muted-foreground flex items-center gap-1.5 mt-0.5">
                                  <MapPin className="w-3.5 h-3.5 shrink-0" />
                                  {ev.location}
                                  {ev.maps_url && (
                                    <a href={ev.maps_url} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">
                                      {ev.location ? "· Ver no mapa" : "Ver no mapa"}
                                    </a>
                                  )}
                                </p>
                              )}
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${REGISTERED_BADGE}`}>Inscrito</span>
                              <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${PAYMENT_CLASSES[reg.payment_status]}`}>
                                {PAYMENT_LABELS[reg.payment_status]}
                              </span>
                            </div>
                          </div>

                          {ev.status === "cancelled" && (
                            <p className="mt-3 text-sm rounded-xl bg-destructive/10 text-destructive px-4 py-3">
                              Este evento foi cancelado. Entraremos em contacto consigo.
                            </p>
                          )}

                          {reg.payment_status === "proof_rejected" && (
                            <p className="mt-3 text-sm rounded-xl bg-destructive/10 text-destructive px-4 py-3">
                              O comprovativo enviado não foi aceite. Continua inscrito.
                              {reg.rejection_reason && <><br /><strong>Motivo:</strong> {reg.rejection_reason}</>}
                            </p>
                          )}

                          {needsProof && ev.status === "published" && (
                            <div className="mt-4 rounded-xl bg-muted/60 px-4 py-3 text-sm">
                              <p className="font-medium mb-1">Como pagar</p>
                              {fmtPrice(ev.price_eur) && <p className="mb-1">Valor: <strong>{fmtPrice(ev.price_eur)}</strong></p>}
                              {ev.payment_instructions?.trim() && (
                                <p className="whitespace-pre-line text-muted-foreground">{ev.payment_instructions}</p>
                              )}
                              <p className="mt-2 text-muted-foreground">
                                {ev.pay_on_day
                                  ? "Pode pagar antes e enviar aqui o comprovativo, ou pagar no dia do evento."
                                  : "Envie aqui o comprovativo depois de pagar."}
                              </p>
                            </div>
                          )}

                          {reg.payment_status === "proof_submitted" && (
                            <p className="mt-4 text-sm text-muted-foreground flex items-center gap-2">
                              <Clock className="w-4 h-4 shrink-0" /> Recebemos o seu comprovativo
                              {reg.proof_uploaded_at && ` (${fmtShort(reg.proof_uploaded_at)})`}. Vamos confirmar o pagamento.
                            </p>
                          )}

                          {reg.payment_status === "paid" && (
                            <p className="mt-4 text-sm flex items-center gap-2 text-green-700 dark:text-green-400">
                              <CheckCircle2 className="w-4 h-4 shrink-0" /> Pagamento confirmado. Até breve!
                            </p>
                          )}

                          {privateInfo[ev.id] && ev.status === "published" && (
                            <div className="mt-3 rounded-xl bg-muted/60 px-4 py-3 text-sm">
                              <p className="font-medium mb-1">Informação para os participantes</p>
                              <p className="whitespace-pre-line text-muted-foreground break-words">{privateInfo[ev.id]}</p>
                            </div>
                          )}

                          <div className="mt-5 flex flex-wrap items-center gap-2">
                            {reg.payment_status !== "paid" && ev.status === "published" && !past && (
                              <>
                                <input
                                  ref={(el) => { fileInputs.current[reg.id] = el; }}
                                  type="file"
                                  accept={PROOF_ACCEPT}
                                  className="hidden"
                                  onChange={(e) => onFileChosen(reg, e.target.files?.[0])}
                                />
                                <Button
                                  size="sm"
                                  variant={needsProof && !ev.pay_on_day ? "default" : "outline"}
                                  disabled={uploadingId === reg.id}
                                  onClick={() => fileInputs.current[reg.id]?.click()}
                                  className="rounded-full"
                                >
                                  {uploadingId === reg.id
                                    ? <Loader2 className="w-4 h-4 animate-spin" />
                                    : <Upload className="w-4 h-4" />}
                                  {reg.proof_path ? "Substituir comprovativo" : "Enviar comprovativo"}
                                </Button>
                              </>
                            )}
                            {reg.proof_path && (
                              <Button size="sm" variant="ghost" className="rounded-full" onClick={() => viewProof(reg.proof_path!)}>
                                <FileText className="w-4 h-4" /> Ver comprovativo
                              </Button>
                            )}
                            {cancellable && (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="rounded-full text-destructive hover:text-destructive ml-auto"
                                onClick={() => setCancelling(reg)}
                              >
                                <XCircle className="w-4 h-4" /> Cancelar inscrição
                              </Button>
                            )}
                          </div>

                          {!past && ev.status === "published" && (
                            <p className="mt-3 text-xs text-muted-foreground">
                              {cancellable
                                ? `Pode cancelar até ${fmtShort(cancelDeadline(ev).toISOString())} (24 horas antes do evento).`
                                : "Já não é possível cancelar: faltam menos de 24 horas para o evento."}
                            </p>
                          )}
                          {needsProof && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              Aceitamos PDF, JPG, PNG ou WEBP, até 5 MB.
                            </p>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* ---------- Próximos eventos ---------- */}
              <section>
                <h2 className="font-serif text-2xl mb-4">Próximos eventos</h2>
                {upcoming.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-border p-10 text-center text-muted-foreground">
                    <CalendarDays className="w-8 h-8 mx-auto mb-3 opacity-60" />
                    De momento não há eventos agendados. Volte em breve.
                  </div>
                ) : (
                  <div className="space-y-5">
                    {upcoming.map((ev) => {
                      const mine = regByEvent[ev.id];
                      const left = seatsLeft(ev);
                      const open = registrationOpen(ev);
                      return (
                        <article key={ev.id} className="rounded-2xl border border-border bg-card overflow-hidden">
                          {ev.image_url && (
                            <img src={ev.image_url} alt="" className="w-full h-48 md:h-56 object-cover" loading="lazy" />
                          )}
                          <div className="p-5 md:p-6">
                            <h3 className="font-serif text-2xl mb-3">{ev.title}</h3>
                            <ul className="text-sm text-muted-foreground space-y-1.5 mb-4">
                              <li className="flex items-start gap-2">
                                <CalendarDays className="w-4 h-4 mt-0.5 shrink-0" />
                                <span>
                                  {fmtDateTime(ev.starts_at)}
                                  {ev.ends_at && ` - ${new Date(ev.ends_at).toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" })}`}
                                </span>
                              </li>
                              {(ev.location || ev.maps_url) && (
                                <li className="flex items-start gap-2">
                                  <MapPin className="w-4 h-4 mt-0.5 shrink-0" />
                                  <span>
                                    {ev.location}
                                    {ev.maps_url && (
                                      <>
                                        {ev.location && " · "}
                                        <a href={ev.maps_url} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">
                                          Ver no mapa
                                        </a>
                                      </>
                                    )}
                                  </span>
                                </li>
                              )}
                              {fmtPrice(ev.price_eur) && (
                                <li className="flex items-start gap-2">
                                  <Euro className="w-4 h-4 mt-0.5 shrink-0" />
                                  {fmtPrice(ev.price_eur)}
                                  {Number(ev.price_eur) > 0 && ev.pay_on_day && " · pode pagar no dia"}
                                </li>
                              )}
                              {left !== null && (
                                <li className="flex items-start gap-2">
                                  <Users className="w-4 h-4 mt-0.5 shrink-0" />
                                  {left === 0 ? "Esgotado" : `${left} ${left === 1 ? "vaga" : "vagas"} disponíveis`}
                                </li>
                              )}
                              {ev.registration_deadline && (
                                <li className="flex items-start gap-2">
                                  <Clock className="w-4 h-4 mt-0.5 shrink-0" />
                                  Inscrições até {fmtShort(ev.registration_deadline)}
                                </li>
                              )}
                            </ul>
                            {ev.description && (
                              <p className="whitespace-pre-line text-foreground/90 mb-5">{ev.description}</p>
                            )}
                            {mine ? (
                              <a
                                href="#minhas-inscricoes"
                                className="inline-flex items-center gap-2 text-sm font-medium text-primary"
                              >
                                <CheckCircle2 className="w-4 h-4" /> Já está inscrito · {PAYMENT_LABELS[mine.payment_status]}
                              </a>
                            ) : open ? (
                              <Button className="rounded-full" onClick={() => openRegister(ev)}>
                                Inscrever-me
                              </Button>
                            ) : (
                              <p className="text-sm text-muted-foreground flex items-center gap-2">
                                <Info className="w-4 h-4" />
                                {left === 0 ? "Este evento está esgotado." : "As inscrições estão fechadas."}
                              </p>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </section>

      {/* ---------- Formulário de inscrição ---------- */}
      <Dialog open={!!registering} onOpenChange={(o) => !o && !submitting && setRegistering(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="font-serif text-2xl">Inscrição</DialogTitle>
            <DialogDescription>
              {registering?.title}
              {registering && <><br />{fmtDateTime(registering.starts_at)}</>}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="reg-name">Nome completo</Label>
              <Input
                id="reg-name"
                autoComplete="name"
                required
                value={form.full_name}
                maxLength={120}
                onChange={(e) => setForm((f) => ({ ...f, full_name: e.target.value }))}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="reg-email">Email</Label>
              <Input
                id="reg-email"
                type="email"
                autoComplete="email"
                required
                value={form.email}
                maxLength={254}
                onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="reg-phone">Telemóvel</Label>
              <Input
                id="reg-phone"
                type="tel"
                autoComplete="tel"
                required
                placeholder="9XX XXX XXX"
                value={form.phone}
                maxLength={30}
                onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="reg-notes">Observações <span className="text-muted-foreground font-normal">(opcional)</span></Label>
              <Textarea
                id="reg-notes"
                rows={3}
                value={form.notes}
                maxLength={1000}
                onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
              />
            </div>
            {registering && (
              <p className="text-xs text-muted-foreground rounded-xl bg-muted/60 px-3 py-2.5">
                {registering.pay_on_day
                  ? "Pode pagar antes (e enviar o comprovativo nesta página) ou pagar no dia."
                  : "Depois de se inscrever, envie o comprovativo de pagamento nesta página."}{" "}
                Pode cancelar a inscrição até {fmtShort(cancelDeadline(registering).toISOString())} (24 horas antes do evento).
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRegistering(null)} disabled={submitting}>Voltar</Button>
            <Button onClick={submitRegistration} disabled={submitting} className="rounded-full">
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              Confirmar inscrição
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ---------- Confirmar cancelamento ---------- */}
      <AlertDialog open={!!cancelling} onOpenChange={(o) => !o && !cancelBusy && setCancelling(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancelar a inscrição?</AlertDialogTitle>
            <AlertDialogDescription>
              {cancelling && eventById[cancelling.event_id]?.title}. A inscrição e o comprovativo enviado
              serão apagados. Se já pagou, contacte-nos para tratar do reembolso.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={cancelBusy}>Manter inscrição</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); confirmCancel(); }}
              disabled={cancelBusy}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {cancelBusy && <Loader2 className="w-4 h-4 animate-spin" />}
              Cancelar inscrição
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Footer />
    </main>
  );
};

export default Events;
