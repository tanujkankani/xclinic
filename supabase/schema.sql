-- X Clinic — Complete Schema (Safe to re-run)
-- Includes pgcrypto wrapper, atomic daily tokens, RLS, audit log, settings & fast RPCs.

create extension if not exists pgcrypto with schema extensions;

create or replace function public.gen_random_bytes(integer)
returns bytea
language sql
as $$
  select extensions.gen_random_bytes($1);
$$;

grant execute on function public.gen_random_bytes(integer) to anon, authenticated;

-- 1. Sequence for patient codes (XCP0001, XCP0002, ...)
create sequence if not exists public.patient_code_seq start 1;

-- 2. Tables
create table if not exists public.staff_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  staff_id text unique not null,
  full_name text not null,
  role text not null check (role in ('receptionist', 'doctor')),
  department text check (department in ('Physician', 'Neurologist') or department is null),
  created_at timestamptz not null default now()
);

create table if not exists public.patients (
  id uuid primary key default gen_random_uuid(),
  patient_code text unique not null default ('XCP' || lpad(nextval('public.patient_code_seq')::text, 4, '0')),
  full_name text not null,
  mobile text not null,
  age integer check (age >= 0 and age <= 130),
  dob date,
  gender text not null check (gender in ('Male', 'Female', 'Other')),
  emergency_contact text,
  address text,
  created_by uuid references public.staff_profiles(id),
  created_at timestamptz not null default now()
);

create table if not exists public.appointments (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references public.patients(id) on delete cascade,
  department text not null check (department in ('Physician', 'Neurologist')),
  appointment_date date not null default ((now() at time zone 'Asia/Kolkata')::date),
  is_walk_in boolean not null default false,
  token_number integer,
  status text not null default 'Booked' check (
    status in ('Booked', 'Checked In', 'Waiting', 'In Consultation', 'No Show', 'Completed', 'Cancelled')
  ),
  tracking_token text unique,
  called_at timestamptz,
  completed_at timestamptz,
  created_by uuid references public.staff_profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (department, appointment_date, token_number)
);

create table if not exists public.daily_token_counters (
  token_date date not null,
  department text not null check (department in ('Physician', 'Neurologist')),
  last_token integer not null default 0,
  is_closed boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (token_date, department)
);

