set local lock_timeout = '4s';

alter table public.food_entries add column if not exists client_request_id uuid;
create unique index if not exists food_entries_request_idx on public.food_entries(user_id,client_request_id);
create index if not exists food_entries_day_idx on public.food_entries(user_id,log_date,created_at);
alter table public.profiles alter column height_cm type numeric using height_cm::numeric;

-- Existing clients can upsert personal settings. Billing information is server-managed.
alter table public.promo_codes enable row level security;
revoke all on table public.promo_codes, public.gemini_usage from public, anon, authenticated;
grant select,insert,update on public.promo_codes,public.gemini_usage to service_role;
revoke insert,update on public.profiles from public, anon, authenticated;
grant insert (id,username,age,height_cm,weight_kg,gender,activity_level,goal_type,calorie_goal,streak,apple_stage,onboarding_completed),
      update (id,username,age,height_cm,weight_kg,gender,activity_level,goal_type,calorie_goal,streak,apple_stage,onboarding_completed)
on public.profiles to authenticated;

-- One call, one transaction. Take the day's lock before summing the user's log.
create or replace function public.nutri_log_meal(p_request uuid,p_day date,p_meal jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $meal$
declare
  u uuid := auth.uid();
  item public.food_entries%rowtype;
  existing public.food_entries%rowtype;
  summary public.daily_nutrition%rowtype;
  current_goal integer;
begin
  if u is null or p_request is null or p_day is null or jsonb_typeof(p_meal) is distinct from 'object' then
    raise exception 'Missing meal details' using errcode='22023';
  end if;
  select * into item from jsonb_populate_record(null::public.food_entries,p_meal);
  if nullif(btrim(item.food_name),'') is null or length(item.food_name)>80
     or item.meal_type is null or item.source is null or length(item.review)>220
     or item.nutri_score not between 1 and 10
     or exists (select 1 from unnest(array[item.calories,item.carbs,item.protein,item.fats]) v
                where v is null or not (v between 0 and 100000))
     or (item.source='photo' and item.calories+item.carbs+item.protein+item.fats=0) then
    raise exception 'Invalid meal details' using errcode='22023';
  end if;
  -- The profile lock also orders concurrent changes to the current goal.
  select calorie_goal into current_goal from public.profiles where id=u for share;
  current_goal := coalesce(nullif(current_goal,0),2000);
  insert into public.daily_nutrition(user_id,log_date,calorie_goal)
  values(u,p_day,current_goal) on conflict(user_id,log_date) do nothing;
  select * into strict summary from public.daily_nutrition where user_id=u and log_date=p_day for update;
  insert into public.food_entries(user_id,client_request_id,log_date,food_name,calories,carbs,protein,fats,
                                  nutri_score,review,meal_type,source,serving_size,barcode)
  values(u,p_request,p_day,item.food_name,item.calories,item.carbs,item.protein,item.fats,
         item.nutri_score,item.review,item.meal_type,item.source,left(item.serving_size,64),left(item.barcode,20))
  on conflict(user_id,client_request_id) do nothing;
  if not found then
    select * into strict existing from public.food_entries where user_id=u and client_request_id=p_request;
    if (existing.log_date,existing.food_name,existing.calories,existing.carbs,existing.protein,existing.fats,
        existing.meal_type,existing.source,existing.review,existing.nutri_score,existing.serving_size,existing.barcode)
      is distinct from (p_day,item.food_name,item.calories,item.carbs,item.protein,item.fats,
        item.meal_type,item.source,item.review,item.nutri_score,left(item.serving_size,64),left(item.barcode,20)) then
      raise exception 'Meal request already used' using errcode='22023';
    end if;
    return to_jsonb(summary);
  end if;
  update public.daily_nutrition d set
    meal_count=s.n, total_calories=s.kcal,total_carbs=s.c,total_protein=s.p,total_fats=s.f,
    calorie_goal=current_goal,goal_met=s.kcal>=current_goal
  from (select count(*) n,sum(calories) kcal,coalesce(sum(carbs),0) c,
               coalesce(sum(protein),0) p,coalesce(sum(fats),0) f
        from public.food_entries where user_id=u and log_date=p_day) s
  where d.user_id=u and d.log_date=p_day and s.n>=coalesce(d.meal_count,0)
  returning d.* into strict summary;
  return to_jsonb(summary);
end;
$meal$;
revoke all on function public.nutri_log_meal(uuid,date,jsonb) from public,anon;
grant execute on function public.nutri_log_meal(uuid,date,jsonb) to authenticated;

create or replace function public.nutri_set_goal(p_goal integer,p_day date)
returns integer language plpgsql security invoker set search_path = '' as $goal$
declare u uuid := auth.uid();
begin
  if u is null or p_day is null or p_goal is null or p_goal not between 500 and 9999 then
    raise exception 'Invalid goal' using errcode='22023';
  end if;
  insert into public.profiles(id,calorie_goal) values(u,p_goal)
    on conflict(id) do update set calorie_goal=excluded.calorie_goal;
  update public.daily_nutrition set calorie_goal=p_goal, goal_met=total_calories>=p_goal
    where user_id=u and log_date=p_day;
  return p_goal;
end;
$goal$;
revoke all on function public.nutri_set_goal(integer,date) from public,anon;
grant execute on function public.nutri_set_goal(integer,date) to authenticated;

-- Charge a logical operation just once, independently for each feature.
create or replace function public.nutri_take_usage(p_user uuid,p_kind text,p_limit integer)
returns boolean language plpgsql security invoker set search_path = '' as $usage$
declare n integer;
begin
  if p_user is null or p_kind is null or p_kind not in ('foodvision','gemini','redeem')
     or p_limit is null or p_limit not between 1 and 1000 then
    raise exception 'Invalid usage request' using errcode='22023';
  end if;
  insert into public.gemini_usage as g (user_id,usage_date,kind,request_count)
  values (p_user,(now() at time zone 'UTC')::date,p_kind,1)
  on conflict(user_id,usage_date,kind) do update set request_count=coalesce(g.request_count,0)+1
    where coalesce(g.request_count,0)<p_limit returning request_count into n;
  return n is not null;
end;
$usage$;
revoke all on function public.nutri_take_usage(uuid,text,integer) from public,anon,authenticated;
grant execute on function public.nutri_take_usage(uuid,text,integer) to service_role;
