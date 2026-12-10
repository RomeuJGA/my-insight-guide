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

-- Desfaz 20261210110000_event_parts_and_options.sql: a forma mais simples é correr este
-- script inteiro (apaga tudo o que é de eventos) e aplicar de novo 20261209120000 e 20261210100000.
-- Funções e tabelas criadas por ela:
-- DROP FUNCTION IF EXISTS public.admin_save_event(JSONB, JSONB, JSONB);
-- DROP FUNCTION IF EXISTS public.change_registration_option(UUID, UUID);
-- DROP FUNCTION IF EXISTS public.register_for_event(UUID, UUID, TEXT, TEXT, TEXT, TEXT);
-- DROP FUNCTION IF EXISTS public.assert_option_has_seats(UUID, UUID);
-- DROP FUNCTION IF EXISTS public.event_part_seats();
-- DROP FUNCTION IF EXISTS public.option_first_start(UUID);
-- DROP FUNCTION IF EXISTS public.lisbon_day_before(TIMESTAMPTZ);
-- DROP TABLE IF EXISTS public.event_option_parts, public.event_options, public.event_part_private, public.event_parts;

-- Desfaz 20261210140000_schedule_event_jobs.sql e 20261210130000_event_emails_and_renewals.sql:
-- SELECT cron.unschedule('process-event-renewals'); SELECT cron.unschedule('cleanup-event-data');
-- DELETE FROM vault.secrets WHERE name = 'events_cron_secret';
-- DROP FUNCTION IF EXISTS public.process_event_renewals(), public.confirm_my_renewal(UUID), public.set_auto_renew(UUID, BOOLEAN);
-- DROP TABLE IF EXISTS public.event_action_tokens, public.event_renewal_log, public.event_subscriptions;
-- ALTER TABLE public.event_registrations DROP COLUMN source, DROP COLUMN renewal_status, DROP COLUMN confirmation_sent_at;
-- ALTER TABLE public.event_options DROP COLUMN series_key;  ALTER TABLE public.events DROP COLUMN series_id;
