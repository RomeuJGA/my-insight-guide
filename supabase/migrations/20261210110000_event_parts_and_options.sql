-- =============================================================
-- Fase A: partes do evento e tipos de inscrição (opções)
--
-- Partes  = actividades com data, local e link reservado (ex.: Curso presencial,
--           Curso online, Meditações online às quartas).
-- Opções  = o que a pessoa escolhe ao inscrever-se, com preço e as partes incluídas.
-- Um evento simples tem uma parte e uma opção.
-- =============================================================

-- ---------- Novas tabelas ----------

CREATE TABLE public.event_parts (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id     UUID        NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  name         TEXT        NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  starts_at    TIMESTAMPTZ NOT NULL,           -- primeira (ou única) sessão
  ends_at      TIMESTAMPTZ,                    -- fim da primeira sessão
  recurrence   TEXT        NOT NULL DEFAULT 'none' CHECK (recurrence IN ('none', 'weekly')),
  repeat_until DATE,                           -- última data das sessões semanais
  location     TEXT,
  maps_url     TEXT        CHECK (maps_url IS NULL OR (maps_url ~* '^https://' AND length(maps_url) <= 2000)),
  capacity     INTEGER     CHECK (capacity IS NULL OR capacity > 0),
  sort_order   INTEGER     NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at >= starts_at)
);
CREATE INDEX event_parts_event_idx ON public.event_parts (event_id);

-- Link Zoom, morada exacta...: só para quem tem a parte na sua opção, a partir do dia anterior.
CREATE TABLE public.event_part_private (
  part_id    UUID PRIMARY KEY REFERENCES public.event_parts(id) ON DELETE CASCADE,
  info       TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.event_options (
  id          UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id    UUID          NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  name        TEXT          NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  description TEXT,
  price_eur   NUMERIC(10,2) CHECK (price_eur IS NULL OR price_eur >= 0),
  pay_on_day  BOOLEAN       NOT NULL DEFAULT false,
  active      BOOLEAN       NOT NULL DEFAULT true,   -- escondida = não aparece a quem se inscreve
  sort_order  INTEGER       NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ   NOT NULL DEFAULT now()
);
CREATE INDEX event_options_event_idx ON public.event_options (event_id);

CREATE TABLE public.event_option_parts (
  option_id UUID NOT NULL REFERENCES public.event_options(id) ON DELETE CASCADE,
  part_id   UUID NOT NULL REFERENCES public.event_parts(id) ON DELETE CASCADE,
  PRIMARY KEY (option_id, part_id)
);
CREATE INDEX event_option_parts_part_idx ON public.event_option_parts (part_id);

CREATE TRIGGER event_parts_touch BEFORE UPDATE ON public.event_parts
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
CREATE TRIGGER event_part_private_touch BEFORE UPDATE ON public.event_part_private
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
CREATE TRIGGER event_options_touch BEFORE UPDATE ON public.event_options
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ---------- Converter eventos que já existam em eventos simples ----------

INSERT INTO public.event_parts (event_id, name, starts_at, ends_at, location, maps_url, capacity)
SELECT id, 'Evento', starts_at, ends_at, location, maps_url, capacity FROM public.events;

INSERT INTO public.event_part_private (part_id, info)
SELECT p.id, i.info FROM public.event_private_info i JOIN public.event_parts p ON p.event_id = i.event_id;

INSERT INTO public.event_options (event_id, name, price_eur, pay_on_day)
SELECT id, 'Inscrição', price_eur, pay_on_day FROM public.events;

INSERT INTO public.event_option_parts (option_id, part_id)
SELECT o.id, p.id FROM public.event_options o JOIN public.event_parts p ON p.event_id = o.event_id;

ALTER TABLE public.event_registrations
  ADD COLUMN option_id UUID REFERENCES public.event_options(id) ON DELETE RESTRICT;
UPDATE public.event_registrations r
   SET option_id = o.id FROM public.event_options o WHERE o.event_id = r.event_id;
ALTER TABLE public.event_registrations ALTER COLUMN option_id SET NOT NULL;
CREATE INDEX event_registrations_option_idx ON public.event_registrations (option_id);

-- ---------- Limpar a estrutura antiga ----------

DROP FUNCTION IF EXISTS public.list_events();
DROP FUNCTION IF EXISTS public.register_for_event(UUID, TEXT, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.cancel_registration(UUID);
DROP TABLE IF EXISTS public.event_private_info;

-- events.starts_at fica como "primeira sessão do evento" (mantido por admin_save_event).
ALTER TABLE public.events
  DROP COLUMN ends_at,
  DROP COLUMN location,
  DROP COLUMN maps_url,
  DROP COLUMN price_eur,
  DROP COLUMN capacity,
  DROP COLUMN pay_on_day;

-- ---------- Regras de acesso ----------

ALTER TABLE public.event_parts        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_part_private ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_options      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_option_parts ENABLE ROW LEVEL SECURITY;

-- Partes e opções: visíveis quando o evento é visível (a regra de events aplica-se na subconsulta).
CREATE POLICY "Read parts of visible events" ON public.event_parts FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.events e WHERE e.id = event_parts.event_id));
CREATE POLICY "Admins manage parts" ON public.event_parts FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));

