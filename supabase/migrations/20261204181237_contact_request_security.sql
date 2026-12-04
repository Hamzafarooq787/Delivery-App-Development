-- Contact enquiries contain personal details. Only guarded server code may access them.
alter table public.contact_requests enable row level security;
revoke all on public.contact_requests from public, anon, authenticated;
grant select, insert, update, delete on public.contact_requests to service_role;
drop policy if exists service_role_all on public.contact_requests;
create policy service_role_all on public.contact_requests for all to service_role using (true) with check (true);
-- NOT VALID preserves any legacy enquiries while enforcing bounds for every new write.
alter table public.contact_requests add constraint contact_request_input_bounds check (
  char_length(btrim(first_name)) between 1 and 80 and
  char_length(btrim(last_name)) between 1 and 80 and
  char_length(btrim(email)) between 3 and 254 and
  char_length(btrim(subject)) between 1 and 160 and
  char_length(btrim(message)) between 1 and 5000
) not valid;
