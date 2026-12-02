-- Hinotike: データセット管理権の列(0014)
--
-- 目的: `/sync` のファイルブラウザ(`GET /api/drive-files`)を**データセットを管理する利用者だけ**に開く。
-- 大多数のユーザは設定済みの状態で QR をスキャンするだけで、Drive のファイル一覧を読む必要が無い。
-- そこで通常ログインは Drive の scope を要求しない(`server/api/auth/login.get.ts` の既定 = provider 既定の
-- openid/email/profile)し、Drive の権限を全員に配らない。
--
-- 昇格: `/sync` の「Driveでファイルを探す(権限の昇格)」が `/api/auth/login?scope=drive.metadata.readonly`
-- で承認ラウンドに入る(Google は incremental authorization で、承認済み scope を再同意せず足りない分だけ同意する)。
-- 要求する scope は**メタデータのみ**(`drive.metadata.readonly`) = 名前・場所・更新日時・リンクだけ読み、
-- シートの中身は読まない(実測: `files.list` がこれらのフィールドを返す。`drives.list` は 403 で読めない)。
--
-- 形: users.can_manage_dataset boolean not null default false。
-- 初期値: すでに管理権(can_purge = 0011/0012 の運用権)を持つ利用者はデータセットの設定も担うので true を写す。
-- リボークされた利用者(revoked_at が有る)は /api/me で false に落とす(server 側で判定)。
--
-- RLS: users は自分の行だけを select できる(users_self_select。0010)ので、この列は「自分の管理権」の
-- 読み取りに使う。他人の管理権は読めない。サーバ側の判定は server/utils/googleUser.ts の
-- sessionCanManageDataset()(RLS と同じ根。列が無い環境は false にフォールバック)。
--
-- 実行順: alter table(users) → update(既存の can_purge 利用者)。

alter table public.users
  add column if not exists can_manage_dataset boolean not null default false;

update public.users
  set can_manage_dataset = true
  where can_purge and revoked_at is null;
