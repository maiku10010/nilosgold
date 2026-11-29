alter table public.payroll_months
  add column daily_rate numeric(12,2),
  add column days_worked numeric(4,2),
  add constraint payroll_months_daily_pay_check check (
    (daily_rate is null and days_worked is null)
    or (
      daily_rate is not null and daily_rate > 0 and daily_rate <> 'NaN'::numeric
      and days_worked is not null and days_worked >= 0
      and days_worked <= extract(day from (month + interval '1 month - 1 day'))
    )
  );
