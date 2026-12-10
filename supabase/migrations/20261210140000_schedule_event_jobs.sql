-- Tarefas diárias dos eventos (pg_cron + pg_net):
--  - 07:00 UTC: renovações automáticas mensais (process-event-renewals)
--  - 03:30 UTC: limpeza de inscrições e comprovativos 6 meses após o evento (cleanup-event-data)
-- As funções exigem o cabeçalho x-cron-secret, guardado no Vault como 'events_cron_secret'
-- (o mesmo valor do segredo CRON_SECRET das Edge Functions). Criar antes:
--   select vault.create_secret('<segredo>', 'events_cron_secret');

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

SELECT cron.schedule(
  'process-event-renewals',
  '0 7 * * *',
  $$
  SELECT net.http_post(
    url     := 'https://ffvdfpixenuqiuveinsh.supabase.co/functions/v1/process-event-renewals',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'events_cron_secret')
    ),
    body    := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);

SELECT cron.schedule(
  'cleanup-event-data',
  '30 3 * * *',
  $$
  SELECT net.http_post(
    url     := 'https://ffvdfpixenuqiuveinsh.supabase.co/functions/v1/cleanup-event-data',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'events_cron_secret')
    ),
    body    := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
