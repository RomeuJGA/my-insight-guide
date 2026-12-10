import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "./useAuth";

export type EventAccess = "approved" | "pending" | "rejected" | "none";

/** Acesso da pessoa à área de eventos (aprovado pelo administrador). */
export function useEventAccess() {
  const { user, loading: authLoading } = useAuth();
  const [access, setAccess] = useState<EventAccess>("none");
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    const { data } = await supabase.rpc("my_event_access" as never);
    setAccess(((data as unknown as EventAccess) ?? "none"));
  }, []);

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      setAccess("none");
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    supabase.rpc("my_event_access" as never).then(({ data }) => {
      if (cancelled) return;
      setAccess(((data as unknown as EventAccess) ?? "none"));
      setLoading(false);
    });
    return () => { cancelled = true; };
    // Só volta a verificar quando muda a pessoa (não a cada renovação automática da sessão).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, authLoading]);

  return { access, loading, refresh };
}
