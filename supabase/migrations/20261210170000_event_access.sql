-- =============================================================
-- Acesso à área de eventos só para pessoas aprovadas pelo administrador
--
-- Uma vez aprovada, a pessoa tem acesso sempre, até o acesso ser retirado.
-- Quem não tem acesso não vê eventos nem se pode inscrever (as regras da base
-- de dados garantem-no). Quem já tem inscrições continua a ver esses eventos.
-- =============================================================

CREATE TABLE public.event_access (
  user_id      UUID        PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  status       TEXT        NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  full_name    TEXT,
  email        TEXT,
  message      TEXT,
  requested_at TIMESTAMPTZ,
  decided_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER event_access_touch BEFORE UPDATE ON public.event_access
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

ALTER TABLE public.event_access ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users read own access" ON public.event_access FOR SELECT TO authenticated
  USING (user_id = auth.uid());
CREATE POLICY "Admins manage access" ON public.event_access FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin')) WITH CHECK (public.has_role(auth.uid(), 'admin'));

CREATE OR REPLACE FUNCTION public.has_event_access(_uid UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT _uid IS NOT NULL AND (
    public.has_role(_uid, 'admin')
    OR EXISTS (SELECT 1 FROM public.event_access a WHERE a.user_id = _uid AND a.status = 'approved')
  );
$$;

-- Estado do acesso de quem tem sessão iniciada: approved | pending | rejected | none
CREATE OR REPLACE FUNCTION public.my_event_access()
RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN public.has_event_access(auth.uid()) THEN 'approved'
    ELSE COALESCE((SELECT status FROM public.event_access WHERE user_id = auth.uid()), 'none')
  END;
$$;

-- Pedir acesso (uma vez; um pedido recusado não pode ser repetido pela própria pessoa).
CREATE OR REPLACE FUNCTION public.request_event_access(_full_name TEXT, _message TEXT DEFAULT NULL)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _uid UUID := auth.uid();
  _cur TEXT;
BEGIN
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Tem de iniciar sessão.';
  END IF;
  IF length(trim(coalesce(_full_name, ''))) < 2 THEN
    RAISE EXCEPTION 'Indique o seu nome.';
  END IF;
  SELECT status INTO _cur FROM public.event_access WHERE user_id = _uid;
  IF _cur IS NOT NULL THEN
    RETURN _cur;
  END IF;
  INSERT INTO public.event_access (user_id, status, full_name, email, message, requested_at)
  VALUES (_uid, 'pending', trim(_full_name), (SELECT email FROM auth.users WHERE id = _uid),
          NULLIF(left(trim(coalesce(_message, '')), 1000), ''), now());
  RETURN 'pending';
END;
$$;

-- Quem já está inscrito ou tem renovação automática fica aprovado desde já.
INSERT INTO public.event_access (user_id, status, full_name, email, decided_at)
SELECT DISTINCT ON (r.user_id) r.user_id, 'approved', r.full_name, r.email, now()
FROM public.event_registrations r
ORDER BY r.user_id, r.created_at DESC
ON CONFLICT (user_id) DO NOTHING;
INSERT INTO public.event_access (user_id, status, full_name, email, decided_at)
SELECT s.user_id, 'approved', s.full_name, s.email, now()
FROM public.event_subscriptions s WHERE s.active
ON CONFLICT (user_id) DO NOTHING;

-- ---------- Ver eventos: só com acesso (ou com inscrição nesse evento) ----------
-- As partes, opções e ligações dependem desta regra, por isso ficam também protegidas.

DROP POLICY "Signed-in users see published and cancelled events" ON public.events;
CREATE POLICY "Approved users see published and cancelled events" ON public.events FOR SELECT TO authenticated
  USING (
    status IN ('published', 'cancelled')
    AND (
      public.has_event_access(auth.uid())
      OR EXISTS (SELECT 1 FROM public.event_registrations r WHERE r.event_id = events.id AND r.user_id = auth.uid())
    )
  );

-- ---------- Inscrição e renovação: confirmam o acesso ----------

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
      AND public.has_event_access(s.user_id)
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

-- ---------- Permissões ----------

REVOKE ALL ON FUNCTION public.has_event_access(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.my_event_access() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.request_event_access(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_event_access(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.my_event_access() TO authenticated;
GRANT EXECUTE ON FUNCTION public.request_event_access(TEXT, TEXT) TO authenticated;
