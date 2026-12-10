-- =============================================================
-- Emails de eventos e renovação automática mensal (Fase B)
--
-- Série      = eventos mensais "iguais" (o duplicado fica na mesma série).
-- series_key = identifica a mesma opção de mês para mês (copiada ao duplicar).
-- Subscrição = a pessoa pediu para ser inscrita todos os meses na série.
-- =============================================================

-- ---------- Colunas novas ----------

ALTER TABLE public.events ADD COLUMN series_id UUID;
UPDATE public.events SET series_id = id WHERE series_id IS NULL;
ALTER TABLE public.events ALTER COLUMN series_id SET NOT NULL;
CREATE INDEX events_series_idx ON public.events (series_id);

ALTER TABLE public.event_options ADD COLUMN series_key UUID NOT NULL DEFAULT gen_random_uuid();

ALTER TABLE public.event_registrations
  ADD COLUMN source TEXT NOT NULL DEFAULT 'direct' CHECK (source IN ('direct', 'renewal')),
  ADD COLUMN renewal_status TEXT CHECK (renewal_status IS NULL OR renewal_status IN ('pending', 'confirmed')),
  ADD COLUMN confirmation_sent_at TIMESTAMPTZ;

-- Códigos dos links do email (confirmar/cancelar sem iniciar sessão).
-- Sem regras de acesso: só o servidor (service_role) os lê e cria.
CREATE TABLE public.event_action_tokens (
  registration_id UUID PRIMARY KEY REFERENCES public.event_registrations(id) ON DELETE CASCADE,
  token           UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.event_action_tokens ENABLE ROW LEVEL SECURITY;

-- ---------- Subscrições (renovação automática) ----------

CREATE TABLE public.event_subscriptions (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  series_id         UUID        NOT NULL,
  option_series_key UUID        NOT NULL,
  full_name         TEXT        NOT NULL,
  email             TEXT        NOT NULL,
  phone             TEXT        NOT NULL,
  active            BOOLEAN     NOT NULL DEFAULT true,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, series_id)
);
CREATE TRIGGER event_subscriptions_touch BEFORE UPDATE ON public.event_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

ALTER TABLE public.event_subscriptions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users read own subscriptions" ON public.event_subscriptions FOR SELECT TO authenticated
  USING (user_id = auth.uid());
CREATE POLICY "Admins manage subscriptions" ON public.event_subscriptions FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));

-- Registo de cada tentativa de renovação (evita repetir e guarda o motivo quando falha).
CREATE TABLE public.event_renewal_log (
  subscription_id UUID        NOT NULL REFERENCES public.event_subscriptions(id) ON DELETE CASCADE,
  event_id        UUID        NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  outcome         TEXT        NOT NULL CHECK (outcome IN ('renewed', 'no_seats', 'option_unavailable', 'closed', 'cancelled')),
  registration_id UUID,
  email_sent_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (subscription_id, event_id)
);
ALTER TABLE public.event_renewal_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admins read renewal log" ON public.event_renewal_log FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));

-- ---------- Inscrição (com renovação automática opcional) ----------

DROP FUNCTION IF EXISTS public.register_for_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT);

