import { useEffect, useState } from "react";
import { Loader2, Users, RefreshCw, Plus, Minus, Copy, Check, CalendarCheck, X } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";

type User = {
  id: string;
  email: string;
  name: string | null;
  credits: number;
  creditsUpdatedAt: string | null;
  createdAt: string;
  lastSignIn: string | null;
};

type Access = {
  user_id: string;
  status: "pending" | "approved" | "rejected";
  full_name: string | null;
  email: string | null;
  message: string | null;
  requested_at: string | null;
};

const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("pt-PT", { day: "numeric", month: "short" }) : "");

const AdminUsers = () => {
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [adjusting, setAdjusting] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [access, setAccess] = useState<Record<string, Access>>({});
  const [accessBusy, setAccessBusy] = useState<string | null>(null);
  const [accessFilter, setAccessFilter] = useState(false);

  const copyId = (id: string) => {
    navigator.clipboard.writeText(id);
    setCopied(id);
    setTimeout(() => setCopied(null), 1500);
  };

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const { data, error: err } = await supabase.functions.invoke("admin-list-users");
      if (err) throw err;
      if (data?.error) throw new Error(data.error);
      setUsers(data?.users ?? []);
      const { data: acc } = await supabase.from("event_access" as never).select("*");
      setAccess(Object.fromEntries(((acc ?? []) as unknown as Access[]).map((a) => [a.user_id, a])));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "Erro ao carregar utilizadores.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const adjust = async (userId: string, sign: 1 | -1) => {
    setAdjusting(userId);
    try {
      const { data, error: err } = await supabase.functions.invoke("admin-credits", {
        body: { user_id: userId, amount: sign, description: "Ajuste rápido" },
      });
      if (err) {
        let msg = "Erro ao ajustar.";
        try { const b = await (err as { context?: Response }).context?.json(); if (b?.error) msg = b.error; } catch {}
        setError(msg);
        return;
      }
      if (data?.error) { setError(data.error); return; }
      setUsers((prev) =>
        prev.map((u) => u.id === userId ? { ...u, credits: data?.credits ?? u.credits } : u)
      );
    } finally {
      setAdjusting(null);
    }
  };

  /** Dar, recusar ou retirar o acesso à área de eventos (ao dar, a pessoa recebe um email). */
  const setEventAccess = async (userId: string, action: "approve" | "reject" | "revoke") => {
    setAccessBusy(userId);
    const { data, error: err } = await supabase.functions.invoke("event-access", { body: { action, user_id: userId } });
    setAccessBusy(null);
    if (err || data?.error) {
      let msg = data?.error ?? "Não foi possível alterar o acesso.";
      try { const b = await (err as { context?: Response })?.context?.json(); if (b?.error) msg = b.error; } catch { /* mensagem genérica */ }
      toast.error(msg);
      return;
    }
    const u = users.find((x) => x.id === userId);
    setAccess((prev) => ({
      ...prev,
      [userId]: { ...(prev[userId] ?? { user_id: userId, full_name: u?.name ?? null, email: u?.email ?? null, message: null, requested_at: null }), status: data.status },
    }));
    if (action === "approve") toast.success(data.email_sent ? "Acesso dado. A pessoa recebeu um email." : "Acesso dado.");
    else toast.success(action === "reject" ? "Pedido recusado." : "Acesso retirado.");
  };

  const pending = Object.values(access)
    .filter((a) => a.status === "pending")
    .sort((a, b) => +new Date(a.requested_at ?? 0) - +new Date(b.requested_at ?? 0));
  const approvedCount = Object.values(access).filter((a) => a.status === "approved").length;

  const q = search.toLowerCase();
  const filtered = users.filter((u) =>
    (!accessFilter || access[u.id]?.status === "approved") && (
    u.email.toLowerCase().includes(q) ||
    (u.name ?? "").toLowerCase().includes(q) ||
    u.id.toLowerCase().includes(q))
  );

  return (
    <div className="rounded-2xl border border-border bg-card p-6">
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-center gap-2">
          <Users className="w-4 h-4 text-primary" />
          <h2 className="font-medium">Utilizadores</h2>
        </div>
        <button
          onClick={load}
          disabled={loading}
          className="p-1.5 rounded-lg hover:bg-muted transition-smooth disabled:opacity-40"
          title="Atualizar"
        >
          <RefreshCw className={`w-3.5 h-3.5 text-muted-foreground ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>
      <p className="text-xs text-muted-foreground mb-4">
        {users.length} utilizador{users.length !== 1 ? "es" : ""} registados
      </p>

      {pending.length > 0 && (
        <div className="rounded-xl border border-primary/30 bg-primary/5 p-4 mb-4">
          <p className="text-sm font-medium mb-3 flex items-center gap-2">
            <CalendarCheck className="w-4 h-4 text-primary" />
            Pedidos de acesso aos eventos ({pending.length})
          </p>
          <ul className="space-y-3">
            {pending.map((a) => (
              <li key={a.user_id} className="flex flex-wrap items-start justify-between gap-3 text-sm">
                <div className="min-w-0">
                  <p className="font-medium">{a.full_name ?? "Sem nome"} <span className="text-xs text-muted-foreground font-normal">· {fmtDate(a.requested_at)}</span></p>
                  <p className="text-xs text-muted-foreground break-all">{a.email}</p>
                  {a.message && <p className="text-xs mt-1 italic text-foreground/80 whitespace-pre-line">"{a.message}"</p>}
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => setEventAccess(a.user_id, "approve")}
                    disabled={accessBusy === a.user_id}
                    className="inline-flex items-center gap-1 text-xs font-medium px-3 py-1.5 rounded-full bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-40"
                  >
                    {accessBusy === a.user_id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />} Aprovar
                  </button>
                  <button
                    onClick={() => setEventAccess(a.user_id, "reject")}
                    disabled={accessBusy === a.user_id}
                    className="inline-flex items-center gap-1 text-xs font-medium px-3 py-1.5 rounded-full border border-border hover:bg-muted disabled:opacity-40"
                  >
                    <X className="w-3 h-3" /> Recusar
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <label className="flex items-center gap-2 text-xs text-muted-foreground mb-2 cursor-pointer w-fit">
        <input type="checkbox" checked={accessFilter} onChange={(e) => setAccessFilter(e.target.checked)} />
        Só quem tem acesso aos eventos ({approvedCount})
      </label>

      <input
        type="text"
        placeholder="Filtrar por nome ou email…"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        className="w-full px-3 py-2 rounded-lg border border-input bg-background text-sm focus:outline-none focus:ring-2 focus:ring-ring/40 mb-4"
      />

      {error && (
        <p className="text-xs text-destructive mb-3">{error}</p>
      )}

      {loading ? (
        <div className="flex justify-center py-8">
          <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
        </div>
      ) : filtered.length === 0 ? (
        <p className="text-sm text-muted-foreground text-center py-6">
          {search ? "Nenhum resultado." : "Sem utilizadores."}
        </p>
      ) : (
        <div className="rounded-xl border border-border overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-muted/40 text-xs text-muted-foreground uppercase tracking-wide">
                <th className="px-4 py-2 text-left font-medium">Nome</th>
                <th className="px-4 py-2 text-left font-medium">Email</th>
                <th className="px-4 py-2 text-left font-medium">UUID</th>
                <th className="px-4 py-2 text-left font-medium">Eventos</th>
                <th className="px-4 py-2 text-right font-medium">Créditos</th>
                <th className="px-4 py-2 text-right font-medium sr-only">Ações</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((u) => (
                <tr key={u.id} className="border-t border-border hover:bg-muted/20 transition-colors">
                  <td className="px-4 py-2.5 max-w-[160px]">
                    {u.name
                      ? <span className="text-xs font-medium truncate block">{u.name}</span>
                      : <span className="text-xs text-muted-foreground/40">—</span>
                    }
                  </td>
                  <td className="px-4 py-2.5 truncate max-w-[200px]">
                    <span className="font-mono text-xs text-foreground">{u.email}</span>
                  </td>
                  <td className="px-4 py-2.5">
                    <button
                      onClick={() => copyId(u.id)}
                      title={u.id}
                      className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground hover:text-foreground transition-colors group"
                    >
                      <span>{u.id.slice(0, 8)}…</span>
                      {copied === u.id
                        ? <Check className="w-3 h-3 text-primary" />
                        : <Copy className="w-3 h-3 opacity-0 group-hover:opacity-100 transition-opacity" />
                      }
                    </button>
                  </td>
                  <td className="px-4 py-2.5 whitespace-nowrap">
                    {access[u.id]?.status === "approved" ? (
                      <span className="inline-flex items-center gap-1.5">
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400">Com acesso</span>
                        <button
                          onClick={() => window.confirm(`Retirar o acesso aos eventos a ${u.name ?? u.email}?`) && setEventAccess(u.id, "revoke")}
                          disabled={accessBusy === u.id}
                          className="text-[11px] text-muted-foreground hover:text-destructive disabled:opacity-40"
                        >
                          Retirar
                        </button>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5">
                        {access[u.id]?.status === "pending" && (
                          <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">Pedido</span>
                        )}
                        {access[u.id]?.status === "rejected" && (
                          <span className="text-[11px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground">Sem acesso</span>
                        )}
                        <button
                          onClick={() => setEventAccess(u.id, "approve")}
                          disabled={accessBusy === u.id}
                          className="inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1 rounded-full border border-primary/40 text-primary hover:bg-primary/10 disabled:opacity-40"
                        >
                          {accessBusy === u.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <CalendarCheck className="w-3 h-3" />}
                          Dar acesso
                        </button>
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <span className={`font-medium tabular-nums ${u.credits > 0 ? "text-primary" : "text-muted-foreground"}`}>
                      {u.credits}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    <div className="inline-flex items-center gap-1">
                      <button
                        onClick={() => adjust(u.id, 1)}
                        disabled={adjusting === u.id}
                        className="p-1 rounded hover:bg-primary/10 text-primary transition-smooth disabled:opacity-40"
                        title="Adicionar 1 crédito"
                      >
                        {adjusting === u.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <Plus className="w-3 h-3" />}
                      </button>
                      <button
                        onClick={() => adjust(u.id, -1)}
                        disabled={adjusting === u.id || u.credits === 0}
                        className="p-1 rounded hover:bg-muted text-muted-foreground transition-smooth disabled:opacity-40"
                        title="Remover 1 crédito"
                      >
                        <Minus className="w-3 h-3" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

export default AdminUsers;
