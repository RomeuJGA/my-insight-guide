-- Agenda a limpeza diária das inscrições e comprovativos com mais de 6 meses
-- (função Edge cleanup-event-data). Requer, antes de correr esta migração,
-- o segredo 'cleanup_anon_key' no Vault com a chave pública (anon) do projecto:
--   select vault.create_secret('<chave anon>', 'cleanup_anon_key');

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

SELECT cron.schedule(
  'cleanup-event-data',
  '30 3 * * *',  -- todos os dias às 03:30 UTC
  $$
  SELECT net.http_post(
    url     := 'https://ffvdfpixenuqiuveinsh.supabase.co/functions/v1/cleanup-event-data',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cleanup_anon_key')
    ),
    body    := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $$
);
