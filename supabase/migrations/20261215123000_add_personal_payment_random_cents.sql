ALTER TABLE public.admin_config
  ADD COLUMN IF NOT EXISTS personal_payment_random_cents boolean NOT NULL DEFAULT true;