create table if not exists public.consultations (
  id uuid primary key default gen_random_uuid(),
  appointment_id uuid unique not null references public.appointments(id) on delete cascade,
  patient_id uuid not null references public.patients(id) on delete cascade,
  doctor_id uuid references public.staff_profiles(id),
  department text not null check (department in ('Physician', 'Neurologist')),
  symptoms text,
  observations text,
  diagnosis text,
  notes text,
  follow_up_date date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.audit_log (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid references public.staff_profiles(id),
  actor_staff_id text,
  action text not null,
  department text,
  appointment_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.clinic_settings (
  id integer primary key default 1 check (id = 1),
  clinic_name text not null default 'X Clinic',
  physician_avg_minutes integer not null default 10 check (physician_avg_minutes between 1 and 120),
  neurologist_avg_minutes integer not null default 15 check (neurologist_avg_minutes between 1 and 120),
  physician_wa_template text not null default '*X Clinic — Physician*\nPatient ID: {patient_code}\nDepartment: {department}\nToken Number: #{token}\nTrack live status: {track_link}',
  neurologist_wa_template text not null default '*X Clinic — Neurologist*\nPatient ID: {patient_code}\nDepartment: {department}\nToken Number: #{token}\nTrack live status: {track_link}',
  updated_at timestamptz not null default now()
);

insert into public.clinic_settings (id) values (1) on conflict (id) do nothing;

-- 3. Indexes for speed
create index if not exists idx_appointments_date_dept_status
  on public.appointments (appointment_date, department, status);
create index if not exists idx_appointments_patient_id
  on public.appointments (patient_id);
create index if not exists idx_appointments_tracking_token
  on public.appointments (tracking_token) where tracking_token is not null;
create index if not exists idx_patients_search
  on public.patients (patient_code, mobile);
create index if not exists idx_audit_log_created_at
  on public.audit_log (created_at desc);

-- 4. Helpers
create or replace function public.today_ist()
returns date
language sql
stable
as $$
  select (now() at time zone 'Asia/Kolkata')::date;
$$;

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

create or replace function public.log_audit(
  p_action text,
  p_department text default null,
  p_appointment_id uuid default null,
  p_details jsonb default '{}'::jsonb
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_staff_id text;
begin
  select staff_id into v_staff_id from public.staff_profiles where id = auth.uid();
  insert into public.audit_log (actor_id, actor_staff_id, action, department, appointment_id, details)
  values (auth.uid(), v_staff_id, p_action, p_department, p_appointment_id, coalesce(p_details, '{}'::jsonb));
end;
$$;

-- 5. Core Transactional RPCs
create or replace function public.assign_token(p_appointment_id uuid)
returns public.appointments
language plpgsql
security definer
set search_path = public
as $$
declare
  v_appt public.appointments;
  v_counter public.daily_token_counters;
  v_next integer;
  v_track text;
begin
  if public.current_staff_role() is distinct from 'receptionist' then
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

  if v_appt.status = 'Cancelled' then
    raise exception 'Cannot assign a token to a cancelled appointment.';
  end if;

  insert into public.daily_token_counters (token_date, department, last_token, is_closed)
  values (v_appt.appointment_date, v_appt.department, 0, false)
  on conflict (token_date, department) do nothing;

  select * into v_counter
  from public.daily_token_counters
  where token_date = v_appt.appointment_date
    and department = v_appt.department
  for update;

  if v_counter.is_closed then
    raise exception '% queue is closed for %.', v_appt.department, v_appt.appointment_date;
  end if;

  v_next := v_counter.last_token + 1;
  v_track := encode(extensions.gen_random_bytes(16), 'hex');

  update public.daily_token_counters
  set last_token = v_next, updated_at = now()
  where token_date = v_appt.appointment_date
    and department = v_appt.department;

  update public.appointments
  set token_number = v_next,
      status = 'Waiting',
      tracking_token = v_track,
      updated_at = now()
  where id = p_appointment_id
  returning * into v_appt;

  perform public.log_audit(
    'token_assigned',
    v_appt.department,
    v_appt.id,
    jsonb_build_object('token_number', v_next, 'appointment_date', v_appt.appointment_date)
  );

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
  v_today date := public.today_ist();
  v_next public.appointments;
begin
  if v_role is null then
    raise exception 'Unauthorized.';
  end if;
  if v_role = 'doctor' and v_dept is distinct from p_department then
    raise exception 'You can only call tokens for your own department.';
  end if;

  -- Complete any currently in-consultation token for this department today
  update public.appointments
  set status = 'Completed', completed_at = now(), updated_at = now()
  where appointment_date = v_today
    and department = p_department
    and status = 'In Consultation';

  -- Pick lowest waiting token
  select * into v_next
  from public.appointments
  where appointment_date = v_today
    and department = p_department
    and status = 'Waiting'
    and token_number is not null
  order by token_number asc
  limit 1
  for update skip locked;

  if not found then
    return null;
  end if;

  update public.appointments
  set status = 'In Consultation', called_at = now(), updated_at = now()
  where id = v_next.id
  returning * into v_next;

  perform public.log_audit(
    'token_called',
    p_department,
    v_next.id,
    jsonb_build_object('token_number', v_next.token_number)
  );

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
  v_role text := public.current_staff_role();
  v_dept text := public.current_staff_department();
  v_today date := public.today_ist();
  v_counter public.daily_token_counters;
begin
  if v_role is null then
    raise exception 'Unauthorized.';
  end if;
  if v_role = 'doctor' and v_dept is distinct from p_department then
    raise exception 'You can only manage your own department queue.';
  end if;

  insert into public.daily_token_counters (token_date, department, last_token, is_closed)
  values (v_today, p_department, 0, p_closed)
  on conflict (token_date, department)
  do update set is_closed = excluded.is_closed, updated_at = now()
  returning * into v_counter;

  perform public.log_audit(
    case when p_closed then 'queue_closed' else 'queue_reopened' end,
    p_department,
    null,
    jsonb_build_object('token_date', v_today)
  );

  return v_counter;
end;
$$;

-- Single-call dashboard summary for reception
create or replace function public.get_dashboard_summary()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_today date := public.today_ist();
  v_phy jsonb;
  v_neuro jsonb;
  v_settings jsonb;
begin
  if public.current_staff_role() is distinct from 'receptionist' then
    raise exception 'Unauthorized.';
  end if;

  select to_jsonb(s) into v_settings from public.clinic_settings s where id = 1;

  select jsonb_build_object(
    'is_closed', coalesce((select is_closed from public.daily_token_counters where token_date = v_today and department = 'Physician'), false),
    'total_tokens', coalesce((select last_token from public.daily_token_counters where token_date = v_today and department = 'Physician'), 0),
    'current_token', (select token_number from public.appointments where appointment_date = v_today and department = 'Physician' and status = 'In Consultation' order by token_number limit 1),
    'waiting_count', (select count(*) from public.appointments where appointment_date = v_today and department = 'Physician' and status = 'Waiting'),
    'completed_count', (select count(*) from public.appointments where appointment_date = v_today and department = 'Physician' and status = 'Completed')
  ) into v_phy;

  select jsonb_build_object(
    'is_closed', coalesce((select is_closed from public.daily_token_counters where token_date = v_today and department = 'Neurologist'), false),
    'total_tokens', coalesce((select last_token from public.daily_token_counters where token_date = v_today and department = 'Neurologist'), 0),
    'current_token', (select token_number from public.appointments where appointment_date = v_today and department = 'Neurologist' and status = 'In Consultation' order by token_number limit 1),
    'waiting_count', (select count(*) from public.appointments where appointment_date = v_today and department = 'Neurologist' and status = 'Waiting'),
    'completed_count', (select count(*) from public.appointments where appointment_date = v_today and department = 'Neurologist' and status = 'Completed')
  ) into v_neuro;

  return jsonb_build_object(
    'today', v_today,
    'settings', v_settings,
    'Physician', v_phy,
    'Neurologist', v_neuro
  );
end;
$$;

-- Single-call queue data for ONE department
create or replace function public.get_department_queue(p_department text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text := public.current_staff_role();
  v_dept text := public.current_staff_department();
  v_today date := public.today_ist();
  v_is_closed boolean;
  v_avg_mins integer;
  v_current integer;
  v_waiting_count integer;
  v_items jsonb;
begin
  if v_role is null then
    raise exception 'Unauthorized.';
  end if;
  if v_role = 'doctor' and v_dept is distinct from p_department then
    raise exception 'Access denied to other department queue.';
  end if;

  select coalesce(is_closed, false) into v_is_closed
  from public.daily_token_counters
  where token_date = v_today and department = p_department;
  v_is_closed := coalesce(v_is_closed, false);

  select case when p_department = 'Physician' then physician_avg_minutes else neurologist_avg_minutes end
  into v_avg_mins
  from public.clinic_settings where id = 1;
  v_avg_mins := coalesce(v_avg_mins, 10);

  select token_number into v_current
  from public.appointments
  where appointment_date = v_today and department = p_department and status = 'In Consultation'
  order by token_number asc limit 1;

  select count(*) into v_waiting_count
  from public.appointments
  where appointment_date = v_today and department = p_department and status = 'Waiting';

  select coalesce(jsonb_agg(row_obj order by token_number asc), '[]'::jsonb)
  into v_items
  from (
    select jsonb_build_object(
      'id', a.id,
      'patient_id', a.patient_id,
      'patient_code', p.patient_code,
      'full_name', p.full_name,
      'mobile', p.mobile,
      'age', p.age,
      'gender', p.gender,
      'department', a.department,
      'appointment_date', a.appointment_date,
      'is_walk_in', a.is_walk_in,
      'token_number', a.token_number,
      'status', a.status,
      'tracking_token', a.tracking_token
    ) as row_obj,
    a.token_number
    from public.appointments a
    join public.patients p on p.id = a.patient_id
    where a.appointment_date = v_today
      and a.department = p_department
      and a.token_number is not null
      and a.status in ('Waiting', 'In Consultation', 'No Show', 'Completed')
  ) q;

  return jsonb_build_object(
    'department', p_department,
    'today', v_today,
    'is_closed', v_is_closed,
    'avg_minutes', v_avg_mins,
    'current_token', v_current,
    'waiting_count', v_waiting_count,
    'items', v_items
  );
end;
$$;

-- Public tracking RPC (NO PII: no names, phones, or medical data)
create or replace function public.get_public_tracking(p_tracking_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_appt public.appointments;
  v_today date := public.today_ist();
  v_now_serving integer;
  v_ahead integer := 0;
  v_avg_mins integer := 10;
  v_clinic_name text := 'X Clinic';
begin
  select * into v_appt
  from public.appointments
  where tracking_token = p_tracking_token
  limit 1;

  if not found then
    return jsonb_build_object('found', false);
  end if;

  select clinic_name,
         case when v_appt.department = 'Physician' then physician_avg_minutes else neurologist_avg_minutes end
  into v_clinic_name, v_avg_mins
  from public.clinic_settings where id = 1;

  select token_number into v_now_serving
  from public.appointments
  where appointment_date = v_appt.appointment_date
    and department = v_appt.department
    and status = 'In Consultation'
  order by token_number asc limit 1;

  if v_appt.status = 'Waiting' then
    select count(*) into v_ahead
    from public.appointments
    where appointment_date = v_appt.appointment_date
      and department = v_appt.department
      and status = 'Waiting'
      and token_number < v_appt.token_number;
  end if;

  return jsonb_build_object(
    'found', true,
    'is_today', (v_appt.appointment_date = v_today),
    'clinic_name', v_clinic_name,
    'department', v_appt.department,
    'token_number', v_appt.token_number,
    'status', v_appt.status,
    'now_serving', v_now_serving,
    'patients_ahead', v_ahead,
    'estimated_wait_minutes', (v_ahead * v_avg_mins),
    'appointment_date', v_appt.appointment_date
  );
end;
$$;

-- 6. Row Level Security (RLS)
alter table public.staff_profiles enable row level security;
alter table public.patients enable row level security;
alter table public.appointments enable row level security;
alter table public.daily_token_counters enable row level security;
alter table public.consultations enable row level security;
alter table public.audit_log enable row level security;
alter table public.clinic_settings enable row level security;

-- Drop old policies safely before recreating
do $$
declare r record;
begin
  for r in (
    select schemaname, tablename, policyname
    from pg_policies
    where schemaname = 'public'
      and tablename in ('staff_profiles','patients','appointments','daily_token_counters','consultations','audit_log','clinic_settings')
  ) loop
    execute format('drop policy if exists %I on %I.%I', r.policyname, r.schemaname, r.tablename);
  end loop;
end $$;

-- staff_profiles
create policy "staff_read_own_or_reception" on public.staff_profiles
  for select using (id = auth.uid() or public.current_staff_role() = 'receptionist');

-- patients
create policy "reception_all_patients" on public.patients
  for all using (public.current_staff_role() = 'receptionist')
  with check (public.current_staff_role() = 'receptionist');
create policy "doctor_read_dept_patients" on public.patients
  for select using (
    public.current_staff_role() = 'doctor' and exists (
      select 1 from public.appointments a
      where a.patient_id = patients.id and a.department = public.current_staff_department()
    )
  );

-- appointments
create policy "reception_all_appointments" on public.appointments
  for all using (public.current_staff_role() = 'receptionist')
  with check (public.current_staff_role() = 'receptionist');
create policy "doctor_select_dept_appointments" on public.appointments
  for select using (public.current_staff_role() = 'doctor' and department = public.current_staff_department());
create policy "doctor_update_dept_appointments" on public.appointments
  for update using (public.current_staff_role() = 'doctor' and department = public.current_staff_department())
  with check (public.current_staff_role() = 'doctor' and department = public.current_staff_department());

-- daily_token_counters
create policy "reception_all_counters" on public.daily_token_counters
  for all using (public.current_staff_role() = 'receptionist')
  with check (public.current_staff_role() = 'receptionist');
create policy "doctor_read_dept_counters" on public.daily_token_counters
  for select using (public.current_staff_role() = 'doctor' and department = public.current_staff_department());

-- consultations
create policy "reception_all_consultations" on public.consultations
  for all using (public.current_staff_role() = 'receptionist')
  with check (public.current_staff_role() = 'receptionist');
create policy "doctor_all_dept_consultations" on public.consultations
  for all using (public.current_staff_role() = 'doctor' and department = public.current_staff_department())
  with check (public.current_staff_role() = 'doctor' and department = public.current_staff_department());

-- audit_log
create policy "reception_all_audit" on public.audit_log
  for all using (public.current_staff_role() = 'receptionist')
  with check (public.current_staff_role() = 'receptionist');
create policy "doctor_insert_audit" on public.audit_log
  for insert with check (public.current_staff_role() = 'doctor');

-- clinic_settings
create policy "staff_read_settings" on public.clinic_settings
  for select using (public.current_staff_role() in ('receptionist', 'doctor'));
create policy "reception_update_settings" on public.clinic_settings
  for update using (public.current_staff_role() = 'receptionist')
  with check (public.current_staff_role() = 'receptionist');

-- 7. Grants
grant usage on schema public to anon, authenticated;
grant all on all tables in schema public to authenticated;
grant all on all sequences in schema public to authenticated;
grant execute on function public.today_ist() to anon, authenticated;
grant execute on function public.get_public_tracking(text) to anon, authenticated;
grant execute on function public.assign_token(uuid) to authenticated;
grant execute on function public.call_next_token(text) to authenticated;
grant execute on function public.set_queue_closed(text, boolean) to authenticated;
grant execute on function public.get_dashboard_summary() to authenticated;
grant execute on function public.get_department_queue(text) to authenticated;
grant execute on function public.log_audit(text, text, uuid, jsonb) to authenticated;

-- 8. Realtime
alter publication supabase_realtime add table public.appointments;
alter publication supabase_realtime add table public.daily_token_counters;