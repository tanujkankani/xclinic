-- X Clinic - Supabase PostgreSQL Schema
-- Run this entire script in the Supabase SQL Editor.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 1. Staff Profiles (linked to Supabase Auth users)
-- ---------------------------------------------------------------------------
create table if not exists public.staff_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  staff_id text unique not null,
  full_name text not null,
  role text not null check (role in ('receptionist', 'doctor')),
  department text check (department in ('Physician', 'Neurologist')),
  created_at timestamptz not null default now(),
  constraint doctor_requires_dept check (
    (role = 'doctor' and department is not null) or
    (role = 'receptionist' and department is null)
  )
);

-- Helper functions for RLS (SECURITY DEFINER avoids recursive RLS checks)
create or replace function public.current_staff_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select role from public.staff_profiles where id = auth.uid();
$$;

create or replace function public.current_staff_department()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select department from public.staff_profiles where id = auth.uid();
$$;

-- Helper: today's date in clinic timezone (Asia/Kolkata)
create or replace function public.clinic_today()
returns date
language sql
stable
as $$
  select (now() at time zone 'Asia/Kolkata')::date;
$$;

-- ---------------------------------------------------------------------------
-- 2. Patients (auto-generated XCP0001, XCP0002, ...)
-- ---------------------------------------------------------------------------
create sequence if not exists public.patient_code_seq start 1;

create table if not exists public.patients (
  id uuid primary key default gen_random_uuid(),
  patient_code text unique not null default (
    'XCP' || lpad(nextval('public.patient_code_seq')::text, 4, '0')
  ),
  full_name text not null,
  mobile text not null,
  age integer check (age is null or (age >= 0 and age <= 130)),
  dob date,
  gender text not null check (gender in ('Male', 'Female', 'Other')),
  address text,
  emergency_contact text,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now()
);

create index if not exists idx_patients_mobile on public.patients(mobile);
create index if not exists idx_patients_name on public.patients(lower(full_name));

-- ---------------------------------------------------------------------------
-- 3. Daily Token Counters (atomic per-department daily sequences)
-- ---------------------------------------------------------------------------
create table if not exists public.daily_token_counters (
  department text not null check (department in ('Physician', 'Neurologist')),
  token_date date not null,
  last_number integer not null default 0,
  is_closed boolean not null default false,
  primary key (department, token_date)
);

-- ---------------------------------------------------------------------------
-- 4. Appointments & Tokens
-- ---------------------------------------------------------------------------
create table if not exists public.appointments (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patients(id) on delete cascade,
  department text not null check (department in ('Physician', 'Neurologist')),
  appointment_date date not null default public.clinic_today(),
  is_walk_in boolean not null default true,
  status text not null default 'Booked' check (
    status in (
      'Booked',
      'Checked In',
      'Waiting',
      'In Consultation',
      'Completed',
      'Cancelled',
      'No Show'
    )
  ),
  token_number integer,
  tracking_token text unique,
  tracking_expires_at timestamptz,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (department, appointment_date, token_number)
);

