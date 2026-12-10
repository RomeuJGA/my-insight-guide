-- Mensagens do editor: "parte" passa a "actividade" (só texto).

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
    RAISE EXCEPTION 'A actividade "%" tem inscritos e não pode ser apagada.', _name;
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
      RAISE EXCEPTION 'A opção "%" tem de incluir pelo menos uma actividade.', _o->>'name';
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
