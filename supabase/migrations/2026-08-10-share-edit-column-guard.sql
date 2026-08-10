-- share_role='edit' 토큰 보유자가 data 외의 열까지 UPDATE할 수 있던 구멍을 막는다.
-- 2026-05-29-share-edit-rls.sql의 정책은 share_token·share_role만 검사하므로,
-- 그 둘을 그대로 둔 채 owner_id·title을 함께 PATCH하면 USING·WITH CHECK가 모두 통과했다.
-- RLS는 행 단위 판정이라 열을 제한하지 못하고, Supabase 기본 GRANT가 anon에게 전 열 UPDATE를
-- 주기 때문에 정책만으로는 막을 수 없다. 소유자 여부를 보는 트리거로 강제한다.
-- 적용은 Supabase Studio SQL Editor에서 수동.

create or replace function public.canvases_guard_non_owner_update()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
if not coalesce (
  (select r.rolbypassrls from pg_catalog.pg_roles r where r.rolname = current_user),
  false
)
and auth.uid() is distinct from old.owner_id

  and (to_jsonb(new) - 'data' - 'updated_at')
    is distinct from (to_jsonb(old) - 'data' - 'updated_at') then
    raise exception 'share token으로는 data만 변경할 수 있습니다'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists canvases_guard_non_owner_update on public.canvases;
create trigger canvases_guard_non_owner_update
  before update on public.canvases
  for each row
  execute function public.canvases_guard_non_owner_update();