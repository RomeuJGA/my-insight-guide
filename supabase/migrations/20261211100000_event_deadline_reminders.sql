-- =============================================================
-- Lembrete no último dia de inscrição
--
-- No dia do prazo, às 10h00 de Lisboa (ou na véspera às 10h00, se o prazo for
-- antes do meio-dia), quem se inscreveu em algum evento dos 3 meses anteriores
-- e ainda não está inscrito recebe um email a lembrar. Uma só vez por evento.
-- Ficam de fora: quem tem renovação automática na série, quem já foi processado
-- pela renovação deste evento (ex.: cancelou este mês) e quem não quer avisos.
-- =============================================================

CREATE TABLE public.event_deadline_reminders (
  event_id   UUID        PRIMARY KEY REFERENCES public.events(id) ON DELETE CASCADE,
  sent_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_count INTEGER     NOT NULL DEFAULT 0
);
ALTER TABLE public.event_deadline_reminders ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admins read deadline reminders" ON public.event_deadline_reminders FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- Momento de envio do lembrete de um prazo.
CREATE OR REPLACE FUNCTION public.deadline_reminder_at(_deadline TIMESTAMPTZ)
RETURNS TIMESTAMPTZ
LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT (date_trunc('day', _deadline AT TIME ZONE 'Europe/Lisbon') + interval '10 hours'
          - CASE WHEN (_deadline AT TIME ZONE 'Europe/Lisbon')::time < '12:00' THEN interval '1 day' ELSE interval '0' END)
         AT TIME ZONE 'Europe/Lisbon';
$$;

-- Eventos cujo lembrete do último dia já deve sair.
CREATE OR REPLACE FUNCTION public.due_deadline_reminder_events()
RETURNS SETOF UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT e.id FROM public.events e
  WHERE e.status = 'published'
    AND e.registration_deadline IS NOT NULL
    AND now() < e.registration_deadline
    AND now() >= public.deadline_reminder_at(e.registration_deadline)
    AND NOT EXISTS (SELECT 1 FROM public.event_deadline_reminders d WHERE d.event_id = e.id);
$$;

-- Destinatários do lembrete do último dia.
CREATE OR REPLACE FUNCTION public.deadline_reminder_recipients(_event_id UUID)
RETURNS TABLE (user_id UUID, email TEXT, full_name TEXT, token UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _ev public.events%ROWTYPE;
BEGIN
  SELECT * INTO _ev FROM public.events WHERE id = _event_id;

  INSERT INTO public.event_mail_prefs (user_id)
  SELECT a.user_id FROM public.event_access a WHERE a.status = 'approved'
  ON CONFLICT ON CONSTRAINT event_mail_prefs_pkey DO NOTHING;

  RETURN QUERY
  SELECT u.id, u.email::TEXT,
         COALESCE(NULLIF(trim(p.full_name), ''), NULLIF(trim(a.full_name), ''))::TEXT,
         m.token
  FROM public.event_access a
  JOIN auth.users u ON u.id = a.user_id
  JOIN public.event_mail_prefs m ON m.user_id = a.user_id
  LEFT JOIN public.profiles p ON p.user_id = a.user_id
  WHERE a.status = 'approved'
    AND u.email IS NOT NULL
    AND m.announcements
    -- inscrito em algum evento dos 3 meses anteriores
    AND EXISTS (
      SELECT 1 FROM public.event_registrations r JOIN public.events pe ON pe.id = r.event_id
      WHERE r.user_id = a.user_id AND pe.id <> _ev.id
        AND pe.starts_at < _ev.starts_at AND pe.starts_at >= _ev.starts_at - interval '3 months')
    -- ainda não inscrito neste
    AND NOT EXISTS (SELECT 1 FROM public.event_registrations r WHERE r.event_id = _ev.id AND r.user_id = a.user_id)
    -- sem renovação automática nesta série
    AND NOT EXISTS (SELECT 1 FROM public.event_subscriptions s WHERE s.series_id = _ev.series_id AND s.user_id = a.user_id AND s.active)
    -- já processado pela renovação deste evento (ex.: cancelou este mês)
    AND NOT EXISTS (
      SELECT 1 FROM public.event_renewal_log l JOIN public.event_subscriptions s ON s.id = l.subscription_id
      WHERE l.event_id = _ev.id AND s.user_id = a.user_id);
END;
$$;

REVOKE ALL ON FUNCTION public.due_deadline_reminder_events() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.deadline_reminder_recipients(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.due_deadline_reminder_events() TO service_role;
GRANT EXECUTE ON FUNCTION public.deadline_reminder_recipients(UUID) TO service_role;