CREATE POLICY "Read options of visible events" ON public.event_options FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.events e WHERE e.id = event_options.event_id));
CREATE POLICY "Admins manage options" ON public.event_options FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));

CREATE POLICY "Read option parts of visible events" ON public.event_option_parts FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.event_options o WHERE o.id = event_option_parts.option_id));
CREATE POLICY "Admins manage option parts" ON public.event_option_parts FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));

-- 00:00 (hora de Lisboa) do dia anterior a uma data.
CREATE OR REPLACE FUNCTION public.lisbon_day_before(_ts TIMESTAMPTZ)
RETURNS TIMESTAMPTZ LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT (((_ts AT TIME ZONE 'Europe/Lisbon')::date - 1)::timestamp) AT TIME ZONE 'Europe/Lisbon';
$$;

-- Informação reservada: só quem tem a parte na opção, e só a partir do dia anterior à primeira sessão.
CREATE POLICY "Registrants read part info from the day before" ON public.event_part_private
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.event_registrations r
      JOIN public.event_option_parts op ON op.option_id = r.option_id
      JOIN public.event_parts p ON p.id = op.part_id
      WHERE r.user_id = auth.uid()
        AND op.part_id = event_part_private.part_id
        AND now() >= public.lisbon_day_before(p.starts_at)
    )
  );
CREATE POLICY "Admins manage part info" ON public.event_part_private FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));

-- ---------- Funções ----------

-- Primeira sessão incluída numa opção.
CREATE OR REPLACE FUNCTION public.option_first_start(_option_id UUID)
RETURNS TIMESTAMPTZ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT min(p.starts_at)
  FROM public.event_option_parts op JOIN public.event_parts p ON p.id = op.part_id
  WHERE op.option_id = _option_id;
$$;

-- Lugares ocupados por parte (para mostrar vagas), só de eventos visíveis.
-- has_info indica se há informação reservada, sem a revelar (para mostrar "disponível a partir de").
CREATE OR REPLACE FUNCTION public.event_part_seats()
RETURNS TABLE (part_id UUID, taken INTEGER, has_info BOOLEAN)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.id, count(r.id)::int,
         EXISTS (SELECT 1 FROM public.event_part_private i WHERE i.part_id = p.id AND trim(i.info) <> '')
  FROM public.event_parts p
  JOIN public.events e ON e.id = p.event_id
  LEFT JOIN public.event_option_parts op ON op.part_id = p.id
  LEFT JOIN public.event_registrations r ON r.option_id = op.option_id
  WHERE auth.uid() IS NOT NULL
    AND (e.status IN ('published', 'cancelled') OR public.has_role(auth.uid(), 'admin'))
  GROUP BY p.id;
$$;

