import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { CalendarDays, CheckCircle2, Loader2, MapPin, XCircle } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import { Button } from "@/components/ui/button";
import { fmtPrice } from "@/lib/events";

/** Página dos botões do email de renovação: confirmar presença ou cancelar, sem iniciar sessão. */

type Summary = {
  event_title: string;
  option_name: string;
  price_eur: number | null;
  full_name: string;
  parts: { name: string; schedule: string; location: string | null; maps_url: string | null }[];
  renewal_status: "pending" | "confirmed" | null;
  payment_status: string;
  event_status: string;
  can_cancel: boolean;
  cancel_deadline: string | null;
  auto_renew: boolean;
};

type Done = "confirmed" | "cancelled_month" | "cancelled_all" | null;

const call = async (token: string, action: string, scope?: string) => {
  const { data, error } = await supabase.functions.invoke("renewal-action", { body: { token, action, scope } });
  if (error) {
    // A função devolve a mensagem em português no corpo do erro.
    let msg = "Não foi possível concluir. Tente novamente.";
    try {
      const body = await (error as { context?: Response }).context?.json();
      if (body?.error) msg = body.error;
    } catch { /* manter a mensagem genérica */ }
    throw new Error(msg);
  }
  return data as { ok: boolean; summary?: Summary; done?: Done };
};

