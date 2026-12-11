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

-- 20261210150000_event_option_requirements.sql (preço especial):
--   repor as funções register_for_event, change_registration_option, process_event_renewals e
--   admin_save_event de 20261210130000 e depois:
--   DROP FUNCTION public.my_qualified_options(); DROP FUNCTION public.option_part_set(UUID);
--   DROP FUNCTION public.assert_option_requirement(UUID, UUID);
--   DROP FUNCTION public.user_meets_option_requirement(UUID, UUID);
--   ALTER TABLE public.event_options DROP COLUMN requires_series_id;
--   (cópia das funções anteriores: backups/functions-before-prereq-20261210.csv)

-- 20261210170000_event_access.sql (acesso só para aprovados):
--   DROP POLICY "Approved users see published and cancelled events" ON public.events;
--   CREATE POLICY "Signed-in users see published and cancelled events" ON public.events FOR SELECT
--     TO authenticated USING (status IN ('published', 'cancelled'));
--   repor register_for_event e process_event_renewals de 20261210150000; depois
--   DROP FUNCTION public.request_event_access(TEXT, TEXT); DROP FUNCTION public.my_event_access();
--   DROP FUNCTION public.has_event_access(UUID); DROP TABLE public.event_access;

-- 20261210200000_event_announcements (aviso de novo evento):
--   DROP FUNCTION IF EXISTS public.event_announcement_recipients(UUID);
--   DROP TABLE IF EXISTS public.event_mail_prefs;
--   DROP TABLE IF EXISTS public.event_announcements;
--   Edge Functions: event-announce, event-mail-prefs

-- 20261211100000_event_deadline_reminders (lembrete do último dia):
--   DROP FUNCTION IF EXISTS public.deadline_reminder_recipients(UUID);
--   DROP FUNCTION IF EXISTS public.due_deadline_reminder_events();
--   DROP FUNCTION IF EXISTS public.deadline_reminder_at(TIMESTAMPTZ);
--   DROP TABLE IF EXISTS public.event_deadline_reminders;
--   (e retirar o passo "Último dia de inscrição" de supabase/functions/event-reminders)

-- 20261211110000_event_change_limit_and_manual_registration:
--   change_registration_option / cancel_registration: repor INTERVAL '24 hours' (ver 20261210150000 e 20261210110000)
--   DROP FUNCTION IF EXISTS public.claim_my_registrations();
--   DROP FUNCTION IF EXISTS public.admin_add_registration(UUID, UUID, UUID, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, BOOLEAN);
--   DROP INDEX IF EXISTS event_registrations_event_email_noaccount_key;
--   (só depois de apagar/associar inscrições sem conta) ALTER TABLE public.event_registrations ALTER COLUMN user_id SET NOT NULL;
--   repor event_registrations_source_check com ('direct','renewal')
