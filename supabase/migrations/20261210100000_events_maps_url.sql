-- Link do Google Maps (ou outro mapa) com a localização do evento.
ALTER TABLE public.events
  ADD COLUMN maps_url TEXT CHECK (maps_url IS NULL OR (maps_url ~* '^https://' AND length(maps_url) <= 2000));

-- list_events passa a devolver maps_url (o tipo de retorno muda, por isso é preciso recriar).
DROP FUNCTION public.list_events();

CREATE FUNCTION public.list_events()
RETURNS TABLE (
  id UUID, title TEXT, description TEXT, starts_at TIMESTAMPTZ, ends_at TIMESTAMPTZ,
  location TEXT, maps_url TEXT, price_eur NUMERIC, payment_instructions TEXT, capacity INTEGER,
  registration_deadline TIMESTAMPTZ, image_url TEXT, pay_on_day BOOLEAN, status TEXT,
  seats_taken INTEGER
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT e.id, e.title, e.description, e.starts_at, e.ends_at, e.location, e.maps_url, e.price_eur,
         e.payment_instructions, e.capacity, e.registration_deadline, e.image_url, e.pay_on_day,
         e.status,
         (SELECT count(*)::int FROM public.event_registrations r WHERE r.event_id = e.id) AS seats_taken
  FROM public.events e
  WHERE auth.uid() IS NOT NULL
    AND (e.status IN ('published', 'cancelled') OR public.has_role(auth.uid(), 'admin'))
  ORDER BY e.starts_at;
$$;

REVOKE ALL ON FUNCTION public.list_events() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_events() TO authenticated;
