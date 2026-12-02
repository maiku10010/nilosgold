ALTER TABLE public.job_costs
  ADD COLUMN IF NOT EXISTS commission_gold_rate numeric(12,2)
  CHECK (commission_gold_rate > 0);