-- Verifica as vagas das partes de uma opção (ignorando, se indicada, uma inscrição que vai mudar).
CREATE OR REPLACE FUNCTION public.assert_option_has_seats(_option_id UUID, _ignore_registration UUID DEFAULT NULL)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _p RECORD;
  _taken INTEGER;
BEGIN
  FOR _p IN
    SELECT p.id, p.name, p.capacity
    FROM public.event_option_parts op JOIN public.event_parts p ON p.id = op.part_id
    WHERE op.option_id = _option_id AND p.capacity IS NOT NULL
  LOOP
    SELECT count(*) INTO _taken
    FROM public.event_registrations r
    JOIN public.event_option_parts op2 ON op2.option_id = r.option_id
    WHERE op2.part_id = _p.id
      AND (_ignore_registration IS NULL OR r.id <> _ignore_registration);
    IF _taken >= _p.capacity THEN
      RAISE EXCEPTION 'Já não há vagas para "%".', _p.name;
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.register_for_event(
  _event_id UUID, _option_id UUID, _full_name TEXT, _email TEXT, _phone TEXT, _notes TEXT DEFAULT NULL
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

  -- Bloqueia o evento para que inscrições simultâneas não ultrapassem as vagas.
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
  RETURN _id;
END;
$$;

-- Mudar de opção: até 24 h antes da primeira sessão (da opção actual e da nova).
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
END;
$$;

-- Cancelar: até 24 h antes da primeira sessão da opção da pessoa.
CREATE OR REPLACE FUNCTION public.cancel_registration(_registration_id UUID)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _uid UUID := auth.uid();
  _reg public.event_registrations%ROWTYPE;
BEGIN
  SELECT * INTO _reg FROM public.event_registrations
    WHERE id = _registration_id AND user_id = _uid FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inscrição não encontrada.';
  END IF;

  IF now() > public.option_first_start(_reg.option_id) - INTERVAL '24 hours' THEN
    RAISE EXCEPTION 'Só é possível cancelar a inscrição até 24 horas antes da primeira sessão.';
  END IF;

  DELETE FROM public.event_registrations WHERE id = _registration_id;
  RETURN _reg.proof_path;
END;
$$;

-- Guardar um evento com as partes e opções numa só transacção (só administradores).
-- Os ids de partes e opções novas são gerados pela aplicação, para as ligações funcionarem.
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

  -- Evento (starts_at provisório; acertado no fim).
  INSERT INTO public.events (id, title, description, starts_at, payment_instructions,
                             registration_deadline, image_url, status)
  VALUES (_eid, trim(_event->>'title'), COALESCE(_event->>'description', ''), now(),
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

  -- Opções retiradas: não se apagam se tiverem inscritos.
  SELECT o.name INTO _name
  FROM public.event_options o
  WHERE o.event_id = _eid AND NOT (o.id = ANY(_opt_ids))
    AND EXISTS (SELECT 1 FROM public.event_registrations r WHERE r.option_id = o.id)
  LIMIT 1;
  IF _name IS NOT NULL THEN
    RAISE EXCEPTION 'A opção "%" tem inscritos e não pode ser apagada. Pode escondê-la.', _name;
  END IF;

  -- Partes retiradas: não se apagam se fizerem parte de uma opção com inscritos.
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
    INSERT INTO public.event_options (id, event_id, name, description, price_eur, pay_on_day, active, sort_order)
    VALUES ((_o->>'id')::uuid, _eid, trim(_o->>'name'), NULLIF(trim(_o->>'description'), ''),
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

REVOKE ALL ON FUNCTION public.option_first_start(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.event_part_seats() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.assert_option_has_seats(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.register_for_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.change_registration_option(UUID, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.cancel_registration(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_save_event(JSONB, JSONB, JSONB) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.option_first_start(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.event_part_seats() TO authenticated;
GRANT EXECUTE ON FUNCTION public.register_for_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.change_registration_option(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_registration(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_save_event(JSONB, JSONB, JSONB) TO authenticated;
