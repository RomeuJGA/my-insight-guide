-- =============================================================
-- Eventos: divulgação, inscrições e comprovativos de pagamento
-- O pagamento é feito fora do site; aqui só se guarda o comprovativo.
-- =============================================================

-- ---------- Eventos ----------
CREATE TABLE public.events (
  id                    UUID        DEFAULT gen_random_uuid() PRIMARY KEY,
  title                 TEXT        NOT NULL,
  description           TEXT        NOT NULL DEFAULT '',
  starts_at             TIMESTAMPTZ NOT NULL,
  ends_at               TIMESTAMPTZ,
  location              TEXT,
  price_eur             NUMERIC(10,2) CHECK (price_eur IS NULL OR price_eur >= 0),
  payment_instructions  TEXT,
  capacity              INTEGER     CHECK (capacity IS NULL OR capacity > 0),
  registration_deadline TIMESTAMPTZ,
  image_url             TEXT,
  pay_on_day            BOOLEAN     NOT NULL DEFAULT true,
  status                TEXT        NOT NULL DEFAULT 'draft'
                          CHECK (status IN ('draft', 'published', 'cancelled')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at >= starts_at)
);

CREATE INDEX events_starts_at_idx ON public.events (starts_at);

ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Signed-in users see published and cancelled events"
  ON public.events FOR SELECT TO authenticated
  USING (status IN ('published', 'cancelled'));

CREATE POLICY "Admins manage events"
  ON public.events FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_role(auth.uid(), 'admin'));

-- Informação reservada (link online, morada exacta...): só para inscritos.
CREATE TABLE public.event_private_info (
  event_id   UUID PRIMARY KEY REFERENCES public.events(id) ON DELETE CASCADE,
  info       TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.event_private_info ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Admins manage event private info"
  ON public.event_private_info FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_role(auth.uid(), 'admin'));

-- ---------- Inscrições ----------
CREATE TABLE public.event_registrations (
  id                UUID        DEFAULT gen_random_uuid() PRIMARY KEY,
  event_id          UUID        NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  user_id           UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name         TEXT        NOT NULL CHECK (length(trim(full_name)) BETWEEN 2 AND 120),
  email             TEXT        NOT NULL CHECK (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' AND length(email) <= 254),
  phone             TEXT        NOT NULL CHECK (length(regexp_replace(phone, '\D', '', 'g')) BETWEEN 9 AND 15
                                              AND length(phone) <= 30),
  notes             TEXT        CHECK (notes IS NULL OR length(notes) <= 1000),
  -- A pessoa fica inscrita logo; o pagamento é seguido à parte (pode pagar no dia).
  payment_status    TEXT        NOT NULL DEFAULT 'unpaid'
                      CHECK (payment_status IN ('unpaid', 'proof_submitted', 'paid', 'proof_rejected')),
  proof_path        TEXT,
  proof_uploaded_at TIMESTAMPTZ,
  rejection_reason  TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (event_id, user_id)
);

CREATE INDEX event_registrations_user_idx ON public.event_registrations (user_id);

ALTER TABLE public.event_registrations ENABLE ROW LEVEL SECURITY;

-- Cada pessoa só lê as suas inscrições. Criar, enviar comprovativo e cancelar
-- passa pelas funções abaixo, que aplicam as regras (vagas, prazos, 24 horas).
CREATE POLICY "Users read own registrations"
  ON public.event_registrations FOR SELECT TO authenticated
  USING (user_id = auth.uid());

CREATE POLICY "Admins manage registrations"
  ON public.event_registrations FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_role(auth.uid(), 'admin'));

CREATE POLICY "Registered attendees read event private info"
  ON public.event_private_info FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.event_registrations r
    WHERE r.event_id = event_private_info.event_id
      AND r.user_id = auth.uid()
  ));

-- updated_at automático (public.touch_updated_at já existe desde 27/04/2026)
CREATE TRIGGER events_touch BEFORE UPDATE ON public.events
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
CREATE TRIGGER event_registrations_touch BEFORE UPDATE ON public.event_registrations
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
CREATE TRIGGER event_private_info_touch BEFORE UPDATE ON public.event_private_info
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- ---------- Funções ----------

