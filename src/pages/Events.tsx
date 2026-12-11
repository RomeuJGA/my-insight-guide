import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  ArrowLeft, CalendarDays, MapPin, Users, Upload, FileText, Loader2,
  XCircle, Info, CheckCircle2, Clock, Lock, Repeat, ArrowRightLeft, Eye, ChevronDown,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useProfile } from "@/hooks/useProfile";
import Navbar from "@/components/Navbar";
import EventAccessGate from "@/components/EventAccessGate";
import { useEventAccess } from "@/hooks/useEventAccess";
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
import { rememberReturnTo } from "@/lib/returnTo";
import {
  type EventItem, type EventPart, type Registration, type EventsData, type Subscription,
  PAYMENT_LABELS, PAYMENT_CLASSES, REGISTERED_BADGE, PROOF_ACCEPT,
  loadEventsData, visibleOptions, deadlineLabel, fmtShort, fmtPrice, describePartSchedule, partSessions, linkAvailableFrom,
  optionParts, optionAvailable, sharedSchedule, changeDeadline, canChange, partSeatsLeft,
  isValidPhone, errorText, validateProofFile, uploadProof, openProof, sendEventEmail,
} from "@/lib/events";
import { Switch } from "@/components/ui/switch";

type PrivateInfo = { part_id: string; info: string };

const EMPTY: EventsData = { events: [], parts: [], options: [], seats: {}, hasInfo: {}, qualified: new Set() };

/** Torna os links do texto clicáveis (ex.: link Zoom). */
const Linkify = ({ text }: { text: string }) => (
  <>
    {text.split(/(https?:\/\/[^\s]+)/g).map((chunk, i) =>
      /^https?:\/\//.test(chunk) ? (
        <a key={i} href={chunk} target="_blank" rel="noopener noreferrer" className="text-primary underline break-all">
          {chunk}
        </a>
      ) : (
        <span key={i}>{chunk}</span>
      ),
    )}
  </>
);

/** Data partilhada por todas as partes, mostrada uma só vez por cima delas. */
const SharedDate = ({ parts }: { parts: EventPart[] }) => {
  const shared = sharedSchedule(parts);
  if (!shared) return null;
  return (
    <p className="text-sm text-muted-foreground flex items-start gap-1.5 mb-3">
      {parts[0].recurrence === "weekly" ? <Repeat className="w-3.5 h-3.5 mt-0.5 shrink-0" /> : <CalendarDays className="w-3.5 h-3.5 mt-0.5 shrink-0" />}
      <span className="first-letter:uppercase">{shared}</span>
    </p>
  );
};

const PartLine = ({ part, seatsLeft, hideDate }: { part: EventPart; seatsLeft?: number | null; hideDate?: boolean }) => (
  <li className="text-sm">
    <p className="font-medium text-foreground">{part.name}</p>
    {!hideDate && (
      <p className="text-muted-foreground flex items-start gap-1.5 mt-0.5">
        {part.recurrence === "weekly" ? <Repeat className="w-3.5 h-3.5 mt-0.5 shrink-0" /> : <CalendarDays className="w-3.5 h-3.5 mt-0.5 shrink-0" />}
        <span className="first-letter:uppercase">{describePartSchedule(part)}</span>
      </p>
    )}
    {(part.location || part.maps_url) && (
      <p className="text-muted-foreground flex items-start gap-1.5 mt-0.5">
        <MapPin className="w-3.5 h-3.5 mt-0.5 shrink-0" />
        <span>
          {part.location}
          {part.maps_url && (
            <>
              {part.location && " · "}
              <a href={part.maps_url} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">Ver no mapa</a>
            </>
          )}
        </span>
      </p>
    )}
    {seatsLeft !== undefined && seatsLeft !== null && (
      <p className="text-muted-foreground flex items-center gap-1.5 mt-0.5">
        <Users className="w-3.5 h-3.5 shrink-0" />
        {seatsLeft === 0 ? "Esgotado" : `${seatsLeft} ${seatsLeft === 1 ? "vaga" : "vagas"}`}
      </p>
    )}
  </li>
);

const TZ = "Europe/Lisbon";
const monthKey = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit" });
const monthName = (d: Date) => {
  const m = d.toLocaleDateString("pt-PT", { timeZone: TZ, month: "long" });
  const y = d.toLocaleDateString("pt-PT", { timeZone: TZ, year: "numeric" });
  const label = m.charAt(0).toUpperCase() + m.slice(1);
  return y === new Date().toLocaleDateString("pt-PT", { timeZone: TZ, year: "numeric" }) ? label : `${label} ${y}`;
};

/** Datas resumidas de um evento: "sábado, 9 de janeiro" ou "6 a 27 de janeiro". */
const dateRange = (sessions: Date[]) => {
  if (!sessions.length) return "";
  const sorted = [...sessions].sort((a, b) => +a - +b);
  const a = sorted[0], b = sorted[sorted.length - 1];
  const dayKey = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: TZ });
  if (dayKey(a) === dayKey(b)) {
    return a.toLocaleDateString("pt-PT", { timeZone: TZ, weekday: "long", day: "numeric", month: "long" });
  }
  const dm = (d: Date) => d.toLocaleDateString("pt-PT", { timeZone: TZ, day: "numeric", month: "long" });
  if (monthKey(a) === monthKey(b)) {
    return `${a.toLocaleDateString("pt-PT", { timeZone: TZ, day: "numeric" })} a ${dm(b)}`;
  }
  return `${dm(a)} a ${dm(b)}`;
};

