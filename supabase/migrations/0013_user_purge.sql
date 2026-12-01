-- Hinotike: リボーク連動の端末ミラー消去(0013)
--
-- 目的: ログイン権限を剥奪した(0012)利用者の**端末コピー**(IndexedDB のミラー。氏名・備考を含む)を
-- その端末が次回通信したときに自動的に捨てる。「データセット単位の消去」(0011)とは独立の
-- **利用者単位**の指示にする(他の利用者のミラーに波及しない)。
--
-- 形: users.purge_epoch の単調カウンタ。revoke_user が +1 する。
-- 端末は取り込み時のメタ(OfflineMeta.uid + userPurgeEpoch)と現在値を比較し、
-- **自分の uid のミラーだけ**を捨てる(単調増加なので replay 安全・idempotent)。
--
-- 読み取りの権限が 0011 と違う点が核心: リボークされたユーザは is_registered_user() が false なので
-- requireRegisteredUser・RLS を通れない。リボーク後に通信できるのは「消去指示を読み、ミラーを捨てる」
-- だけであって、それがないと端末に氏名が残る(リボーク = 権限剥奪なのにデータが残る)。
-- → purge_state() は security definer で `auth.role() = 'authenticated'` だけを見る(RLS を超えて読む)。
-- 返すのは公開カウンタ(sync_sources の id と purge_epoch、自分の uid と自分の purge_epoch)のみで、
-- 氏名・備考・シート内容・他人の epoch は一切載せない。発動の権限(0011 の can_purge)は変わらない。
--
-- restore(リボーク解除)は purge_epoch を**戻さない**: 単調増加を保つため。ミラーは既に捨てられており、
-- 再取り込み時に現在の epoch が写るので次からの比較は正しくなる(解除でデータは復活しない)。
--
-- 監査: purge_events に source_id = null / target_email = リボークされた email の行を残す
-- (0011 の dataset 指示行は target_email = null)。select/insert のみ = 証跡は不変の方針のまま。
--
-- 実行順: alter table(users / purge_events) → create or replace(revoke_user) → purge_state() → grant。

alter table public.users
  add column if not exists purge_epoch integer not null default 0;

alter table public.purge_events
  add column if not exists target_email text;

-- リボーク: can_purge の利用者のみ。自分の email は forbidden_self(0012 と同じ)。
-- revoked_at を立てると同時に purge_epoch を +1 し、端末ミラーの消去指示を出す(0013)。
create or replace function public.revoke_user(p_email text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  rid uuid;
  r_email text;
  my_email text;
begin
  if auth.role() <> 'authenticated' then
    return jsonb_build_object('status', 'forbidden');
  end if;
  if not exists (
    select 1 from public.users u
    where u.auth_user_id = auth.uid() and u.can_purge and u.revoked_at is null
  ) then
    return jsonb_build_object('status', 'forbidden');
  end if;

  select lower(email) into my_email from auth.users where id = auth.uid();
  if my_email is not null and my_email = lower(p_email) then
    return jsonb_build_object('status', 'forbidden_self', 'email', lower(p_email));
  end if;

  update public.users
     set revoked_at = now(),
         revoked_by = auth.uid(),
         purge_epoch = purge_epoch + 1
   where lower(email) = lower(p_email) and revoked_at is null
   returning id, lower(email) into rid, r_email;
  if rid is null then
    if exists (select 1 from public.users u where lower(u.email) = lower(p_email)) then
      return jsonb_build_object('status', 'already_revoked', 'email', lower(p_email));
    end if;
    return jsonb_build_object('status', 'not_found', 'email', lower(p_email));
  end if;

  -- 端末ミラーの消去指示の監査行(データセット指示は source_id に値が入る。利用者単位は null)。
  insert into public.purge_events (source_id, actor_email, issued_by, target_email)
    values (null, my_email, auth.uid(), r_email);

  return jsonb_build_object('status', 'ok', 'email', r_email);
end;
$$;

-- 消去指示の読み取り(データセット epoch + 自分の利用者 epoch)。
-- authenticated なら読める(= リボーク済み・未登録でも通る)。definer なので RLS を超えるが、
-- 載せる値はカウンタだけ(0011 の設計注記「読み取り自体は敏感な情報ではない」を利用者単位にも拡張)。
create function public.purge_state()
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  uid uuid;
  user_epoch integer;
  src jsonb;
begin
  if auth.role() <> 'authenticated' then
    return jsonb_build_object('status', 'forbidden');
  end if;

  uid := auth.uid();

  -- 自分の users 行の epoch(未紐付け・行なしは 0 = 指示なし)。revoked 行も読む(リボーク後の端末が読む指示)。
  select coalesce(purge_epoch, 0) into user_epoch
    from public.users
    where auth_user_id = uid;

  select jsonb_object_agg(s.id, s.purge_epoch) into src
    from public.sync_sources s;

  return jsonb_build_object(
    'status', 'ok',
    'uid', uid,
    'epochs', coalesce(src, '{}'::jsonb),
    'user_purge_epoch', coalesce(user_epoch, 0)
  );
end;
$$;

revoke execute on function public.purge_state() from anon, public;
grant execute on function public.purge_state() to authenticated;