-- Eventos visíveis com o número de lugares ocupados.
CREATE OR REPLACE FUNCTION public.list_events()
RETURNS TABLE (
  id UUID, title TEXT, description TEXT, starts_at TIMESTAMPTZ, ends_at TIMESTAMPTZ,
  location TEXT, price_eur NUMERIC, payment_instructions TEXT, capacity INTEGER,
  registration_deadline TIMESTAMPTZ, image_url TEXT, pay_on_day BOOLEAN, status TEXT,
  seats_taken INTEGER
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT e.id, e.title, e.description, e.starts_at, e.ends_at, e.location, e.price_eur,
         e.payment_instructions, e.capacity, e.registration_deadline, e.image_url, e.pay_on_day,
         e.status,
         (SELECT count(*)::int FROM public.event_registrations r WHERE r.event_id = e.id) AS seats_taken
  FROM public.events e
  WHERE auth.uid() IS NOT NULL
    AND (e.status IN ('published', 'cancelled') OR public.has_role(auth.uid(), 'admin'))
  ORDER BY e.starts_at;
$$;

CREATE OR REPLACE FUNCTION public.register_for_event(
  _event_id UUID, _full_name TEXT, _email TEXT, _phone TEXT, _notes TEXT DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _uid   UUID := auth.uid();
  _ev    public.events%ROWTYPE;
  _taken INTEGER;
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

  -- Bloqueia o evento para que duas inscrições simultâneas não ultrapassem as vagas.
  SELECT * INTO _ev FROM public.events WHERE id = _event_id FOR UPDATE;
  IF NOT FOUND OR _ev.status <> 'published' THEN
    RAISE EXCEPTION 'Este evento não está disponível para inscrições.';
  END IF;
  IF now() >= COALESCE(_ev.registration_deadline, _ev.starts_at) THEN
    RAISE EXCEPTION 'As inscrições para este evento já fecharam.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.event_registrations
             WHERE event_id = _event_id AND user_id = _uid) THEN
    RAISE EXCEPTION 'Já está inscrito neste evento.';
  END IF;
  IF _ev.capacity IS NOT NULL THEN
    SELECT count(*) INTO _taken FROM public.event_registrations
      WHERE event_id = _event_id;
    IF _taken >= _ev.capacity THEN
      RAISE EXCEPTION 'Este evento já está esgotado.';
    END IF;
  END IF;

  INSERT INTO public.event_registrations (event_id, user_id, full_name, email, phone, notes)
  VALUES (_event_id, _uid, trim(_full_name), lower(trim(_email)), trim(_phone), NULLIF(trim(_notes), ''))
  RETURNING id INTO _id;
  RETURN _id;
END;
$$;

-- Associa o ficheiro já enviado para o armazenamento à inscrição.
CREATE OR REPLACE FUNCTION public.submit_payment_proof(_registration_id UUID, _path TEXT)
RETURNS VOID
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
  IF _reg.payment_status = 'paid' THEN
    RAISE EXCEPTION 'O pagamento desta inscrição já está confirmado.';
  END IF;
  IF _path IS NULL OR split_part(_path, '/', 1) <> _uid::text THEN
    RAISE EXCEPTION 'Ficheiro inválido.';
  END IF;

  UPDATE public.event_registrations
     SET proof_path = _path,
         proof_uploaded_at = now(),
         payment_status = 'proof_submitted',
         rejection_reason = NULL
   WHERE id = _registration_id;
END;
$$;

-- A pessoa só pode cancelar até 24 horas antes do início do evento.
-- Devolve o caminho do comprovativo para a aplicação o apagar do armazenamento.
CREATE OR REPLACE FUNCTION public.cancel_registration(_registration_id UUID)
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  _uid   UUID := auth.uid();
  _reg   public.event_registrations%ROWTYPE;
  _start TIMESTAMPTZ;
BEGIN
  SELECT * INTO _reg FROM public.event_registrations
    WHERE id = _registration_id AND user_id = _uid FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inscrição não encontrada.';
  END IF;

  SELECT starts_at INTO _start FROM public.events WHERE id = _reg.event_id;
  IF now() > _start - INTERVAL '24 hours' THEN
    RAISE EXCEPTION 'Só é possível cancelar a inscrição até 24 horas antes do evento.';
  END IF;

  DELETE FROM public.event_registrations WHERE id = _registration_id;
  RETURN _reg.proof_path;
END;
$$;

REVOKE ALL ON FUNCTION public.list_events() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.register_for_event(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.submit_payment_proof(UUID, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.cancel_registration(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_events() TO authenticated;
GRANT EXECUTE ON FUNCTION public.register_for_event(UUID, TEXT, TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.submit_payment_proof(UUID, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_registration(UUID) TO authenticated;

-- ---------- Armazenamento ----------

-- Comprovativos: privados. Pasta = id do utilizador.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('event-proofs', 'event-proofs', false, 5242880,
        ARRAY['application/pdf', 'image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO NOTHING;

CREATE POLICY "Users upload own proofs"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'event-proofs' AND (storage.foldername(name))[1] = auth.uid()::text);

CREATE POLICY "Users read own proofs, admins read all"
  ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'event-proofs' AND (
    (storage.foldername(name))[1] = auth.uid()::text
    OR public.has_role(auth.uid(), 'admin')
  ));

CREATE POLICY "Users delete own proofs, admins delete any"
  ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'event-proofs' AND (
    (storage.foldername(name))[1] = auth.uid()::text
    OR public.has_role(auth.uid(), 'admin')
  ));

-- Imagens dos eventos: públicas, só o administrador envia.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('event-images', 'event-images', true, 5242880,
        ARRAY['image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO NOTHING;

CREATE POLICY "Admins manage event images"
  ON storage.objects FOR ALL TO authenticated
  USING (bucket_id = 'event-images' AND public.has_role(auth.uid(), 'admin'))
  WITH CHECK (bucket_id = 'event-images' AND public.has_role(auth.uid(), 'admin'));
