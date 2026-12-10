-- =============================================================
-- Lembrete por email na véspera (a partir das 10:00, hora de Lisboa)
--
-- Cada inscrito recebe, para cada actividade da sua opção, um lembrete na véspera
-- da primeira sessão, com o local e, se houver, o link / informações de acesso
-- (ex.: Zoom). Nas actividades semanais (meditações) só há um lembrete, antes da
-- primeira sessão. Quem se inscreve já na véspera recebe isto no email de inscrição.
-- =============================================================

CREATE TABLE public.event_reminder_log (
  registration_id UUID        NOT NULL REFERENCES public.event_registrations(id) ON DELETE CASCADE,
  part_id         UUID        NOT NULL REFERENCES public.event_parts(id) ON DELETE CASCADE,
  sent_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (registration_id, part_id)
);
ALTER TABLE public.event_reminder_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admins read reminder log" ON public.event_reminder_log FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- Lembretes por enviar agora.
CREATE OR REPLACE FUNCTION public.due_event_reminders()
RETURNS TABLE (registration_id UUID, part_id UUID)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT r.id, p.id
  FROM public.event_registrations r
  JOIN public.events e ON e.id = r.event_id AND e.status = 'published'
  JOIN public.event_option_parts op ON op.option_id = r.option_id
  JOIN public.event_parts p ON p.id = op.part_id
  WHERE p.starts_at > now()
    AND now() >= public.lisbon_day_before(p.starts_at) + INTERVAL '10 hours'
    AND NOT EXISTS (SELECT 1 FROM public.event_reminder_log l WHERE l.registration_id = r.id AND l.part_id = p.id);
$$;

-- Actividades cuja informação reservada já está visível (desde as 00:00 da véspera).
CREATE OR REPLACE FUNCTION public.parts_info_visible(_part_ids UUID[])
RETURNS SETOF UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id FROM public.event_parts p
  WHERE p.id = ANY(_part_ids) AND now() >= public.lisbon_day_before(p.starts_at);
$$;

REVOKE ALL ON FUNCTION public.due_event_reminders() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.parts_info_visible(UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.due_event_reminders() TO service_role;
GRANT EXECUTE ON FUNCTION public.parts_info_visible(UUID[]) TO service_role;

-- De hora a hora (a função só encontra lembretes a partir das 10:00 de Lisboa).
SELECT cron.schedule(
  'event-reminders',
  '5 * * * *',
  $$
  SELECT net.http_post(
    url     := 'https://ffvdfpixenuqiuveinsh.supabase.co/functions/v1/event-reminders',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'events_cron_secret')
    ),
    body    := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);