const Renewal = () => {
  const { token = "" } = useParams();
  const [params] = useSearchParams();
  const initial = params.get("accao") === "cancelar" ? "cancel" : "confirm";

  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<"confirm" | "cancel">(initial);
  const [scope, setScope] = useState<"month" | "all">("month");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Done>(null);

  useEffect(() => {
    call(token, "view")
      .then((r) => setSummary(r.summary ?? null))
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [token]);

  const act = async (action: "confirm" | "cancel") => {
    setBusy(true);
    setError(null);
    try {
      const r = await call(token, action, scope);
      setDone(r.done ?? null);
      if (r.summary) setSummary(r.summary);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };

  const price = summary ? fmtPrice(summary.price_eur) : null;
  // Mesma data em todas as partes: mostrada uma só vez.
  const shared = summary && summary.parts.length > 1 && summary.parts.every((p) => p.schedule === summary.parts[0].schedule)
    ? summary.parts[0].schedule : null;

  return (
    <main className="min-h-screen bg-background">
      <Navbar />
      <section className="pt-28 pb-20">
        <div className="container max-w-xl">
          <p className="text-sm font-medium text-primary uppercase tracking-wider mb-3">Renovação mensal</p>

          {loading ? (
            <div className="py-16 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-muted-foreground" /></div>
          ) : !summary ? (
            <div className="rounded-2xl border border-border bg-card p-6">
              <h1 className="font-serif text-2xl mb-2">Link inválido</h1>
              <p className="text-muted-foreground mb-5">{error ?? "Este link já não é válido."}</p>
              <Link to="/eventos" className="text-primary font-medium">Ver os meus eventos</Link>
            </div>
          ) : done ? (
            <div className="rounded-2xl border border-border bg-card p-6 text-center">
              {done === "confirmed" ? (
                <>
                  <CheckCircle2 className="w-10 h-10 mx-auto mb-3 text-green-600" />
                  <h1 className="font-serif text-2xl mb-2">Presença confirmada</h1>
                  <p className="text-muted-foreground">Obrigado, {summary.full_name.split(" ")[0]}. Até breve em «{summary.event_title}».</p>
                </>
              ) : (
                <>
                  <XCircle className="w-10 h-10 mx-auto mb-3 text-muted-foreground" />
                  <h1 className="font-serif text-2xl mb-2">Inscrição cancelada</h1>
                  <p className="text-muted-foreground">
                    {done === "cancelled_all"
                      ? "Cancelámos a inscrição deste mês e desligámos a renovação automática."
                      : "Cancelámos a inscrição deste mês. No próximo mês continua a ser renovado automaticamente."}
                  </p>
                </>
              )}
              <Link to="/eventos" className="inline-block mt-6 text-primary font-medium">Ver os meus eventos</Link>
            </div>
          ) : (
            <div className="rounded-2xl border border-border bg-card p-6 space-y-5">
              <div>
                <h1 className="font-serif text-3xl mb-1">{summary.event_title}</h1>
                <p className="text-muted-foreground">
                  {summary.full_name} · {summary.option_name}{price && ` · ${price}`}
                </p>
              </div>

              {shared && (
                <p className="text-sm text-muted-foreground flex items-start gap-1.5 -mb-2">
                  <CalendarDays className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                  <span className="first-letter:uppercase">{shared}</span>
                </p>
              )}
              <ul className="space-y-3 border-l-2 border-border pl-4">
                {summary.parts.map((p) => (
                  <li key={p.name} className="text-sm">
                    <p className="font-medium">{p.name}</p>
                    {!shared && (
                      <p className="text-muted-foreground flex items-start gap-1.5">
                        <CalendarDays className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                        <span className="first-letter:uppercase">{p.schedule}</span>
                      </p>
                    )}
                    {p.location && (
                      <p className="text-muted-foreground flex items-start gap-1.5">
                        <MapPin className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                        <span>
                          {p.location}
                          {p.maps_url && <> · <a href={p.maps_url} target="_blank" rel="noopener noreferrer" className="text-primary">Ver no mapa</a></>}
                        </span>
                      </p>
                    )}
                  </li>
                ))}
              </ul>

              {summary.event_status === "cancelled" && (
                <p className="text-sm rounded-xl bg-destructive/10 text-destructive px-4 py-3">Este evento foi cancelado.</p>
              )}

              <div className="flex gap-2 rounded-full bg-muted p-1 w-fit">
                {(["confirm", "cancel"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setMode(m)}
                    className={`px-4 py-1.5 rounded-full text-sm transition-smooth ${mode === m ? "bg-background shadow-sm font-medium" : "text-muted-foreground"}`}
                  >
                    {m === "confirm" ? "Confirmar" : "Cancelar"}
                  </button>
                ))}
              </div>

              {mode === "confirm" ? (
                summary.renewal_status === "confirmed" ? (
                  <p className="text-sm flex items-center gap-2 text-green-700 dark:text-green-400">
                    <CheckCircle2 className="w-4 h-4" /> A sua presença já está confirmada.
                  </p>
                ) : (
                  <Button className="rounded-full w-full sm:w-auto" disabled={busy} onClick={() => act("confirm")}>
                    {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                    Confirmar a minha presença
                  </Button>
                )
              ) : !summary.can_cancel ? (
                <p className="text-sm text-muted-foreground">
                  Já não é possível cancelar: faltam menos de 3 dias para a primeira sessão. Se precisar, fale connosco.
                </p>
              ) : (
                <div className="space-y-3">
                  <div className="space-y-2" role="radiogroup">
                    {([
                      ["month", "Só este mês", "A renovação automática continua nos próximos meses."],
                      ["all", "Este mês e deixar de renovar", "Cancela esta inscrição e desliga a renovação automática."],
                    ] as const).map(([value, label, hint]) => (
                      <label
                        key={value}
                        className={`flex items-start gap-3 rounded-xl border px-4 py-3 cursor-pointer ${scope === value ? "border-primary bg-primary/5" : "border-border"}`}
                      >
                        <input type="radio" name="scope" className="mt-1" checked={scope === value} onChange={() => setScope(value)} />
                        <span className="text-sm">
                          <span className="font-medium">{label}</span>
                          <span className="block text-xs text-muted-foreground">{hint}</span>
                        </span>
                      </label>
                    ))}
                  </div>
                  <Button variant="destructive" className="rounded-full w-full sm:w-auto" disabled={busy} onClick={() => act("cancel")}>
                    {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                    Cancelar inscrição
                  </Button>
                  {summary.cancel_deadline && (
                    <p className="text-xs text-muted-foreground">Pode cancelar até {summary.cancel_deadline}.</p>
                  )}
                </div>
              )}

              {error && <p className="text-sm text-destructive">{error}</p>}

              <p className="text-xs text-muted-foreground border-t border-border pt-4">
                Se não fizer nada, a inscrição mantém-se. Também pode gerir tudo em{" "}
                <Link to="/eventos" className="text-primary">Eventos</Link> (com sessão iniciada).
              </p>
            </div>
          )}
        </div>
      </section>
      <Footer />
    </main>
  );
};

export default Renewal;
