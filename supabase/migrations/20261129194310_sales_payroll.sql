alter table public.sales add column emp_id text references public.employees ("empId") on delete set null;

create table public.payroll_months (
  emp_id text not null references public.employees ("empId") on delete restrict,
  month date not null check (extract(day from month) = 1),
  status text not null check (status in ('Paid', 'Unpaid', 'Cash Advance')),
  primary key (emp_id, month)
);
create index payroll_months_month_idx on public.payroll_months (month);

create table public.payroll_advances (
  id uuid primary key,
  emp_id text not null references public.employees ("empId") on delete restrict,
  date date not null,
  amount numeric(12, 2) not null check (amount > 0 and amount <> 'NaN'::numeric)
);
create index payroll_advances_date_emp_id_idx on public.payroll_advances (date, emp_id);
alter table public.payroll_months enable row level security;
alter table public.payroll_advances enable row level security;
revoke all on public.payroll_months, public.payroll_advances from anon, authenticated;
