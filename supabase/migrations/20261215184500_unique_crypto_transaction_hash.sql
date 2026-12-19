CREATE UNIQUE INDEX IF NOT EXISTS orders_unique_crypto_tx_hash
  ON public.orders (tx_hash)
  WHERE tx_hash IS NOT NULL AND tx_hash <> '';
