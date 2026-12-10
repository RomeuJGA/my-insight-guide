-- =============================================================
-- Aviso por email de novo evento
--
-- Quando o administrador publica um evento (e escolhe avisar), as pessoas com
-- acesso aos eventos recebem um email. Fica de fora quem já está inscrito,
-- quem tem renovação automática nessa série (recebe o email da renovação) e
-- quem pediu para deixar de receber avisos. Cada evento é avisado uma só vez,
-- salvo se o administrador pedir para reenviar.
-- =============================================================

-- Registo dos avisos enviados (um por evento).
CREATE TABLE public.event_announcements (
  event_id   UUID        PRIMARY KEY REFERENCES public.events(id) ON DELETE CASCADE,
  sent_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_count INTEGER     NOT NULL DEFAULT 0,
  sent_by    UUID        REFERENCES auth.users(id) ON DELETE SET NULL
);
ALTER TABLE public.event_announcements ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admins read announcements" ON public.event_announcements FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- Preferência de avisos por pessoa. O código serve para o link "deixar de receber"
-- funcionar sem iniciar sessão.
CREATE TABLE public.event_mail_prefs (
  user_id       UUID        PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  token         UUID        NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  announcements BOOLEAN     NOT NULL DEFAULT true,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.event_mail_prefs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users read own prefs" ON public.event_mail_prefs FOR SELECT TO authenticated
  USING (user_id = auth.uid());
CREATE POLICY "Admins read prefs" ON public.event_mail_prefs FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- Destinatários do aviso de um evento (só o servidor usa: service_role).
CREATE OR REPLACE FUNCTION public.event_announcement_recipients(_event_id UUID)
RETURNS TABLE (user_id UUID, email TEXT, full_name TEXT, token UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _series UUID;
BEGIN
  SELECT series_id INTO _series FROM public.events WHERE id = _event_id;

  -- Garante um código para cada pessoa com acesso.
  INSERT INTO public.event_mail_prefs (user_id)
  SELECT a.user_id FROM public.event_access a WHERE a.status = 'approved'
  ON CONFLICT ON CONSTRAINT event_mail_prefs_pkey DO NOTHING;

  RETURN QUERY
  SELECT u.id, u.email::TEXT,
         COALESCE(NULLIF(trim(a.full_name), ''), NULLIF(trim(p.full_name), ''))::TEXT,
         m.token
  FROM public.event_access a
  JOIN auth.users u ON u.id = a.user_id
  JOIN public.event_mail_prefs m ON m.user_id = a.user_id
  LEFT JOIN public.profiles p ON p.user_id = a.user_id
  WHERE a.status = 'approved'
    AND u.email IS NOT NULL
    AND m.announcements
    AND NOT EXISTS (SELECT 1 FROM public.event_registrations r WHERE r.event_id = _event_id AND r.user_id = a.user_id)
    AND NOT EXISTS (SELECT 1 FROM public.event_subscriptions s WHERE s.series_id = _series AND s.user_id = a.user_id AND s.active);
END;
$$;
REVOKE ALL ON FUNCTION public.event_announcement_recipients(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.event_announcement_recipients(UUID) TO service_role;