create index if not exists idx_appointments_dept_date on public.appointments(department, appointment_date);
create index if not exists idx_appointments_tracking on public.appointments(tracking_token);

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_appointments_updated_at on public.appointments;
create trigger trg_appointments_updated_at
before update on public.appointments
for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- 5. Consultations (Doctors only)
-- ---------------------------------------------------------------------------
create table if not exists public.consultations (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid unique not null references public.appointments(id) on delete cascade,
  patient_id uuid not null references public.patients(id) on delete cascade,
  doctor_id uuid not null references auth.users(id),
  symptoms text,
  observations text,
  diagnosis text,
  notes text,
  follow_up_date date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists trg_consultations_updated_at on public.consultations;
create trigger trg_consultations_updated_at
before update on public.consultations
for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- 6. Atomic Token Assignment & Queue RPC Functions
-- ---------------------------------------------------------------------------
create or replace function public.assign_token(p_appointment_id uuid)
returns public.appointments
language plpgsql
security definer
set search_path = public
as $$
declare
  v_appt public.appointments;
  v_next_num integer;
  v_is_closed boolean;
  v_today date := public.clinic_today();
  v_expires timestamptz;
  v_tracking text;
begin
  if public.current_staff_role() <> 'receptionist' then
    raise exception 'Only receptionists can assign tokens.';
  end if;

  select * into v_appt
  from public.appointments
  where id = p_appointment_id
  for update;

  if not found then
    raise exception 'Appointment not found.';
  end if;

  if v_appt.token_number is not null then
    return v_appt;
  end if;

  if v_appt.appointment_date <> v_today then
    raise exception 'Tokens can only be issued for today''s appointments.';
  end if;

  -- Check if queue is closed
  select is_closed into v_is_closed
  from public.daily_token_counters
  where department = v_appt.department and token_date = v_today;

  if coalesce(v_is_closed, false) then
    raise exception 'The % queue is closed for today.', v_appt.department;
  end if;

  -- Atomic increment (row-level lock prevents duplicates under concurrency)
  insert into public.daily_token_counters (department, token_date, last_number, is_closed)
  values (v_appt.department, v_today, 1, false)
  on conflict (department, token_date)
  do update set last_number = public.daily_token_counters.last_number + 1
  where public.daily_token_counters.is_closed = false
  returning last_number into v_next_num;

  if v_next_num is null then
    raise exception 'The % queue is closed for today.', v_appt.department;
  end if;

  -- 48 hex characters (192 bits of entropy)
  v_tracking := encode(gen_random_bytes(24), 'hex');
  -- Expire at end of day (Asia/Kolkata)
  v_expires := ((v_today + interval '1 day')::timestamp at time zone 'Asia/Kolkata');

  update public.appointments
  set token_number = v_next_num,
      tracking_token = v_tracking,
      tracking_expires_at = v_expires,
      status = 'Waiting'
  where id = p_appointment_id
  returning * into v_appt;

  return v_appt;
end;
$$;

create or replace function public.call_next_token(p_department text)
returns public.appointments
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text := public.current_staff_role();
  v_dept text := public.current_staff_department();
  v_today date := public.clinic_today();
  v_next public.appointments;
begin
  if v_role = 'receptionist' then
    -- allowed for both departments
  elsif v_role = 'doctor' and v_dept = p_department then
    -- allowed for own department
  else
    raise exception 'Not authorised for this department queue.';
  end if;

  -- Complete any currently in-consultation token only? No: leave that explicit.
  select * into v_next
  from public.appointments
  where department = p_department
    and appointment_date = v_today
    and status = 'Waiting'
    and token_number is not null
  order by token_number asc
  limit 1
  for update skip locked;

  if not found then
    return null;
  end if;

  update public.appointments
  set status = 'In Consultation'
  where id = v_next.id
  returning * into v_next;

  return v_next;
end;
$$;

create or replace function public.set_queue_closed(p_department text, p_closed boolean)
returns public.daily_token_counters
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today date := public.clinic_today();
  v_row public.daily_token_counters;
begin
  if public.current_staff_role() <> 'receptionist' then
    raise exception 'Only receptionists can open or close queues.';
  end if;

  insert into public.daily_token_counters (department, token_date, last_number, is_closed)
  values (p_department, v_today, 0, p_closed)
  on conflict (department, token_date)
  do update set is_closed = p_closed
  returning * into v_row;

  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. Public Tracking RPC (returns ZERO personal or medical data)
-- ---------------------------------------------------------------------------
create or replace function public.get_public_tracking(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_appt public.appointments;
  v_now_serving integer;
  v_ahead integer := 0;
  v_position integer := 0;
  v_public_status text;
begin
  if p_token is null or length(p_token) < 32 then
    return jsonb_build_object('error', 'Invalid tracking link.');
  end if;

  select * into v_appt
  from public.appointments
  where tracking_token = p_token;

  if not found then
    return jsonb_build_object('error', 'Tracking link not found.');
  end if;

  if v_appt.tracking_expires_at is null or now() > v_appt.tracking_expires_at then
    return jsonb_build_object('error', 'This tracking link has expired.');
  end if;

  select max(token_number) into v_now_serving
  from public.appointments
  where department = v_appt.department
    and appointment_date = v_appt.appointment_date
    and status = 'In Consultation';

  if v_appt.status = 'In Consultation' then
    v_public_status := 'Now Serving';
    v_position := 0;
  elsif v_appt.status = 'Completed' then
    v_public_status := 'Completed';
    v_position := 0;
  elsif v_appt.status = 'Waiting' then
    select count(*) into v_ahead
    from public.appointments
    where department = v_appt.department
      and appointment_date = v_appt.appointment_date
      and status = 'Waiting'
      and token_number < v_appt.token_number;

    v_position := v_ahead + 1;
    if v_position <= 2 then
      v_public_status := 'Almost Your Turn';
    else
      v_public_status := 'Waiting';
    end if;
  else
    v_public_status := 'Waiting';
    v_position := 0;
  end if;

  return jsonb_build_object(
    'department', v_appt.department,
    'token_number', v_appt.token_number,
    'now_serving', v_now_serving,
    'position', v_position,
    'status', v_public_status,
    'token_date', v_appt.appointment_date
  );
end;
$$;

grant execute on function public.get_public_tracking(text) to anon, authenticated;
grant execute on function public.assign_token(uuid) to authenticated;
grant execute on function public.call_next_token(text) to authenticated;
grant execute on function public.set_queue_closed(text, boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- 8. Row Level Security (RLS)
-- ---------------------------------------------------------------------------
alter table public.staff_profiles enable row level security;
alter table public.patients enable row level security;
alter table public.daily_token_counters enable row level security;
alter table public.appointments enable row level security;
alter table public.consultations enable row level security;

-- staff_profiles
create policy "Staff can view own profile"
on public.staff_profiles for select
to authenticated
using (id = auth.uid() or public.current_staff_role() = 'receptionist');

-- patients
create policy "Receptionist full access to patients"
on public.patients for all
to authenticated
using (public.current_staff_role() = 'receptionist')
with check (public.current_staff_role() = 'receptionist');

create policy "Doctors view patients in their department"
on public.patients for select
to authenticated
using (
  public.current_staff_role() = 'doctor' and exists (
    select 1 from public.appointments a
    where a.patient_id = patients.id
      and a.department = public.current_staff_department()
  )
);

-- daily_token_counters
create policy "Staff view queue counters"
on public.daily_token_counters for select
to authenticated
using (public.current_staff_role() in ('receptionist', 'doctor'));

create policy "Receptionist manages queue counters"
on public.daily_token_counters for all
to authenticated
using (public.current_staff_role() = 'receptionist')
with check (public.current_staff_role() = 'receptionist');

-- appointments
create policy "Receptionist full access to appointments"
on public.appointments for all
to authenticated
using (public.current_staff_role() = 'receptionist')
with check (public.current_staff_role() = 'receptionist');

create policy "Doctors view own department appointments"
on public.appointments for select
to authenticated
using (
  public.current_staff_role() = 'doctor'
  and department = public.current_staff_department()
);

create policy "Doctors update own department appointments"
on public.appointments for update
to authenticated
using (
  public.current_staff_role() = 'doctor'
  and department = public.current_staff_department()
)
with check (
  public.current_staff_role() = 'doctor'
  and department = public.current_staff_department()
);

-- consultations (doctors only; receptionists cannot read medical notes)
create policy "Doctors manage consultations for own department"
on public.consultations for all
to authenticated
using (
  public.current_staff_role() = 'doctor' and exists (
    select 1 from public.appointments a
    where a.id = consultations.appointment_id
      and a.department = public.current_staff_department()
  )
)
with check (
  public.current_staff_role() = 'doctor'
  and doctor_id = auth.uid()
  and exists (
    select 1 from public.appointments a
    where a.id = consultations.appointment_id
      and a.department = public.current_staff_department()
  )
);

-- ---------------------------------------------------------------------------
-- 9. Realtime Publication
-- ---------------------------------------------------------------------------
alter publication supabase_realtime add table public.appointments;
alter publication supabase_realtime add table public.daily_token_counters;
