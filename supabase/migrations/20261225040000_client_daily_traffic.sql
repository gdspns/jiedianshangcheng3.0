CREATE TABLE IF NOT EXISTS public.client_traffic_snapshots (
  uuid text PRIMARY KEY,
  up_bytes bigint NOT NULL DEFAULT 0,
  down_bytes bigint NOT NULL DEFAULT 0,
  sampled_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.client_daily_traffic (
  uuid text NOT NULL,
  usage_date date NOT NULL,
  up_bytes bigint NOT NULL DEFAULT 0,
  down_bytes bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (uuid, usage_date)
);

CREATE INDEX IF NOT EXISTS idx_client_daily_traffic_uuid_date
  ON public.client_daily_traffic (uuid, usage_date DESC);

ALTER TABLE public.client_traffic_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_daily_traffic ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.client_traffic_snapshots FROM anon, authenticated;
REVOKE ALL ON public.client_daily_traffic FROM anon, authenticated;
GRANT ALL ON public.client_traffic_snapshots TO service_role;
GRANT ALL ON public.client_daily_traffic TO service_role;

-- Runs in one transaction so overlapping hourly jobs cannot double count.
CREATE OR REPLACE FUNCTION public.record_client_traffic_sample(
  p_uuid text, p_up_bytes bigint, p_down_bytes bigint, p_sampled_at timestamptz DEFAULT now()
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  previous public.client_traffic_snapshots%ROWTYPE;
  delta_up bigint;
  delta_down bigint;
BEGIN
  IF p_uuid IS NULL OR p_uuid = '' OR p_up_bytes < 0 OR p_down_bytes < 0 THEN
    RETURN;
  END IF;

  INSERT INTO public.client_traffic_snapshots (uuid, up_bytes, down_bytes, sampled_at)
  VALUES (p_uuid, p_up_bytes, p_down_bytes, p_sampled_at)
  ON CONFLICT (uuid) DO NOTHING;
  IF FOUND THEN
    RETURN; -- Initial sample is a baseline; old usage cannot be attributed to a day.
  END IF;

  SELECT * INTO previous FROM public.client_traffic_snapshots WHERE uuid = p_uuid FOR UPDATE;
  IF p_sampled_at <= previous.sampled_at THEN RETURN; END IF;
  delta_up := CASE WHEN p_up_bytes >= previous.up_bytes THEN p_up_bytes - previous.up_bytes ELSE p_up_bytes END;
  delta_down := CASE WHEN p_down_bytes >= previous.down_bytes THEN p_down_bytes - previous.down_bytes ELSE p_down_bytes END;

  UPDATE public.client_traffic_snapshots
  SET up_bytes = p_up_bytes, down_bytes = p_down_bytes, sampled_at = p_sampled_at
  WHERE uuid = p_uuid;

  IF delta_up > 0 OR delta_down > 0 THEN
    INSERT INTO public.client_daily_traffic (uuid, usage_date, up_bytes, down_bytes)
    VALUES (p_uuid, (p_sampled_at AT TIME ZONE 'Asia/Shanghai')::date, delta_up, delta_down)
    ON CONFLICT (uuid, usage_date) DO UPDATE
    SET up_bytes = client_daily_traffic.up_bytes + EXCLUDED.up_bytes,
        down_bytes = client_daily_traffic.down_bytes + EXCLUDED.down_bytes,
        updated_at = now();
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.record_client_traffic_sample(text, bigint, bigint, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_client_traffic_sample(text, bigint, bigint, timestamptz) TO service_role;
