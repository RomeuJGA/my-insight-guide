import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { BellOff, BellRing, Loader2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import Navbar from "@/components/Navbar";
import Footer from "@/components/Footer";
import { Button } from "@/components/ui/button";

/** Página do link "Não quero receber avisos de novos eventos" (sem iniciar sessão). */

const call = async (token: string, action: "view" | "off" | "on") => {
  const { data, error } = await supabase.functions.invoke("event-mail-prefs", { body: { token, action } });
  if (error) {
    let msg = "Não foi possível concluir. Tente novamente.";
    try {
      const body = await (error as { context?: Response }).context?.json();
      if (body?.error) msg = body.error;
    } catch { /* manter a mensagem genérica */ }
    throw new Error(msg);
  }
  return data as { ok: boolean; announcements: boolean };
};

const MailPrefs = () => {
  const { token = "" } = useParams();
  const [on, setOn] = useState<boolean | null>(null);
  const [changed, setChanged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    call(token, "view")
      .then((r) => setOn(r.announcements))
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [token]);

  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await call(token, on ? "off" : "on");
      setOn(r.announcements);
      setChanged(true);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };

  return (
    <main className="min-h-screen bg-background">
      <Navbar />
      <section className="pt-28 pb-20">
        <div className="container max-w-xl">
          <p className="text-sm font-medium text-primary uppercase tracking-wider mb-3">Avisos de eventos</p>
          {loading ? (
            <div className="py-16 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-muted-foreground" /></div>
          ) : on === null ? (
            <div className="rounded-2xl border border-border bg-card p-6">
              <h1 className="font-serif text-2xl mb-2">Link inválido</h1>
              <p className="text-muted-foreground">{error ?? "Este link já não é válido."}</p>
            </div>
          ) : (
            <div className="rounded-2xl border border-border bg-card p-6 space-y-4">
              {on ? (
                <>
                  <BellRing className="w-8 h-8 text-primary" />
                  <h1 className="font-serif text-2xl">{changed ? "Voltará a receber os avisos" : "Avisos de novos eventos"}</h1>
                  <p className="text-muted-foreground">
                    {changed
                      ? "Combinado: voltamos a avisá-lo por email quando houver um evento novo."
                      : "Quando publicamos um evento novo, enviamos-lhe um email. Se preferir, pode deixar de receber estes avisos. Os emails das suas inscrições (confirmação, lembrete, renovação) continuam a chegar."}
                  </p>
                  {!changed && (
                    <Button variant="outline" className="rounded-full" disabled={busy} onClick={toggle}>
                      {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                      Deixar de receber avisos
                    </Button>
                  )}
                </>
              ) : (
                <>
                  <BellOff className="w-8 h-8 text-muted-foreground" />
                  <h1 className="font-serif text-2xl">{changed ? "Pronto, não enviamos mais avisos" : "Não recebe avisos de novos eventos"}</h1>
                  <p className="text-muted-foreground">
                    Continua a ter acesso aos eventos no site e a receber os emails das suas inscrições. Se mudar de ideias, pode voltar a ligar os avisos.
                  </p>
                  <Button variant="outline" className="rounded-full" disabled={busy} onClick={toggle}>
                    {busy && <Loader2 className="w-4 h-4 animate-spin" />}
                    Voltar a receber avisos
                  </Button>
                </>
              )}
              {error && <p className="text-sm text-destructive">{error}</p>}
              <p className="text-xs text-muted-foreground border-t border-border pt-4">
                <Link to="/eventos" className="text-primary">Ver os eventos</Link>
              </p>
            </div>
          )}
        </div>
      </section>
      <Footer />
    </main>
  );
};

export default MailPrefs;
