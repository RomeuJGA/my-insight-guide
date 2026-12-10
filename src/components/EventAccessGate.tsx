import { useState } from "react";
import { Clock, Loader2, Lock } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import type { EventAccess } from "@/hooks/useEventAccess";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { errorText } from "@/lib/events";

/** Mostrado a quem ainda não tem acesso à área de eventos: pedir acesso ou aguardar. */
const EventAccessGate = ({ access, onRequested }: { access: EventAccess; onRequested: () => void }) => {
  const { user } = useAuth();
  const meta = (user?.user_metadata ?? {}) as Record<string, string>;
  const [name, setName] = useState(meta.full_name ?? meta.name ?? "");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (name.trim().length < 2) return toast.error("Indique o seu nome.");
    setBusy(true);
    const { error } = await supabase.rpc("request_event_access" as never, { _full_name: name, _message: message } as never);
    setBusy(false);
    if (error) return toast.error(errorText(error));
    toast.success("Pedido enviado.");
    onRequested();
  };

  if (access === "pending") {
    return (
      <div className="rounded-2xl border border-border bg-card p-6 md:p-8">
        <Clock className="w-8 h-8 text-primary mb-3" />
        <h2 className="font-serif text-2xl mb-2">Pedido enviado</h2>
        <p className="text-muted-foreground">
          Recebemos o seu pedido de acesso. Quando for aprovado, recebe um email e os eventos passam a aparecer aqui.
        </p>
      </div>
    );
  }

  if (access === "rejected") {
    return (
      <div className="rounded-2xl border border-border bg-card p-6 md:p-8">
        <Lock className="w-8 h-8 text-muted-foreground mb-3" />
        <h2 className="font-serif text-2xl mb-2">Acesso indisponível</h2>
        <p className="text-muted-foreground">
          A área de eventos não está disponível para a sua conta. Se achar que é engano,{" "}
          <a href="/contacto" className="text-primary">contacte-nos</a>.
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-border bg-card p-6 md:p-8 space-y-5">
      <div>
        <Lock className="w-8 h-8 text-primary mb-3" />
        <h2 className="font-serif text-2xl mb-2">Área reservada a participantes</h2>
        <p className="text-muted-foreground">
          A área de eventos é reservada a quem participa nos nossos encontros. Peça acesso e avisamos por email quando for aprovado.
        </p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="acc-name">Nome *</Label>
        <Input id="acc-name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="acc-msg">Como nos conhece? <span className="text-muted-foreground font-normal">(opcional)</span></Label>
        <Textarea id="acc-msg" rows={3} maxLength={1000} value={message} onChange={(e) => setMessage(e.target.value)}
          placeholder="Ex.: participei no curso de novembro" />
      </div>
      <Button className="rounded-full" disabled={busy} onClick={submit}>
        {busy && <Loader2 className="w-4 h-4 animate-spin" />}
        Pedir acesso
      </Button>
    </div>
  );
};

export default EventAccessGate;