/** A partir de quantos eventos a lista fica compacta e com filtro por mês. */
const COMPACT_FROM = 3;

const Events = () => {
  const navigate = useNavigate();
  // Pré-visualização de um rascunho (só o administrador consegue ler rascunhos).
  const [searchParams] = useSearchParams();
  const previewId = searchParams.get("previsualizar");
  const focusId = searchParams.get("evento"); // link partilhado de um evento
  const [previewTitle, setPreviewTitle] = useState<string | null>(null);
  const { access, loading: accessLoading, refresh: refreshAccess } = useEventAccess();
  const { user, loading: authLoading } = useAuth();
  const { profile } = useProfile();

  const [data, setData] = useState<EventsData>(EMPTY);
  const [regs, setRegs] = useState<Registration[]>([]);
  const [privateInfo, setPrivateInfo] = useState<Record<string, string>>({});
  const [accessName, setAccessName] = useState(""); // nome dado no pedido de acesso
  const [loading, setLoading] = useState(true);

  const [registering, setRegistering] = useState<EventItem | null>(null);
  const [form, setForm] = useState({ option_id: "", full_name: "", email: "", phone: "", notes: "", auto_renew: false });
  const [subs, setSubs] = useState<Subscription[]>([]);
  const [busySub, setBusySub] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [editDetails, setEditDetails] = useState(false); // mostrar os campos de nome e telemóvel

  const [changing, setChanging] = useState<Registration | null>(null);
  const [newOption, setNewOption] = useState("");
  const [changeBusy, setChangeBusy] = useState(false);

  const [uploadingId, setUploadingId] = useState<string | null>(null);
  const fileInputs = useRef<Record<string, HTMLInputElement | null>>({});

  const [cancelling, setCancelling] = useState<Registration | null>(null);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [monthFilter, setMonthFilter] = useState("all");
  const [showPastRegs, setShowPastRegs] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [highlight, setHighlight] = useState<string | null>(null);
  const toggleExpanded = (id: string) => setExpanded((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      // Só as inscrições da própria pessoa (um administrador pode ler todas, mas aqui só vê as suas).
      const { data: sess } = await supabase.auth.getSession();
      const uid = sess.session?.user.id ?? "";
      // Inscrições feitas pelo administrador com o email desta conta passam a ser desta pessoa.
      if (uid) await supabase.rpc("claim_my_registrations" as never);
      const [d, regRes, infoRes, subRes, accRes] = await Promise.all([
        loadEventsData(),
        supabase.from("event_registrations" as never).select("*").eq("user_id", uid).order("created_at", { ascending: false }),
        supabase.from("event_part_private" as never).select("part_id, info"),
        supabase.from("event_subscriptions" as never).select("*").eq("user_id", uid),
        supabase.from("event_access" as never).select("full_name").eq("user_id", uid).maybeSingle(),
      ]);
      setAccessName(((accRes.data ?? null) as { full_name: string | null } | null)?.full_name?.trim() ?? "");
      if (regRes.error) throw regRes.error;
      // O rascunho em pré-visualização é mostrado como se estivesse publicado.
      const draft = previewId ? d.events.find((e) => e.id === previewId && e.status === "draft") : undefined;
      if (draft) {
        d.events = d.events.map((e) => (e.id === draft.id ? { ...e, status: "published" } : e));
        setPreviewTitle(draft.title);
      } else {
        setPreviewTitle(null);
      }
      setData(d);
      setRegs((regRes.data ?? []) as unknown as Registration[]);
      const map: Record<string, string> = {};
      for (const row of ((infoRes.data ?? []) as unknown as PrivateInfo[])) {
        if (row.info?.trim()) map[row.part_id] = row.info;
      }
      setPrivateInfo(map);
      setSubs((subRes.data ?? []) as unknown as Subscription[]);
    } catch {
      toast.error("Não foi possível carregar os eventos.");
    }
    setLoading(false);
  }, [previewId]);

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      // Guarda o link (ex.: de um evento partilhado) para voltar depois de entrar.
      rememberReturnTo(window.location.pathname + window.location.search);
      navigate("/auth");
      return;
    }
    load();
    // Só recarrega quando muda a pessoa, não a cada renovação automática da sessão.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, authLoading, navigate, load]);

  const { events, parts, options, seats, hasInfo, qualified } = data;
  const eventById = useMemo(() => Object.fromEntries(events.map((e) => [e.id, e])), [events]);
  const partsById = useMemo(() => Object.fromEntries(parts.map((p) => [p.id, p])), [parts]);
  const optionById = useMemo(() => Object.fromEntries(options.map((o) => [o.id, o])), [options]);
  const regByEvent = useMemo(() => Object.fromEntries(regs.map((r) => [r.event_id, r])), [regs]);

  const partsOf = useCallback((eventId: string) => parts.filter((p) => p.event_id === eventId), [parts]);
  const activeOptionsOf = useCallback(
    (eventId: string) => visibleOptions(options.filter((o) => o.event_id === eventId && o.active), qualified),
    [options, qualified],
  );

  /** Fim da última sessão do evento: até lá o evento aparece na lista. */
  const eventLastSession = useCallback((eventId: string) => {
    const times = partsOf(eventId).flatMap((p) => partSessions(p).map((d) => +d));
    return times.length ? Math.max(...times) : 0;
  }, [partsOf]);

  const upcoming = useMemo(
    () => events
      .filter((e) => e.status === "published" && eventLastSession(e.id) > Date.now())
      // Em pré-visualização, o rascunho aparece primeiro.
      .sort((a, b) => Number(previewTitle !== null && b.id === previewId) - Number(previewTitle !== null && a.id === previewId)),
    [events, eventLastSession, previewId, previewTitle],
  );

  // Lista compacta e filtro por mês quando há vários eventos.
  const compact = upcoming.length > COMPACT_FROM;
  const firstSession = useCallback((eventId: string) => {
    const t = partsOf(eventId).flatMap((p) => partSessions(p).map((d) => +d));
    return new Date(t.length ? Math.min(...t) : +new Date(eventById[eventId]?.starts_at ?? Date.now()));
  }, [partsOf, eventById]);
  const months = useMemo(() => {
    const seen = new Map<string, string>();
    for (const e of upcoming) {
      const d = firstSession(e.id);
      if (!seen.has(monthKey(d))) seen.set(monthKey(d), monthName(d));
    }
    return [...seen].sort(([a], [b]) => a.localeCompare(b)).map(([key, label]) => ({ key, label }));
  }, [upcoming, firstSession]);
  const shownEvents = useMemo(
    () => (compact && monthFilter !== "all" ? upcoming.filter((e) => monthKey(firstSession(e.id)) === monthFilter) : upcoming),
    [compact, monthFilter, upcoming, firstSession],
  );

  // Link partilhado (?evento=...): abre o evento, mostra todos os meses e leva a pessoa até ele.
  const focusDone = useRef(false);
  useEffect(() => {
    if (!focusId || focusDone.current || loading || !upcoming.some((e) => e.id === focusId)) return;
    focusDone.current = true;
    setMonthFilter("all");
    setExpanded((cur) => new Set(cur).add(focusId));
    setHighlight(focusId);
    setTimeout(() => document.getElementById(`evento-${focusId}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 150);
    setTimeout(() => setHighlight(null), 4000);
  }, [focusId, loading, upcoming]);

  const myRegs = useMemo(
    () => regs
      .filter((r) => eventById[r.event_id] && optionById[r.option_id])
      .sort((a, b) => +new Date(eventById[a.event_id].starts_at) - +new Date(eventById[b.event_id].starts_at)),
    [regs, eventById, optionById],
  );

  // Inscrições em eventos que ainda não terminaram / que já terminaram (pelo fim da última sessão).
  const eventEnd = useCallback((eventId: string) => {
    const ends = partsOf(eventId).flatMap((p) => {
      const dur = p.ends_at ? Math.max(0, +new Date(p.ends_at) - +new Date(p.starts_at)) : 0;
      return partSessions(p).map((d) => +d + dur);
    });
    return ends.length ? Math.max(...ends) : 0;
  }, [partsOf]);
  const currentRegs = useMemo(() => myRegs.filter((r) => eventEnd(r.event_id) >= Date.now()), [myRegs, eventEnd]);
  const pastRegs = useMemo(() => myRegs.filter((r) => eventEnd(r.event_id) < Date.now()), [myRegs, eventEnd]);

  // ---------- Acções ----------

  const openRegister = (ev: EventItem) => {
    const last = regs[0];
    const firstAvailable = activeOptionsOf(ev.id).find((o) => optionAvailable(ev, o, partsById, seats).ok);
    // Dados da conta: o email é sempre o da conta; nome e telemóvel vêm preenchidos se já existirem.
    // Nome: perfil, depois o do registo no site, depois o do pedido de acesso.
    const meta = (user?.user_metadata ?? {}) as Record<string, string | undefined>;
    const full_name = profile?.full_name?.trim() || meta.full_name?.trim() || meta.name?.trim() || accessName
      || last?.full_name || "";
    const phone = profile?.phone?.trim() || last?.phone || "";
    setForm({
      option_id: firstAvailable?.id ?? "",
      full_name,
      email: user?.email ?? "",
      phone,
      notes: "",
      auto_renew: false,
    });
    setEditDetails(full_name.trim().length < 2 || !isValidPhone(phone));
    setRegistering(ev);
  };

  const isPreview = (eventId?: string) => previewTitle !== null && eventId === previewId;

  const submitRegistration = async () => {
    if (!registering) return;
    if (isPreview(registering.id)) return toast.info("Pré-visualização: a inscrição não é feita.");
    if (!form.option_id) return toast.error("Escolha uma opção de inscrição.");
    if (form.full_name.trim().length < 2) { setEditDetails(true); return toast.error("Indique o seu nome completo."); }
    if (!isValidPhone(form.phone)) { setEditDetails(true); return toast.error("Indique um número de telemóvel válido."); }

    setSubmitting(true);
    const { data, error } = await supabase.rpc("register_for_event" as never, {
      _event_id: registering.id,
      _option_id: form.option_id,
      _full_name: form.full_name.trim(),
      _email: user?.email ?? "", // o servidor usa sempre o email da conta
      _phone: form.phone.trim(),
      _notes: form.notes.trim() || null,
      _auto_renew: form.auto_renew,
    } as never);
    setSubmitting(false);
    if (error) return toast.error(errorText(error));
    toast.success("Está inscrito! Enviámos-lhe um email com o resumo e como pagar.");
    void sendEventEmail("registration", data as unknown as string);
    setRegistering(null);
    await load();
    document.getElementById("minhas-inscricoes")?.scrollIntoView({ behavior: "smooth" });
  };

  const openChange = (reg: Registration) => {
    setNewOption(reg.option_id);
    setChanging(reg);
  };

  const submitChange = async () => {
    if (!changing || !newOption || newOption === changing.option_id) {
      setChanging(null);
      return;
    }
    setChangeBusy(true);
    const { error } = await supabase.rpc("change_registration_option" as never, {
      _registration_id: changing.id,
      _option_id: newOption,
    } as never);
    setChangeBusy(false);
    if (error) return toast.error(errorText(error));
    toast.success("Opção alterada. Enviámos-lhe um email com o novo resumo.");
    void sendEventEmail("option_changed", changing.id);
    setChanging(null);
    load();
  };

  const seriesOf = (reg: Registration) => eventById[reg.event_id]?.series_id;
  const subFor = (reg: Registration) => subs.find((x) => x.series_id === seriesOf(reg));

  const toggleAutoRenew = async (reg: Registration, on: boolean) => {
    setBusySub(reg.id);
    const { error } = await supabase.rpc("set_auto_renew" as never, { _registration_id: reg.id, _on: on } as never);
    setBusySub(null);
    if (error) return toast.error(errorText(error));
    toast.success(on
      ? "Renovação automática ligada: será inscrito todos os meses com esta opção."
      : "Renovação automática desligada.");
    load();
  };

  const confirmRenewal = async (reg: Registration) => {
    const { error } = await supabase.rpc("confirm_my_renewal" as never, { _registration_id: reg.id } as never);
    if (error) return toast.error(errorText(error));
    toast.success("Presença confirmada. Obrigado!");
    load();
  };

  const onFileChosen = async (reg: Registration, file: File | undefined) => {
    if (!file || !user) return;
    const problem = validateProofFile(file);
    if (problem) return toast.error(problem);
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
    const { data: proofPath, error } = await supabase.rpc("cancel_registration" as never, {
      _registration_id: cancelling.id,
    } as never);
    if (error) {
      setCancelBusy(false);
      return toast.error(errorText(error));
    }
    if (proofPath) await supabase.storage.from("event-proofs").remove([proofPath as unknown as string]);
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

  // ---------- Opções (cartões de escolha) ----------

  const OptionChoices = ({
    ev, value, onChange, current,
  }: { ev: EventItem; value: string; onChange: (id: string) => void; current?: string }) => {
    const evParts = partsOf(ev.id);
    return (
      <div className="space-y-2" role="radiogroup">
        {activeOptionsOf(ev.id).map((o) => {
          const avail = optionAvailable(ev, o, partsById, seats);
          const disabled = !avail.ok && o.id !== current;
          const included = optionParts(o, partsById);
          return (
            <label
              key={o.id}
              className={`flex items-start gap-3 rounded-xl border px-4 py-3 transition-smooth ${
                value === o.id ? "border-primary bg-primary/5" : "border-border"
              } ${disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer hover:bg-muted/50"}`}
            >
              <input
                type="radio"
                name={`opt-${ev.id}`}
                className="mt-1 accent-[hsl(var(--primary))]"
                checked={value === o.id}
                disabled={disabled}
                onChange={() => onChange(o.id)}
              />
              <span className="flex-1 min-w-0">
                <span className="flex items-baseline justify-between gap-3">
                  <span className="font-medium">{o.name}</span>
                  <span className="text-sm font-medium tabular-nums whitespace-nowrap">{fmtPrice(o.price_eur) ?? ""}</span>
                </span>
                {evParts.length > 1 && (
                  <span className="block text-xs text-muted-foreground mt-0.5">
                    Inclui: {included.map((p) => p.name).join(" + ")}
                  </span>
                )}
                {o.description && <span className="block text-xs text-muted-foreground mt-0.5">{o.description}</span>}
                {o.pay_on_day && <span className="block text-xs text-muted-foreground mt-0.5">Pode pagar antes ou no dia</span>}
                {disabled && <span className="block text-xs text-destructive mt-0.5">{avail.reason}</span>}
                {o.id === current && <span className="block text-xs text-primary mt-0.5">Opção actual</span>}
              </span>
            </label>
          );
        })}
      </div>
    );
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

          {previewTitle !== null && (
            <div className="mb-6 rounded-xl border border-amber-300 bg-amber-50 text-amber-900 dark:bg-amber-900/20 dark:text-amber-200 dark:border-amber-700 px-4 py-3 text-sm flex items-start gap-2">
              <Eye className="w-4 h-4 mt-0.5 shrink-0" />
              <span>
                <strong>Pré-visualização</strong> - «{previewTitle}» ainda não está publicado. Só o administrador o vê.
                A inscrição está desactivada.
              </span>
            </div>
          )}

          <header className="mb-10">
            <p className="text-sm font-medium text-primary uppercase tracking-wider mb-3">Área privada</p>
            <h1 className="font-serif text-3xl md:text-5xl mb-3">Eventos</h1>
            <p className="text-muted-foreground">
              Inscreva-se nos próximos eventos e envie aqui o comprovativo de pagamento.
            </p>
          </header>

          {loading || accessLoading ? (
            <div className="space-y-4">
              <Skeleton className="h-40 w-full rounded-2xl" />
              <Skeleton className="h-40 w-full rounded-2xl" />
            </div>
          ) : access !== "approved" && myRegs.length === 0 ? (
            <EventAccessGate access={access} onRequested={refreshAccess} />
          ) : loading ? (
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
                  {currentRegs.length === 0 && (
                    <p className="text-sm text-muted-foreground mb-2">Não tem inscrições em próximos eventos.</p>
                  )}
                  <div className="space-y-4">
                    {currentRegs.map((reg) => {
                      const ev = eventById[reg.event_id];
                      const opt = optionById[reg.option_id];
                      const included = optionParts(opt, partsById);
                      const past = eventLastSession(ev.id) < Date.now();
                      const needsProof = reg.payment_status === "unpaid" || reg.payment_status === "proof_rejected";
                      const changeable = ev.status === "published" && canChange(opt, partsById);
                      const deadline = changeDeadline(opt, partsById);
                      const otherOptions = activeOptionsOf(ev.id).filter((o) => o.id !== opt.id).length > 0;
                      return (
                        <article key={reg.id} className="rounded-2xl border border-border bg-card p-5 md:p-6">
                          <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
                            <div className="min-w-0">
                              <h3 className="font-serif text-xl">{ev.title}</h3>
                              <p className="text-sm text-muted-foreground">
                                {opt.name}{fmtPrice(opt.price_eur) && ` · ${fmtPrice(opt.price_eur)}`}
                              </p>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${REGISTERED_BADGE}`}>Inscrito</span>
                              {reg.source === "renewal" && (
                                <span className="text-xs font-medium px-2.5 py-1 rounded-full bg-muted text-muted-foreground">
                                  {reg.renewal_status === "confirmed" ? "Renovada e confirmada" : "Renovada automaticamente"}
                                </span>
                              )}
                              <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${PAYMENT_CLASSES[reg.payment_status]}`}>
                                {PAYMENT_LABELS[reg.payment_status]}
                              </span>
                            </div>
                          </div>

                          {ev.status === "cancelled" && (
                            <p className="mb-3 text-sm rounded-xl bg-destructive/10 text-destructive px-4 py-3">
                              Este evento foi cancelado. Entraremos em contacto consigo.
                            </p>
                          )}

                          {/* Partes incluídas, com a informação reservada de cada uma */}
                          <SharedDate parts={included} />
                          <ul className="space-y-4 border-l-2 border-border pl-4">
                            {included.map((p) => {
                              const info = privateInfo[p.id];
                              const from = linkAvailableFrom(p);
                              return (
                                <li key={p.id} className="space-y-2">
                                  <PartLine part={p} hideDate={!!sharedSchedule(included)} />
                                  {ev.status === "published" && info && (
                                    <div className="rounded-xl bg-muted/60 px-4 py-3 text-sm">
                                      <p className="font-medium mb-1">Informação para participantes</p>
                                      <p className="whitespace-pre-line text-muted-foreground break-words"><Linkify text={info} /></p>
                                    </div>
                                  )}
                                  {ev.status === "published" && !info && hasInfo[p.id] && Date.now() < from.getTime() && (
                                    <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                                      <Lock className="w-3.5 h-3.5" />
                                      O link e as informações de acesso ficam disponíveis aqui a partir de {fmtShort(from.toISOString())}.
                                    </p>
                                  )}
                                </li>
                              );
                            })}
                          </ul>

                          {reg.payment_status === "proof_rejected" && (
                            <p className="mt-4 text-sm rounded-xl bg-destructive/10 text-destructive px-4 py-3">
                              O comprovativo enviado não foi aceite. Continua inscrito.
                              {reg.rejection_reason && <><br /><strong>Motivo:</strong> {reg.rejection_reason}</>}
                            </p>
                          )}

                          {needsProof && ev.status === "published" && !past && (
                            <div className="mt-4 rounded-xl bg-muted/60 px-4 py-3 text-sm">
                              <p className="font-medium mb-1">Como pagar</p>
                              {fmtPrice(opt.price_eur) && <p className="mb-1">Valor: <strong>{fmtPrice(opt.price_eur)}</strong></p>}
                              {ev.payment_instructions?.trim() && (
                                <p className="whitespace-pre-line text-muted-foreground">{ev.payment_instructions}</p>
                              )}
                              <p className="mt-2 text-muted-foreground">
                                {opt.pay_on_day
                                  ? "Pode pagar antes e enviar aqui o comprovativo, ou pagar no dia."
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

                          {reg.source === "renewal" && reg.renewal_status === "pending" && ev.status === "published" && !past && (
                            <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 text-sm">
                              <span className="flex-1 min-w-0">Foi inscrito automaticamente este mês. Confirma a sua presença?</span>
                              <Button size="sm" className="rounded-full" onClick={() => confirmRenewal(reg)}>Confirmar</Button>
                            </div>
                          )}

                          {ev.status === "published" && !past && (
                            <label className="mt-4 flex items-center gap-3 text-sm cursor-pointer">
                              <Switch
                                checked={!!subFor(reg)?.active}
                                disabled={busySub === reg.id}
                                onCheckedChange={(v) => toggleAutoRenew(reg, v)}
                              />
                              <span>
                                Renovar automaticamente todos os meses
                                <span className="block text-xs text-muted-foreground">
                                  No início de cada mês é inscrito no evento seguinte com a mesma opção e recebe um email para confirmar ou cancelar.
                                </span>
                              </span>
                            </label>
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
                                  variant={needsProof && !opt.pay_on_day ? "default" : "outline"}
                                  disabled={uploadingId === reg.id}
                                  onClick={() => fileInputs.current[reg.id]?.click()}
                                  className="rounded-full"
                                >
                                  {uploadingId === reg.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
                                  {reg.proof_path ? "Substituir comprovativo" : "Enviar comprovativo"}
                                </Button>
                              </>
                            )}
                            {reg.proof_path && (
                              <Button size="sm" variant="ghost" className="rounded-full" onClick={() => viewProof(reg.proof_path!)}>
                                <FileText className="w-4 h-4" /> Ver comprovativo
                              </Button>
                            )}
                            {changeable && otherOptions && (
                              <Button size="sm" variant="ghost" className="rounded-full" onClick={() => openChange(reg)}>
                                <ArrowRightLeft className="w-4 h-4" /> Mudar de opção
                              </Button>
                            )}
                            {changeable && (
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

                          {!past && ev.status === "published" && deadline && (
                            <p className="mt-3 text-xs text-muted-foreground">
                              {changeable
                                ? `Pode mudar de opção ou cancelar até ${fmtShort(deadline.toISOString())} (3 dias antes da primeira sessão).`
                                : "Já não é possível mudar de opção nem cancelar: faltam menos de 3 dias para a primeira sessão. Se precisar, fale connosco."}
                            </p>
                          )}
                          {needsProof && !past && (
                            <p className="mt-1 text-xs text-muted-foreground">Comprovativo em PDF, JPG, PNG ou WEBP, até 5 MB.</p>
                          )}
                        </article>
                      );
                    })}
                  </div>

                  {/* Inscrições de eventos que já terminaram: só para consulta. */}
                  {pastRegs.length > 0 && (
                    <div className="mt-5">
                      <button
                        type="button"
                        onClick={() => setShowPastRegs((v) => !v)}
                        aria-expanded={showPastRegs}
                        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
                      >
                        <ChevronDown className={`w-4 h-4 transition-transform ${showPastRegs ? "rotate-180" : ""}`} />
                        {showPastRegs ? "Esconder eventos anteriores" : `Ver eventos anteriores (${pastRegs.length})`}
                      </button>
                      {showPastRegs && (
                        <ul className="mt-3 divide-y divide-border rounded-2xl border border-border bg-card">
                          {[...pastRegs].reverse().map((reg) => {
                            const ev = eventById[reg.event_id];
                            const opt = optionById[reg.option_id];
                            return (
                              <li key={reg.id} className="px-4 py-3 flex flex-wrap items-center justify-between gap-2">
                                <span className="min-w-0">
                                  <span className="block text-sm font-medium">{ev.title}</span>
                                  <span className="block text-xs text-muted-foreground first-letter:uppercase">
                                    {dateRange(partsOf(ev.id).flatMap((p) => partSessions(p)))} · {opt.name}
                                    {fmtPrice(opt.price_eur) && ` · ${fmtPrice(opt.price_eur)}`}
                                  </span>
                                </span>
                                <span className={`text-xs font-medium px-2.5 py-1 rounded-full ${PAYMENT_CLASSES[reg.payment_status]}`}>
                                  {PAYMENT_LABELS[reg.payment_status]}
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  )}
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
                    {compact && months.length > 1 && (
                      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Filtrar por mês">
                        {[{ key: "all", label: "Todos" }, ...months].map((m) => (
                          <button
                            key={m.key}
                            type="button"
                            role="tab"
                            aria-selected={monthFilter === m.key}
                            onClick={() => setMonthFilter(m.key)}
                            className={`px-4 py-1.5 rounded-full text-sm border transition-smooth ${monthFilter === m.key ? "bg-primary text-primary-foreground border-primary" : "border-border text-muted-foreground hover:text-foreground"}`}
                          >
                            {m.label}
                          </button>
                        ))}
                      </div>
                    )}
                    {shownEvents.map((ev) => {
                      const mine = regByEvent[ev.id];
                      const evParts = partsOf(ev.id);
                      const evOptions = activeOptionsOf(ev.id);
                      const anyAvailable = evOptions.some((o) => optionAvailable(ev, o, partsById, seats).ok);
                      const single = evOptions.length === 1 ? evOptions[0] : null;
                      const isOpen = !compact || expanded.has(ev.id) || isPreview(ev.id);
                      const prices = evOptions.map((o) => o.price_eur).filter((v): v is number => v !== null).map(Number);
                      const fromPrice = prices.length ? fmtPrice(Math.min(...prices)) : null;
                      const sessions = evParts.flatMap((p) => partSessions(p));
                      if (!isOpen) {
                        return (
                          <article key={ev.id} id={`evento-${ev.id}`} className="rounded-2xl border border-border bg-card overflow-hidden scroll-mt-24">
                            <button
                              type="button"
                              onClick={() => toggleExpanded(ev.id)}
                              aria-expanded={false}
                              className="w-full flex items-center gap-4 p-3 md:p-4 text-left hover:bg-muted/40 transition-smooth"
                            >
                              {ev.image_url ? (
                                <img src={ev.image_url} alt="" className="w-20 h-20 md:w-24 md:h-24 rounded-xl object-cover shrink-0" loading="lazy" />
                              ) : (
                                <div className="w-20 h-20 md:w-24 md:h-24 rounded-xl bg-muted flex items-center justify-center shrink-0">
                                  <CalendarDays className="w-6 h-6 text-muted-foreground" />
                                </div>
                              )}
                              <span className="min-w-0 flex-1">
                                <span className="block font-serif text-lg md:text-xl leading-snug">{ev.title}</span>
                                <span className="block text-sm text-muted-foreground first-letter:uppercase mt-0.5">{dateRange(sessions)}</span>
                                <span className="block text-sm mt-0.5">
                                  {mine ? (
                                    <span className="inline-flex items-center gap-1 text-primary font-medium"><CheckCircle2 className="w-3.5 h-3.5" /> Inscrito</span>
                                  ) : !anyAvailable ? (
                                    <span className="text-muted-foreground">Inscrições fechadas</span>
                                  ) : fromPrice ? (
                                    <span className="text-muted-foreground">{prices.length > 1 && new Set(prices).size > 1 ? "desde " : ""}<strong className="text-foreground">{fromPrice}</strong></span>
                                  ) : null}
                                </span>
                              </span>
                              <ChevronDown className="w-5 h-5 text-muted-foreground shrink-0" />
                            </button>
                          </article>
                        );
                      }
                      return (
                        <article key={ev.id} id={`evento-${ev.id}`}
                          className={`rounded-2xl border bg-card overflow-hidden scroll-mt-24 transition-shadow duration-700 ${highlight === ev.id ? "border-primary ring-2 ring-primary/40" : "border-border"}`}>
                          {ev.image_url && (
                            <img src={ev.image_url} alt="" className="w-full h-48 md:h-64 object-cover" loading="lazy" />
                          )}
                          <div className="p-5 md:p-6">
                            {compact && !isPreview(ev.id) && (
                              <button type="button" onClick={() => toggleExpanded(ev.id)}
                                className="float-right -mt-1 -mr-1 p-1 text-muted-foreground hover:text-foreground" aria-label="Fechar detalhes">
                                <ChevronDown className="w-5 h-5 rotate-180" />
                              </button>
                            )}
                            <h3 className="font-serif text-2xl mb-3">{ev.title}</h3>
                            {ev.description && (
                              <p className="whitespace-pre-line text-foreground/90 mb-5">{ev.description}</p>
                            )}

                            <SharedDate parts={evParts} />
                            <ul className="space-y-3 mb-5">
                              {evParts.map((p) => (
                                <PartLine key={p.id} part={p} seatsLeft={partSeatsLeft(p, seats)} hideDate={!!sharedSchedule(evParts)} />
                              ))}
                            </ul>
                            {(() => {
                              const dl = deadlineLabel(ev);
                              return dl && (
                                <p className={`text-sm flex items-center gap-1.5 -mt-2 mb-5 ${dl.closed ? "text-muted-foreground" : "text-foreground font-medium"}`}>
                                  <Clock className="w-3.5 h-3.5 shrink-0" /> {dl.text}
                                </p>
                              );
                            })()}

                            {single && fmtPrice(single.price_eur) && (
                              <p className="text-sm mb-5">
                                <strong>{fmtPrice(single.price_eur)}</strong>
                                {single.pay_on_day && Number(single.price_eur) > 0 && <span className="text-muted-foreground"> · pode pagar antes ou no dia</span>}
                              </p>
                            )}

                            {mine ? (
                              <a href="#minhas-inscricoes" className="inline-flex items-center gap-2 text-sm font-medium text-primary">
                                <CheckCircle2 className="w-4 h-4" /> Já está inscrito · {optionById[mine.option_id]?.name}
                              </a>
                            ) : anyAvailable ? (
                              <Button className="rounded-full" onClick={() => openRegister(ev)}>Inscrever-me</Button>
                            ) : (
                              <p className="text-sm text-muted-foreground flex items-center gap-2">
                                <Info className="w-4 h-4" /> As inscrições estão fechadas ou esgotadas.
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
        <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="font-serif text-2xl">Inscrição</DialogTitle>
            <DialogDescription>
              {registering?.title}
              {registering && deadlineLabel(registering) && (
                <span className="flex items-center gap-1.5 mt-1 text-xs">
                  <Clock className="w-3 h-3 shrink-0" /> {deadlineLabel(registering)!.text}
                </span>
              )}
            </DialogDescription>
          </DialogHeader>
          {registering && (
            <div className="space-y-4">
              {activeOptionsOf(registering.id).length > 1 && (
                <div className="space-y-1.5">
                  <Label>Escolha a sua opção</Label>
                  <OptionChoices
                    ev={registering}
                    value={form.option_id}
                    onChange={(id) => setForm((f) => ({ ...f, option_id: id }))}
                  />
                </div>
              )}
              {editDetails ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="reg-name">Nome completo</Label>
                    <Input id="reg-name" autoComplete="name" required value={form.full_name} maxLength={120}
                      onChange={(e) => setForm((f) => ({ ...f, full_name: e.target.value }))} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="reg-phone">Telemóvel</Label>
                    <Input id="reg-phone" type="tel" autoComplete="tel" required placeholder="9XX XXX XXX" value={form.phone} maxLength={30}
                      onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))} />
                  </div>
                  <p className="text-sm text-muted-foreground">
                    Email: <span className="text-foreground">{form.email}</span> <span className="text-xs">(o da sua conta)</span>
                  </p>
                </>
              ) : (
                <div className="rounded-xl bg-muted/50 px-4 py-3 text-sm space-y-0.5">
                  <div className="flex items-start justify-between gap-3">
                    <p className="font-medium">{form.full_name}</p>
                    <button type="button" className="text-xs text-primary hover:underline shrink-0" onClick={() => setEditDetails(true)}>
                      Alterar
                    </button>
                  </div>
                  <p className="text-muted-foreground">{form.phone}</p>
                  <p className="text-muted-foreground break-all">{form.email}</p>
                </div>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="reg-notes">Observações <span className="text-muted-foreground font-normal">(opcional)</span></Label>
                <Textarea id="reg-notes" rows={3} value={form.notes} maxLength={1000}
                  onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} />
              </div>
              <label className="flex items-start gap-3 rounded-xl border border-border px-4 py-3 cursor-pointer">
                <Switch
                  className="mt-0.5"
                  checked={form.auto_renew}
                  onCheckedChange={(v) => setForm((f) => ({ ...f, auto_renew: v }))}
                />
                <span className="text-sm">
                  Renovar automaticamente todos os meses
                  <span className="block text-xs text-muted-foreground">
                    No início de cada mês fica inscrito no evento seguinte com a mesma opção e recebe um email para confirmar ou cancelar. Pode desligar quando quiser.
                  </span>
                </span>
              </label>
              {form.option_id && optionById[form.option_id] && (() => {
                const o = optionById[form.option_id];
                const dl = changeDeadline(o, partsById);
                return (
                  <p className="text-xs text-muted-foreground rounded-xl bg-muted/60 px-3 py-2.5">
                    {o.pay_on_day
                      ? "Pode pagar antes (e enviar o comprovativo nesta página) ou pagar no dia."
                      : "Depois de se inscrever, envie o comprovativo de pagamento nesta página."}
                    {dl && ` Pode mudar de opção ou cancelar até ${fmtShort(dl.toISOString())}.`}
                  </p>
                );
              })()}
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRegistering(null)} disabled={submitting}>Voltar</Button>
            <Button onClick={submitRegistration} disabled={submitting || isPreview(registering?.id)} className="rounded-full">
              {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
              {isPreview(registering?.id) ? "Confirmar inscrição (desactivado na pré-visualização)" : "Confirmar inscrição"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ---------- Mudar de opção ---------- */}
      <Dialog open={!!changing} onOpenChange={(o) => !o && !changeBusy && setChanging(null)}>
        <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Mudar de opção</DialogTitle>
            <DialogDescription>{changing && eventById[changing.event_id]?.title}</DialogDescription>
          </DialogHeader>
          {changing && eventById[changing.event_id] && (
            <OptionChoices ev={eventById[changing.event_id]} value={newOption} onChange={setNewOption} current={changing.option_id} />
          )}
          {changing?.payment_status === "paid" && (
            <p className="text-xs text-muted-foreground">
              A sua inscrição já está paga: só pode mudar para uma opção com o mesmo preço. Para outras, contacte-nos.
            </p>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setChanging(null)} disabled={changeBusy}>Voltar</Button>
            <Button onClick={submitChange} disabled={changeBusy || newOption === changing?.option_id}>
              {changeBusy && <Loader2 className="w-4 h-4 animate-spin" />}
              Confirmar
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
