ALTER TABLE public.credit_packages
  ADD COLUMN IF NOT EXISTS future_price_eur NUMERIC(10,2) DEFAULT NULL;