CREATE FUNCTION public.register_for_event(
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
  IF length(trim(coalesce(_full_name, ''))) < 2 THEN
    RAISE EXCEPTION 'Indique o seu nome completo.';
  END IF;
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

-- Ligar/desligar a renovação automática a partir de uma inscrição da série.
CREATE OR REPLACE FUNCTION public.set_auto_renew(_registration_id UUID, _on BOOLEAN)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _uid UUID := auth.uid();
  _reg public.event_registrations%ROWTYPE;
  _series UUID;
  _key UUID;
BEGIN
  SELECT * INTO _reg FROM public.event_registrations WHERE id = _registration_id AND user_id = _uid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inscrição não encontrada.';
  END IF;
  SELECT series_id INTO _series FROM public.events WHERE id = _reg.event_id;
  SELECT series_key INTO _key FROM public.event_options WHERE id = _reg.option_id;

  IF _on THEN
    INSERT INTO public.event_subscriptions (user_id, series_id, option_series_key, full_name, email, phone, active)
    VALUES (_uid, _series, _key, _reg.full_name, _reg.email, _reg.phone, true)
    ON CONFLICT (user_id, series_id) DO UPDATE SET
      option_series_key = EXCLUDED.option_series_key, full_name = EXCLUDED.full_name,
      email = EXCLUDED.email, phone = EXCLUDED.phone, active = true;
  ELSE
    UPDATE public.event_subscriptions SET active = false WHERE user_id = _uid AND series_id = _series;
  END IF;
END;
$$;

-- Confirmar uma renovação a partir do site (com sessão iniciada).
CREATE OR REPLACE FUNCTION public.confirm_my_renewal(_registration_id UUID)
RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE public.event_registrations SET renewal_status = 'confirmed'
  WHERE id = _registration_id AND user_id = auth.uid() AND source = 'renewal';
$$;

-- Mudar de opção: igual à anterior, e a renovação passa a usar a nova opção.
CREATE OR REPLACE FUNCTION public.change_registration_option(_registration_id UUID, _option_id UUID)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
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

  IF now() > public.option_first_start(_old.id) - INTERVAL '24 hours'
     OR now() > public.option_first_start(_new.id) - INTERVAL '24 hours' THEN
    RAISE EXCEPTION 'Só é possível mudar de opção até 24 horas antes da primeira sessão.';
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
$$;

-- ---------- Renovação (corre todos os dias; só o servidor a chama) ----------
-- Inscreve cada subscrição activa no evento publicado da série cujo mês já começou
-- (hora de Lisboa) e ainda não aconteceu. Devolve o que fez, para enviar os emails.
CREATE OR REPLACE FUNCTION public.process_event_renewals()
RETURNS TABLE (outcome TEXT, subscription_id UUID, event_id UUID, registration_id UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _s     public.event_subscriptions%ROWTYPE;
  _ev    public.events%ROWTYPE;
  _opt   public.event_options%ROWTYPE;
  _first TIMESTAMPTZ;
  _rid   UUID;
  _out   TEXT;
BEGIN
  FOR _s IN SELECT * FROM public.event_subscriptions WHERE active LOOP
    FOR _ev IN
      SELECT e.* FROM public.events e
      WHERE e.series_id = _s.series_id
        AND e.status = 'published'
        AND e.starts_at > now()
        AND now() >= (date_trunc('month', e.starts_at AT TIME ZONE 'Europe/Lisbon') AT TIME ZONE 'Europe/Lisbon')
        AND NOT EXISTS (SELECT 1 FROM public.event_renewal_log l WHERE l.subscription_id = _s.id AND l.event_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM public.event_registrations r WHERE r.event_id = e.id AND r.user_id = _s.user_id)
      ORDER BY e.starts_at
    LOOP
      PERFORM 1 FROM public.events WHERE id = _ev.id FOR UPDATE;
      _rid := NULL;

      -- A mesma opção do mês anterior (pela chave; se não houver, pelo nome).
      SELECT * INTO _opt FROM public.event_options
        WHERE event_options.event_id = _ev.id AND series_key = _s.option_series_key AND active;
      IF NOT FOUND THEN
        SELECT o.* INTO _opt FROM public.event_options o
          JOIN public.event_options prev ON prev.series_key = _s.option_series_key
          WHERE o.event_id = _ev.id AND o.active AND lower(o.name) = lower(prev.name)
          LIMIT 1;
      END IF;

      IF _opt.id IS NULL THEN
        _out := 'option_unavailable';
      ELSE
        _first := public.option_first_start(_opt.id);
        IF _first IS NULL OR now() >= COALESCE(_ev.registration_deadline, _first) THEN
          _out := 'closed';
        ELSE
          BEGIN
            PERFORM public.assert_option_has_seats(_opt.id);
            INSERT INTO public.event_registrations
              (event_id, option_id, user_id, full_name, email, phone, source, renewal_status)
            VALUES (_ev.id, _opt.id, _s.user_id, _s.full_name, _s.email, _s.phone, 'renewal', 'pending')
            RETURNING id INTO _rid;
            _out := 'renewed';
          EXCEPTION WHEN raise_exception THEN
            _out := 'no_seats';
          END;
        END IF;
      END IF;

      INSERT INTO public.event_renewal_log (subscription_id, event_id, outcome, registration_id)
      VALUES (_s.id, _ev.id, _out, _rid);

      outcome := _out; subscription_id := _s.id; event_id := _ev.id; registration_id := _rid;
      RETURN NEXT;
      _opt := NULL;
    END LOOP;
  END LOOP;
END;
$$;

-- ---------- admin_save_event: guarda série e chave das opções ----------

CREATE OR REPLACE FUNCTION public.admin_save_event(_event JSONB, _parts JSONB, _options JSONB)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _eid UUID := (_event->>'id')::uuid;
  _p   JSONB;
  _o   JSONB;
  _pid UUID;
  _part_ids UUID[];
  _opt_ids  UUID[];
  _name TEXT;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'Apenas administradores.';
  END IF;
  IF jsonb_array_length(COALESCE(_parts, '[]')) = 0 THEN
    RAISE EXCEPTION 'O evento precisa de pelo menos uma data.';
  END IF;
  IF jsonb_array_length(COALESCE(_options, '[]')) = 0 THEN
    RAISE EXCEPTION 'O evento precisa de pelo menos uma opção de inscrição.';
  END IF;

  SELECT array_agg((x->>'id')::uuid) INTO _part_ids FROM jsonb_array_elements(_parts) x;
  SELECT array_agg((x->>'id')::uuid) INTO _opt_ids  FROM jsonb_array_elements(_options) x;

  INSERT INTO public.events (id, series_id, title, description, starts_at, payment_instructions,
                             registration_deadline, image_url, status)
  VALUES (_eid, COALESCE(NULLIF(_event->>'series_id', '')::uuid, _eid),
          trim(_event->>'title'), COALESCE(_event->>'description', ''), now(),
          NULLIF(trim(_event->>'payment_instructions'), ''),
          NULLIF(_event->>'registration_deadline', '')::timestamptz,
          NULLIF(_event->>'image_url', ''), COALESCE(_event->>'status', 'draft'))
  ON CONFLICT (id) DO UPDATE SET
    title = EXCLUDED.title,
    description = EXCLUDED.description,
    payment_instructions = EXCLUDED.payment_instructions,
    registration_deadline = EXCLUDED.registration_deadline,
    image_url = EXCLUDED.image_url,
    status = EXCLUDED.status;

  SELECT o.name INTO _name
  FROM public.event_options o
  WHERE o.event_id = _eid AND NOT (o.id = ANY(_opt_ids))
    AND EXISTS (SELECT 1 FROM public.event_registrations r WHERE r.option_id = o.id)
  LIMIT 1;
  IF _name IS NOT NULL THEN
    RAISE EXCEPTION 'A opção "%" tem inscritos e não pode ser apagada. Pode escondê-la.', _name;
  END IF;

  SELECT p.name INTO _name
  FROM public.event_parts p
  WHERE p.event_id = _eid AND NOT (p.id = ANY(_part_ids))
    AND EXISTS (SELECT 1 FROM public.event_option_parts op
                JOIN public.event_registrations r ON r.option_id = op.option_id
                WHERE op.part_id = p.id)
  LIMIT 1;
  IF _name IS NOT NULL THEN
    RAISE EXCEPTION 'A parte "%" tem inscritos e não pode ser apagada.', _name;
  END IF;

  DELETE FROM public.event_option_parts op USING public.event_options o
    WHERE op.option_id = o.id AND o.event_id = _eid;
  DELETE FROM public.event_options WHERE event_id = _eid AND NOT (id = ANY(_opt_ids));
  DELETE FROM public.event_parts   WHERE event_id = _eid AND NOT (id = ANY(_part_ids));

  FOR _p IN SELECT * FROM jsonb_array_elements(_parts) LOOP
    _pid := (_p->>'id')::uuid;
    INSERT INTO public.event_parts (id, event_id, name, starts_at, ends_at, recurrence, repeat_until,
                                    location, maps_url, capacity, sort_order)
    VALUES (_pid, _eid, trim(_p->>'name'), (_p->>'starts_at')::timestamptz,
            NULLIF(_p->>'ends_at', '')::timestamptz, COALESCE(_p->>'recurrence', 'none'),
            NULLIF(_p->>'repeat_until', '')::date, NULLIF(trim(_p->>'location'), ''),
            NULLIF(trim(_p->>'maps_url'), ''), NULLIF(_p->>'capacity', '')::int,
            COALESCE((_p->>'sort_order')::int, 0))
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name, starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at,
      recurrence = EXCLUDED.recurrence, repeat_until = EXCLUDED.repeat_until,
      location = EXCLUDED.location, maps_url = EXCLUDED.maps_url, capacity = EXCLUDED.capacity,
      sort_order = EXCLUDED.sort_order
    WHERE public.event_parts.event_id = _eid;

    INSERT INTO public.event_part_private (part_id, info)
    VALUES (_pid, COALESCE(trim(_p->>'private_info'), ''))
    ON CONFLICT (part_id) DO UPDATE SET info = EXCLUDED.info;
  END LOOP;

  FOR _o IN SELECT * FROM jsonb_array_elements(_options) LOOP
    IF jsonb_array_length(COALESCE(_o->'part_ids', '[]')) = 0 THEN
      RAISE EXCEPTION 'A opção "%" tem de incluir pelo menos uma parte.', _o->>'name';
    END IF;
    INSERT INTO public.event_options (id, event_id, series_key, name, description, price_eur, pay_on_day, active, sort_order)
    VALUES ((_o->>'id')::uuid, _eid, COALESCE(NULLIF(_o->>'series_key', '')::uuid, gen_random_uuid()),
            trim(_o->>'name'), NULLIF(trim(_o->>'description'), ''),
            NULLIF(_o->>'price_eur', '')::numeric, COALESCE((_o->>'pay_on_day')::boolean, false),
            COALESCE((_o->>'active')::boolean, true), COALESCE((_o->>'sort_order')::int, 0))
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name, description = EXCLUDED.description, price_eur = EXCLUDED.price_eur,
      pay_on_day = EXCLUDED.pay_on_day, active = EXCLUDED.active, sort_order = EXCLUDED.sort_order
    WHERE public.event_options.event_id = _eid;

    INSERT INTO public.event_option_parts (option_id, part_id)
    SELECT (_o->>'id')::uuid, (x #>> '{}')::uuid
    FROM jsonb_array_elements(_o->'part_ids') x
    WHERE (x #>> '{}')::uuid = ANY(_part_ids);
  END LOOP;

  UPDATE public.events
     SET starts_at = (SELECT min(starts_at) FROM public.event_parts WHERE event_id = _eid)
   WHERE id = _eid;

  RETURN _eid;
END;
$$;

-- ---------- Permissões ----------

REVOKE ALL ON FUNCTION public.register_for_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_auto_renew(UUID, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.confirm_my_renewal(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.process_event_renewals() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.register_for_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_auto_renew(UUID, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_my_renewal(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.process_event_renewals() TO service_role;
