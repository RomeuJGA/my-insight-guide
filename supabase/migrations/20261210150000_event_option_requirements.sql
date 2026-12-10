-- =============================================================
-- Preço especial para quem está inscrito noutro evento do mesmo mês
--
-- Ex.: o encontro do 3.º sábado custa 40 EUR a quem está inscrito no curso do
-- 1.º sábado desse mês e 50 EUR a quem não está. A opção de 40 EUR guarda a
-- série do curso (requires_series_id); conta o evento dessa série no mesmo
-- mês (hora de Lisboa). Ao duplicar, a ligação mantém-se e vale para o mês novo.
-- Basta estar inscrito (qualquer estado de pagamento).
-- =============================================================

ALTER TABLE public.event_options ADD COLUMN requires_series_id UUID;

-- A pessoa tem direito à opção? (sem requisito = sim)
CREATE OR REPLACE FUNCTION public.user_meets_option_requirement(_user UUID, _option_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE WHEN o.requires_series_id IS NULL THEN true ELSE EXISTS (
    SELECT 1 FROM public.events pe
    JOIN public.event_registrations r ON r.event_id = pe.id AND r.user_id = _user
    WHERE pe.series_id = o.requires_series_id
      AND pe.id <> o.event_id
      AND date_trunc('month', pe.starts_at AT TIME ZONE 'Europe/Lisbon')
        = date_trunc('month', e.starts_at AT TIME ZONE 'Europe/Lisbon')
  ) END
  FROM public.event_options o JOIN public.events e ON e.id = o.event_id
  WHERE o.id = _option_id;
$$;

CREATE OR REPLACE FUNCTION public.assert_option_requirement(_user UUID, _option_id UUID)
RETURNS VOID
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _title TEXT;
BEGIN
  IF public.user_meets_option_requirement(_user, _option_id) THEN
    RETURN;
  END IF;
  SELECT pe.title INTO _title FROM public.event_options o
    JOIN public.events oe ON oe.id = o.event_id
    JOIN public.events pe ON pe.series_id = o.requires_series_id
    WHERE o.id = _option_id
    ORDER BY (date_trunc('month', pe.starts_at AT TIME ZONE 'Europe/Lisbon')
            = date_trunc('month', oe.starts_at AT TIME ZONE 'Europe/Lisbon')) DESC, pe.starts_at DESC
    LIMIT 1;
  RAISE EXCEPTION 'Esta opção é só para quem está inscrito em "%" deste mês.', COALESCE(_title, 'outro evento');
END;
$$;

-- Partes incluídas numa opção (para encontrar a opção "irmã" com outro preço).
CREATE OR REPLACE FUNCTION public.option_part_set(_option_id UUID)
RETURNS UUID[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(array_agg(part_id ORDER BY part_id), '{}') FROM public.event_option_parts WHERE option_id = _option_id;
$$;

-- Opções com preço especial a que a pessoa com sessão iniciada tem direito.
CREATE OR REPLACE FUNCTION public.my_qualified_options()
RETURNS SETOF UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT o.id FROM public.event_options o
  JOIN public.events e ON e.id = o.event_id
  WHERE o.requires_series_id IS NOT NULL AND e.status = 'published'
    AND auth.uid() IS NOT NULL
    AND public.user_meets_option_requirement(auth.uid(), o.id);
$$;

-- ---------- Inscrição e mudança de opção: confirmam o direito ao preço especial ----------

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
  PERFORM public.assert_option_requirement(_uid, _new.id);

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

-- ---------- Renovação: escolhe o preço certo ----------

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
  _pair  RECORD;
BEGIN
  -- Por ordem de data: o evento do início do mês é renovado antes do que depende dele.
  FOR _pair IN
    SELECT s.id AS sid, e.id AS eid FROM public.event_subscriptions s
    JOIN public.events e ON e.series_id = s.series_id
    WHERE s.active
      AND e.status = 'published'
      AND e.starts_at > now()
      AND now() >= (date_trunc('month', e.starts_at AT TIME ZONE 'Europe/Lisbon') AT TIME ZONE 'Europe/Lisbon')
      AND NOT EXISTS (SELECT 1 FROM public.event_renewal_log l WHERE l.subscription_id = s.id AND l.event_id = e.id)
      AND NOT EXISTS (SELECT 1 FROM public.event_registrations r WHERE r.event_id = e.id AND r.user_id = s.user_id)
    ORDER BY e.starts_at, s.id
  LOOP
      SELECT * INTO _s FROM public.event_subscriptions WHERE id = _pair.sid;
      SELECT * INTO _ev FROM public.events WHERE id = _pair.eid FOR UPDATE;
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

      -- Entre as opções com as mesmas partes, a de preço especial se a pessoa tiver direito.
      IF _opt.id IS NOT NULL THEN
        SELECT o.* INTO _opt FROM public.event_options o
         WHERE o.event_id = _ev.id AND o.active
           AND public.option_part_set(o.id) = public.option_part_set(_opt.id)
           AND public.user_meets_option_requirement(_s.user_id, o.id)
         ORDER BY (o.requires_series_id IS NOT NULL) DESC, (o.id = _opt.id) DESC, o.sort_order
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
END;
$$;

-- ---------- admin_save_event: guarda o requisito ----------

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
    INSERT INTO public.event_options (id, event_id, series_key, name, description, price_eur, pay_on_day, active, sort_order,
                                      requires_series_id)
    VALUES ((_o->>'id')::uuid, _eid, COALESCE(NULLIF(_o->>'series_key', '')::uuid, gen_random_uuid()),
            trim(_o->>'name'), NULLIF(trim(_o->>'description'), ''),
            NULLIF(_o->>'price_eur', '')::numeric, COALESCE((_o->>'pay_on_day')::boolean, false),
            COALESCE((_o->>'active')::boolean, true), COALESCE((_o->>'sort_order')::int, 0),
            NULLIF(_o->>'requires_series_id', '')::uuid)
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name, description = EXCLUDED.description, price_eur = EXCLUDED.price_eur,
      pay_on_day = EXCLUDED.pay_on_day, active = EXCLUDED.active, sort_order = EXCLUDED.sort_order,
      requires_series_id = EXCLUDED.requires_series_id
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

REVOKE ALL ON FUNCTION public.user_meets_option_requirement(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assert_option_requirement(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.option_part_set(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.my_qualified_options() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_qualified_options() TO authenticated;
