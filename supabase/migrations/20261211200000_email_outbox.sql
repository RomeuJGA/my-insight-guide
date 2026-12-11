-- =============================================================
-- Fila de espera de emails (limite diário do Resend)
--
-- - Um email importante que falha (ex.: limite de 100 por dia atingido) fica aqui
--   e é reenviado de hora a hora, até sair ou perder a validade.
-- - Os avisos de novo evento e os lembretes do último dia passam sempre por aqui,
--   com um tecto diário (definido no servidor), para sobrar espaço às confirmações.
-- - Prioridade: 1 inscrições/renovações, 2 acesso aprovado, 3 avisos em massa.
-- =============================================================

CREATE TABLE public.email_outbox (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  to_email        TEXT        NOT NULL,
  subject         TEXT        NOT NULL,
  html            TEXT        NOT NULL,
  headers         JSONB,
  kind            TEXT        NOT NULL,
  priority        SMALLINT    NOT NULL DEFAULT 1 CHECK (priority IN (1, 2, 3)),
  user_id         UUID,
  event_id        UUID        REFERENCES public.events(id) ON DELETE CASCADE,
  registration_id UUID        REFERENCES public.event_registrations(id) ON DELETE CASCADE,
  subscription_id UUID,
  expires_at      TIMESTAMPTZ,
  status          TEXT        NOT NULL DEFAULT 'pending'
                              CHECK (status IN ('pending', 'sending', 'sent', 'expired', 'failed', 'cancelled')),
  attempts        INTEGER     NOT NULL DEFAULT 0,
  last_error      TEXT,
  locked_at       TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);
CREATE INDEX email_outbox_pending_idx ON public.email_outbox (priority, created_at) WHERE status = 'pending';
CREATE INDEX email_outbox_event_idx ON public.email_outbox (event_id, kind, status);
CREATE INDEX email_outbox_registration_idx ON public.email_outbox (registration_id) WHERE registration_id IS NOT NULL;

ALTER TABLE public.email_outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admins read email outbox" ON public.email_outbox FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- Reserva os próximos emails a enviar (marca-os "sending").
-- Antes: descarta os que perderam a validade e os avisos que deixaram de fazer sentido
-- (a pessoa entretanto inscreveu-se ou pediu para não receber avisos).
CREATE OR REPLACE FUNCTION public.claim_email_outbox(_limit INTEGER, _bulk_cap INTEGER)
RETURNS SETOF public.email_outbox
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _today TIMESTAMPTZ := date_trunc('day', now() AT TIME ZONE 'Europe/Lisbon') AT TIME ZONE 'Europe/Lisbon';
  _bulk_left INTEGER;
BEGIN
  -- envios interrompidos há mais de 10 minutos voltam à fila
  UPDATE public.email_outbox SET status = 'pending', locked_at = NULL
  WHERE status = 'sending' AND locked_at < now() - interval '10 minutes';

  UPDATE public.email_outbox SET status = 'expired'
  WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < now();

  UPDATE public.email_outbox o SET status = 'cancelled', last_error = 'já inscrito ou sem avisos'
  WHERE o.status = 'pending' AND o.priority = 3 AND o.user_id IS NOT NULL
    AND (EXISTS (SELECT 1 FROM public.event_registrations r WHERE r.event_id = o.event_id AND r.user_id = o.user_id)
      OR EXISTS (SELECT 1 FROM public.event_mail_prefs m WHERE m.user_id = o.user_id AND NOT m.announcements));

  -- limpeza: histórico com mais de 60 dias
  DELETE FROM public.email_outbox WHERE status <> 'pending' AND created_at < now() - interval '60 days';

  SELECT greatest(0, _bulk_cap - count(*))::INTEGER INTO _bulk_left
  FROM public.email_outbox
  WHERE priority = 3 AND (status = 'sending' OR (status = 'sent' AND sent_at >= _today));

  RETURN QUERY
  UPDATE public.email_outbox o SET status = 'sending', locked_at = now()
  WHERE o.id IN (SELECT x.id FROM public.email_outbox x WHERE x.status = 'pending' AND x.priority < 3
                 ORDER BY x.priority, x.created_at LIMIT _limit FOR UPDATE SKIP LOCKED)
     OR o.id IN (SELECT x.id FROM public.email_outbox x WHERE x.status = 'pending' AND x.priority = 3
                 ORDER BY x.created_at LIMIT _bulk_left FOR UPDATE SKIP LOCKED)
  RETURNING o.*;
END;
$$;

-- Marca como enviados e actualiza o que depende do envio.
CREATE OR REPLACE FUNCTION public.email_outbox_sent(_ids UUID[])
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE public.email_outbox SET status = 'sent', sent_at = now(), locked_at = NULL, last_error = NULL
  WHERE id = ANY(_ids);

  UPDATE public.event_registrations r SET confirmation_sent_at = now()
  FROM public.email_outbox o
  WHERE o.id = ANY(_ids) AND o.kind = 'registration' AND r.id = o.registration_id AND r.confirmation_sent_at IS NULL;

  UPDATE public.event_renewal_log l SET email_sent_at = now()
  FROM public.email_outbox o
  WHERE o.id = ANY(_ids) AND o.kind LIKE 'renew%' AND l.subscription_id = o.subscription_id AND l.event_id = o.event_id;

  UPDATE public.event_announcements a SET sent_count = a.sent_count + c.n
  FROM (SELECT event_id, count(*)::INTEGER AS n FROM public.email_outbox
        WHERE id = ANY(_ids) AND kind = 'announcement' GROUP BY event_id) c
  WHERE a.event_id = c.event_id;

  UPDATE public.event_deadline_reminders d SET sent_count = d.sent_count + c.n
  FROM (SELECT event_id, count(*)::INTEGER AS n FROM public.email_outbox
        WHERE id = ANY(_ids) AND kind = 'last_day' GROUP BY event_id) c
  WHERE d.event_id = c.event_id;
END;
$$;

-- Devolve à fila depois de uma falha. _count_attempt: falha que não é o limite diário
-- (ao fim de 5 desiste). _final: erro definitivo (ex.: endereço inválido).
CREATE OR REPLACE FUNCTION public.email_outbox_failed(_ids UUID[], _error TEXT, _count_attempt BOOLEAN, _final BOOLEAN)
RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE public.email_outbox
  SET attempts   = attempts + CASE WHEN _count_attempt THEN 1 ELSE 0 END,
      status     = CASE WHEN _final OR (_count_attempt AND attempts + 1 >= 5) THEN 'failed' ELSE 'pending' END,
      last_error = left(_error, 500),
      locked_at  = NULL
  WHERE id = ANY(_ids);
$$;

REVOKE ALL ON FUNCTION public.claim_email_outbox(INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.email_outbox_sent(UUID[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.email_outbox_failed(UUID[], TEXT, BOOLEAN, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_email_outbox(INTEGER, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.email_outbox_sent(UUID[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.email_outbox_failed(UUID[], TEXT, BOOLEAN, BOOLEAN) TO service_role;
