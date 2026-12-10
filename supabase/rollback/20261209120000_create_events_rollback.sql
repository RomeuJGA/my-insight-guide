-- Desfaz 20261209120000_create_events.sql (apaga eventos, inscrições e políticas).
-- ATENÇÃO: apaga todos os dados de eventos. Os ficheiros dos buckets têm de ser
-- apagados antes no painel Storage (o Supabase não deixa apagar ficheiros por SQL).

DROP POLICY IF EXISTS "Users upload own proofs" ON storage.objects;
DROP POLICY IF EXISTS "Users read own proofs, admins read all" ON storage.objects;
DROP POLICY IF EXISTS "Users delete own proofs, admins delete any" ON storage.objects;
DROP POLICY IF EXISTS "Admins manage event images" ON storage.objects;
DELETE FROM storage.buckets WHERE id IN ('event-proofs', 'event-images');

DROP FUNCTION IF EXISTS public.cancel_registration(UUID);
DROP FUNCTION IF EXISTS public.submit_payment_proof(UUID, TEXT);
DROP FUNCTION IF EXISTS public.register_for_event(UUID, TEXT, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.list_events();

DROP TABLE IF EXISTS public.event_private_info;
DROP TABLE IF EXISTS public.event_registrations;
DROP TABLE IF EXISTS public.events;

-- Desfaz 20261210090000_schedule_event_cleanup.sql
-- SELECT cron.unschedule('cleanup-event-data');
-- DELETE FROM vault.secrets WHERE name = 'cleanup_anon_key';

-- Desfaz 20261210100000_events_maps_url.sql (correr antes do resto, se só quiser tirar o mapa):
-- ALTER TABLE public.events DROP COLUMN maps_url;  -- e recriar list_events sem maps_url
