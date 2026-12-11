-- =============================================================
-- 1) Limite para alterações pelo cliente: 3 dias antes da primeira sessão
--    (antes eram 24 horas). O administrador continua a poder alterar tudo.
-- 2) Inscrição manual pelo administrador, incluindo pessoas sem conta.
--    Quem não tem conta fica com user_id vazio; quando cria conta com o mesmo
--    email (confirmado), a inscrição passa a ser sua (claim_my_registrations).
-- =============================================================

-- ---------- 1) 3 dias ----------
CREATE OR REPLACE FUNCTION public.change_registration_option(_registration_id uuid, _option_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _uid UUID := auth.uid();
  _reg public.event_registrations%ROWTYPE;
  _old public.event_options%ROWTYPE;
  _new public.event_options%ROWTYPE;
BEGIN
  SELECT * INTO _reg FROM public.event_registrations WHERE id = _registration_id AND user_id = _uid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inscrição não encontrada.';
  END IF;
  PERFORM 1 FROM public.events WHERE id = _reg.event_id FOR UPDATE;

  SELECT * INTO _old FROM public.event_options WHERE id = _reg.option_id;
  SELECT * INTO _new FROM public.event_options WHERE id = _option_id AND event_id = _reg.event_id;
  IF NOT FOUND OR NOT _new.active THEN
    RAISE EXCEPTION 'Escolha uma opção de inscrição válida.';
  END IF;
  IF _new.id = _old.id THEN
    RETURN;
  END IF;
  PERFORM public.assert_option_requirement(_uid, _new.id);

  IF now() > public.option_first_start(_old.id) - INTERVAL '3 days'
     OR now() > public.option_first_start(_new.id) - INTERVAL '3 days' THEN
    RAISE EXCEPTION 'Só é possível mudar de opção até 3 dias antes da primeira sessão.';
  END IF;

  IF _reg.payment_status = 'paid' AND COALESCE(_old.price_eur, 0) <> COALESCE(_new.price_eur, 0) THEN
    RAISE EXCEPTION 'A sua inscrição já está paga. Para mudar para uma opção com outro preço, contacte-nos.';
  END IF;

  PERFORM public.assert_option_has_seats(_new.id, _registration_id);

  UPDATE public.event_registrations SET option_id = _new.id WHERE id = _registration_id;

  UPDATE public.event_subscriptions s SET option_series_key = _new.series_key
  FROM public.events e
  WHERE e.id = _reg.event_id AND s.series_id = e.series_id AND s.user_id = _uid AND s.active;
END;
$function$

;

CREATE OR REPLACE FUNCTION public.cancel_registration(_registration_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _uid UUID := auth.uid();
  _reg public.event_registrations%ROWTYPE;
BEGIN
  SELECT * INTO _reg FROM public.event_registrations
    WHERE id = _registration_id AND user_id = _uid FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inscrição não encontrada.';
  END IF;

  IF now() > public.option_first_start(_reg.option_id) - INTERVAL '3 days' THEN
    RAISE EXCEPTION 'Só é possível cancelar a inscrição até 3 dias antes da primeira sessão.';
  END IF;

  DELETE FROM public.event_registrations WHERE id = _registration_id;
  RETURN _reg.proof_path;
END;
$function$

;

-- ---------- 2) Inscrição manual ----------

-- Pessoas sem conta: user_id vazio. Não pode haver duas inscrições com o mesmo email no mesmo evento.
ALTER TABLE public.event_registrations ALTER COLUMN user_id DROP NOT NULL;
CREATE UNIQUE INDEX event_registrations_event_email_noaccount_key
  ON public.event_registrations (event_id, lower(email)) WHERE user_id IS NULL;

-- Origem "admin" (inscrita pelo administrador).
ALTER TABLE public.event_registrations DROP CONSTRAINT event_registrations_source_check;
ALTER TABLE public.event_registrations ADD CONSTRAINT event_registrations_source_check
  CHECK (source = ANY (ARRAY['direct', 'renewal', 'admin']));

CREATE OR REPLACE FUNCTION public.admin_add_registration(
  _event_id UUID, _option_id UUID, _user_id UUID, _full_name TEXT, _email TEXT, _phone TEXT,
  _paid BOOLEAN DEFAULT false, _auto_renew BOOLEAN DEFAULT false, _force BOOLEAN DEFAULT false
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _ev  public.events%ROWTYPE;
  _opt public.event_options%ROWTYPE;
  _id  UUID;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'Apenas administradores.';
  END IF;
  IF length(trim(coalesce(_full_name, ''))) < 2 THEN
    RAISE EXCEPTION 'Indique o nome completo.';
  END IF;
  IF _user_id IS NOT NULL THEN
    SELECT email INTO _email FROM auth.users WHERE id = _user_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Conta não encontrada.'; END IF;
  END IF;
  _email := lower(trim(coalesce(_email, '')));
  IF _email !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'Indique um email válido.';
  END IF;
  IF length(regexp_replace(coalesce(_phone, ''), '\D', '', 'g')) NOT BETWEEN 9 AND 15 THEN
    RAISE EXCEPTION 'Indique um número de telemóvel válido.';
  END IF;
  -- Sem conta indicada, mas o email já tem conta: fica ligado a essa conta.
  IF _user_id IS NULL THEN
    SELECT id INTO _user_id FROM auth.users WHERE lower(email) = _email LIMIT 1;
  END IF;

  SELECT * INTO _ev FROM public.events WHERE id = _event_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Evento não encontrado.'; END IF;
  SELECT * INTO _opt FROM public.event_options WHERE id = _option_id AND event_id = _event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Escolha uma opção válida.'; END IF;

  IF EXISTS (SELECT 1 FROM public.event_registrations r WHERE r.event_id = _event_id
             AND ((_user_id IS NOT NULL AND r.user_id = _user_id) OR lower(r.email) = _email)) THEN
    RAISE EXCEPTION 'Esta pessoa já está inscrita neste evento.';
  END IF;

  IF NOT _force THEN
    BEGIN
      PERFORM public.assert_option_has_seats(_option_id);
    EXCEPTION WHEN raise_exception THEN
      RAISE EXCEPTION 'SEM_VAGAS: %', SQLERRM;
    END;
  END IF;

  INSERT INTO public.event_registrations (event_id, option_id, user_id, full_name, email, phone, payment_status, source)
  VALUES (_event_id, _option_id, _user_id, trim(_full_name), _email, trim(_phone),
          CASE WHEN _paid THEN 'paid' ELSE 'unpaid' END, 'admin')
  RETURNING id INTO _id;

  IF _auto_renew AND _user_id IS NOT NULL THEN
    INSERT INTO public.event_subscriptions (user_id, series_id, option_series_key, full_name, email, phone, active)
    VALUES (_user_id, _ev.series_id, _opt.series_key, trim(_full_name), _email, trim(_phone), true)
    ON CONFLICT (user_id, series_id) DO UPDATE SET
      option_series_key = EXCLUDED.option_series_key, full_name = EXCLUDED.full_name,
      email = EXCLUDED.email, phone = EXCLUDED.phone, active = true;
  END IF;

  RETURN _id;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_add_registration(UUID, UUID, UUID, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_add_registration(UUID, UUID, UUID, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, BOOLEAN) TO authenticated;

-- Quem cria conta com o email de uma inscrição feita pelo administrador passa a vê-la como sua.
-- Só com o email confirmado. Devolve quantas inscrições foram associadas.
CREATE OR REPLACE FUNCTION public.claim_my_registrations()
RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _uid UUID := auth.uid();
  _email TEXT;
  _n INTEGER;
BEGIN
  IF _uid IS NULL THEN RETURN 0; END IF;
  SELECT lower(email) INTO _email FROM auth.users WHERE id = _uid AND email_confirmed_at IS NOT NULL;
  IF _email IS NULL THEN RETURN 0; END IF;
  UPDATE public.event_registrations r SET user_id = _uid
   WHERE r.user_id IS NULL AND lower(r.email) = _email
     AND NOT EXISTS (SELECT 1 FROM public.event_registrations x WHERE x.event_id = r.event_id AND x.user_id = _uid);
  GET DIAGNOSTICS _n = ROW_COUNT;
  RETURN _n;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_my_registrations() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_my_registrations() TO authenticated;
