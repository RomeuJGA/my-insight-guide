import { useEffect, useMemo, useState } from "react";
import { Loader2, Search, UserPlus } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { type EventItem, type EventOption, errorText, fmtPrice, isValidPhone, sendEventEmail } from "@/lib/events";

/** Inscrição feita pelo administrador: pessoa com conta (escolhida da lista) ou sem conta. */

type Account = { id: string; email: string; name: string | null; phone: string | null };

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

type Props = {
  event: EventItem | null;
  options: EventOption[];
  registeredEmails: Set<string>;
  onClose: () => void;
  onAdded: () => void;
};

const AdminAddRegistration = ({ event, options, registeredEmails, onClose, onAdded }: Props) => {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loadingAccounts, setLoadingAccounts] = useState(false);
  const [mode, setMode] = useState<"account" | "new">("account");
  const [query, setQuery] = useState("");
  const [account, setAccount] = useState<Account | null>(null);
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [optionId, setOptionId] = useState("");
  const [paid, setPaid] = useState(false);
  const [sendMail, setSendMail] = useState(true);
  const [autoRenew, setAutoRenew] = useState(false);
  const [saving, setSaving] = useState(false);

  // Ao abrir: limpa o formulário e carrega as contas (com nome e telemóvel do perfil).
  useEffect(() => {
    if (!event) return;
    setMode("account"); setQuery(""); setAccount(null); setFullName(""); setEmail(""); setPhone("");
    setOptionId(options[0]?.id ?? ""); setPaid(false); setSendMail(true); setAutoRenew(false);
    setLoadingAccounts(true);
    (async () => {
      try {
        const [{ data }, { data: profiles }] = await Promise.all([
          supabase.functions.invoke("admin-list-users"),
          supabase.from("profiles" as never).select("user_id, full_name, phone"),
        ]);
        const byId = Object.fromEntries(((profiles ?? []) as unknown as { user_id: string; full_name: string | null; phone: string | null }[])
          .map((p) => [p.user_id, p]));
        setAccounts(((data?.users ?? []) as { id: string; email: string; name: string | null }[]).map((u) => ({
          id: u.id,
          email: u.email,
          name: byId[u.id]?.full_name?.trim() || u.name || null,
          phone: byId[u.id]?.phone ?? null,
        })));
      } catch {
        toast.error("Não foi possível carregar as contas.");
      }
      setLoadingAccounts(false);
    })();
  }, [event, options]);

  const matches = useMemo(() => {
    const q = norm(query.trim());
    if (q.length < 2) return [];
    return accounts.filter((a) => norm(`${a.name ?? ""} ${a.email}`).includes(q)).slice(0, 8);
  }, [accounts, query]);

  const pickAccount = (a: Account) => {
    setAccount(a);
    setFullName(a.name ?? "");
    setPhone(a.phone ?? "");
    setQuery("");
  };

  const targetEmail = (mode === "account" ? account?.email : email)?.trim().toLowerCase() ?? "";
  const alreadyIn = !!targetEmail && registeredEmails.has(targetEmail);

  const submit = async (force = false) => {
    if (!event) return;
    if (mode === "account" && !account) return toast.error("Escolha a conta da pessoa.");
    if (fullName.trim().length < 2) return toast.error("Indique o nome completo.");
    if (mode === "new" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) return toast.error("Indique um email válido.");
    if (!isValidPhone(phone)) return toast.error("Indique um número de telemóvel válido.");
    if (!optionId) return toast.error("Escolha a opção.");

    setSaving(true);
    const { data: id, error } = await supabase.rpc("admin_add_registration" as never, {
      _event_id: event.id,
      _option_id: optionId,
      _user_id: mode === "account" ? account!.id : null,
      _full_name: fullName.trim(),
      _email: mode === "account" ? account!.email : email.trim(),
      _phone: phone.trim(),
      _paid: paid,
      _auto_renew: mode === "account" && autoRenew,
      _force: force,
    } as never);
    if (error) {
      setSaving(false);
      const msg = errorText(error);
      if (msg.includes("SEM_VAGAS")) {
        if (window.confirm("Esta opção já não tem vagas. Inscrever mesmo assim?")) return submit(true);
        return;
      }
      return toast.error(msg);
    }
    let mailNote = "";
    if (sendMail) {
      const r = await sendEventEmail("registration", id as unknown as string);
      mailNote = r === "sent" ? " Enviámos o email de confirmação."
        : r === "queued" ? " O email de confirmação ficou em espera (limite diário) e sai mais tarde."
        : " O email de confirmação não foi enviado.";
    }
    setSaving(false);
    toast.success(`${fullName.trim()} inscrito.${mailNote}`);
    onAdded();
    onClose();
  };

  return (
    <Dialog open={!!event} onOpenChange={(o) => !o && !saving && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="font-serif text-2xl">Adicionar inscrição</DialogTitle>
          <DialogDescription>{event?.title}</DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div className="flex gap-2 rounded-full bg-muted p-1 w-fit">
            {([["account", "Tem conta no site"], ["new", "Sem conta"]] as const).map(([m, label]) => (
              <button key={m} type="button" onClick={() => { setMode(m); setAccount(null); setFullName(""); setPhone(""); }}
                className={`px-4 py-1.5 rounded-full text-sm transition-smooth ${mode === m ? "bg-background shadow-sm font-medium" : "text-muted-foreground"}`}>
                {label}
              </button>
            ))}
          </div>

          {mode === "account" ? (
            account ? (
              <div className="rounded-xl border border-border px-4 py-3 flex items-center justify-between gap-3">
                <span className="min-w-0 text-sm">
                  <span className="block font-medium">{account.name || "(sem nome)"}</span>
                  <span className="block text-muted-foreground truncate">{account.email}</span>
                </span>
                <Button variant="ghost" size="sm" onClick={() => setAccount(null)}>Mudar</Button>
              </div>
            ) : (
              <div className="space-y-2">
                <Label htmlFor="add-search">Procurar pelo nome ou email</Label>
                <div className="relative">
                  <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                  <Input id="add-search" className="pl-9" value={query} onChange={(e) => setQuery(e.target.value)}
                    placeholder={loadingAccounts ? "A carregar contas..." : "Ex.: Maria ou maria@"} autoComplete="off" />
                </div>
                {matches.length > 0 && (
                  <ul className="rounded-xl border border-border divide-y divide-border">
                    {matches.map((a) => (
                      <li key={a.id}>
                        <button type="button" onClick={() => pickAccount(a)} className="w-full text-left px-4 py-2.5 hover:bg-muted text-sm">
                          <span className="block font-medium">{a.name || "(sem nome)"}</span>
                          <span className="block text-muted-foreground">{a.email}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {query.trim().length >= 2 && !loadingAccounts && matches.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    Nenhuma conta encontrada.{" "}
                    <button type="button" className="text-primary underline" onClick={() => { setMode("new"); setEmail(query.includes("@") ? query.trim() : ""); setFullName(query.includes("@") ? "" : query.trim()); }}>
                      Inscrever sem conta
                    </button>
                  </p>
                )}
              </div>
            )
          ) : (
            <p className="text-xs text-muted-foreground -mt-2">
              A pessoa recebe os emails e o lembrete. Se mais tarde criar conta com este email, a inscrição aparece-lhe no site.
            </p>
          )}

          {(mode === "new" || account) && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="add-name">Nome completo</Label>
                <Input id="add-name" value={fullName} onChange={(e) => setFullName(e.target.value)} />
              </div>
              {mode === "new" && (
                <div className="space-y-1.5">
                  <Label htmlFor="add-email">Email</Label>
                  <Input id="add-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
                </div>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="add-phone">Telemóvel</Label>
                <Input id="add-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
              </div>
            </div>
          )}

          {alreadyIn && <p className="text-sm text-destructive">Esta pessoa já está inscrita neste evento.</p>}

          <div className="space-y-2">
            <Label>Opção</Label>
            <div className="space-y-2" role="radiogroup">
              {options.map((o) => (
                <label key={o.id} className={`flex items-start gap-3 rounded-xl border px-4 py-2.5 cursor-pointer text-sm ${optionId === o.id ? "border-primary bg-primary/5" : "border-border"}`}>
                  <input type="radio" name="add-option" className="mt-1" checked={optionId === o.id} onChange={() => setOptionId(o.id)} />
                  <span className="flex-1">{o.name}{!o.active && <span className="text-muted-foreground"> (desactivada)</span>}</span>
                  {fmtPrice(o.price_eur) && <span className="font-medium">{fmtPrice(o.price_eur)}</span>}
                </label>
              ))}
            </div>
          </div>

          <div className="space-y-2 text-sm">
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input type="checkbox" checked={paid} onChange={(e) => setPaid(e.target.checked)} /> Já pagou
            </label>
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input type="checkbox" checked={sendMail} onChange={(e) => setSendMail(e.target.checked)} /> Enviar email de confirmação à pessoa
            </label>
            {mode === "account" && (
              <label className="flex items-center gap-2.5 cursor-pointer">
                <input type="checkbox" checked={autoRenew} onChange={(e) => setAutoRenew(e.target.checked)} /> Ligar a renovação automática
              </label>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={saving}>Cancelar</Button>
          <Button onClick={() => submit()} disabled={saving || alreadyIn} className="rounded-full">
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <UserPlus className="w-4 h-4" />}
            Inscrever
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export default AdminAddRegistration;
