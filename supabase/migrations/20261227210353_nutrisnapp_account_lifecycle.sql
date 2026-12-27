set local lock_timeout='4s';
alter table public.profiles add column if not exists promo_until timestamptz;
-- Existing unmatched historical rows are retained. Apply the constraint to new usage.
alter table public.gemini_usage add constraint nutri_usage_owner_fkey
  foreign key(user_id) references auth.users(id) on delete cascade not valid;
create or replace function public.nutri_redeem(p_user uuid,p_code text)
returns timestamptz language plpgsql security invoker set search_path='' as $redeem$
declare
  voucher public.promo_codes%rowtype;
  until_date timestamptz;
begin
  if p_user is null or p_code is null or length(btrim(p_code)) not between 1 and 96 then return null; end if;
  select * into voucher from public.promo_codes
    where upper(btrim(code))=upper(btrim(p_code))
    and is_used is not true and duration_days>0
    and (expires_at is null or expires_at>now())
    order by id limit 1 for update;
  if not found then return null; end if;
  insert into public.profiles as pr(id,promo_until) values(p_user,now()+make_interval(days=>voucher.duration_days))
  on conflict(id) do update set promo_until=greatest(pr.promo_until,now())+make_interval(days=>voucher.duration_days)
  returning promo_until into until_date;
  update public.promo_codes set is_used=true where id=voucher.id;
  return until_date;
end;
$redeem$;
revoke all on function public.nutri_redeem(uuid,text) from public,anon,authenticated;
grant execute on function public.nutri_redeem(uuid,text) to service_role;
