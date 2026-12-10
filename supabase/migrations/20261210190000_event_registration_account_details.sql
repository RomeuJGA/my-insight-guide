-- =============================================================
-- Inscrição com os dados da conta
--  - o email é sempre o da conta (o que vier do formulário é ignorado)
--  - o telemóvel fica guardado na conta (profiles.phone) e o nome também, se faltar,
--    para virem preenchidos na inscrição seguinte
-- =============================================================

ALTER TABLE public.profiles ADD COLUMN phone TEXT;

CREATE OR REPLACE FUNCTION public.register_for_event(
  _event_id UUID, _option_id UUID, _full_name TEXT, _email TEXT, _phone TEXT,
  _notes TEXT DEFAULT NULL, _auto_renew BOOLEAN DEFAULT false
)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _uid   UUID := auth.uid();
  _ev    public.events%ROWTYPE;
  _opt   public.event_options%ROWTYPE;
  _first TIMESTAMPTZ;
  _id    UUID;
BEGIN
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Tem de iniciar sessão para se inscrever.';
  END IF;
  IF NOT public.has_event_access(_uid) THEN
    RAISE EXCEPTION 'A área de eventos é reservada a participantes aprovados.';
  END IF;
  IF length(trim(coalesce(_full_name, ''))) < 2 THEN
    RAISE EXCEPTION 'Indique o seu nome completo.';
  END IF;
  -- O email é sempre o da conta (não se escreve no formulário, para não haver enganos).
  SELECT email INTO _email FROM auth.users WHERE id = _uid;
  IF trim(coalesce(_email, '')) !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'Indique um email válido.';
  END IF;
  IF length(regexp_replace(coalesce(_phone, ''), '\D', '', 'g')) NOT BETWEEN 9 AND 15 THEN
    RAISE EXCEPTION 'Indique um número de telemóvel válido.';
  END IF;

  SELECT * INTO _ev FROM public.events WHERE id = _event_id FOR UPDATE;
  IF NOT FOUND OR _ev.status <> 'published' THEN
    RAISE EXCEPTION 'Este evento não está disponível para inscrições.';
  END IF;

  SELECT * INTO _opt FROM public.event_options WHERE id = _option_id AND event_id = _event_id;
  IF NOT FOUND OR NOT _opt.active THEN
    RAISE EXCEPTION 'Escolha uma opção de inscrição válida.';
  END IF;
  PERFORM public.assert_option_requirement(_uid, _option_id);

  _first := public.option_first_start(_option_id);
  IF _first IS NULL OR now() >= COALESCE(_ev.registration_deadline, _first) THEN
    RAISE EXCEPTION 'As inscrições para esta opção já fecharam.';
  END IF;

  IF EXISTS (SELECT 1 FROM public.event_registrations WHERE event_id = _event_id AND user_id = _uid) THEN
    RAISE EXCEPTION 'Já está inscrito neste evento. Pode mudar de opção em "As minhas inscrições".';
  END IF;

  PERFORM public.assert_option_has_seats(_option_id);

  INSERT INTO public.event_registrations (event_id, option_id, user_id, full_name, email, phone, notes)
  VALUES (_event_id, _option_id, _uid, trim(_full_name), lower(trim(_email)), trim(_phone), NULLIF(trim(_notes), ''))
  RETURNING id INTO _id;

  -- Guarda o nome (se a conta ainda não tiver) e o telemóvel na conta, para a próxima inscrição.
  INSERT INTO public.profiles (user_id, full_name, phone, updated_at)
  VALUES (_uid, trim(_full_name), trim(_phone), now())
  ON CONFLICT (user_id) DO UPDATE SET
    full_name  = COALESCE(NULLIF(trim(public.profiles.full_name), ''), EXCLUDED.full_name),
    phone      = EXCLUDED.phone,
    updated_at = now();

  IF _auto_renew THEN
    INSERT INTO public.event_subscriptions (user_id, series_id, option_series_key, full_name, email, phone, active)
    VALUES (_uid, _ev.series_id, _opt.series_key, trim(_full_name), lower(trim(_email)), trim(_phone), true)
    ON CONFLICT (user_id, series_id) DO UPDATE SET
      option_series_key = EXCLUDED.option_series_key, full_name = EXCLUDED.full_name,
      email = EXCLUDED.email, phone = EXCLUDED.phone, active = true;
  END IF;

  RETURN _id;
END;
$$;
