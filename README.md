# Hinotike

Nuxt 4 + Supabase + Google 認証の QR 照会 Web アプリの雛形。
認証は slack2mail の設計(simply: モジュール委譲・グローバルミドルウェア・email 事前登録+自動紐付け・SQL関数集約)を単一テナント版として取り入れています。テナント対応はありません。

ディレクトリ構成は Nuxt 4 の srcDir に従う: エントリ・ページ・components・composables・middleware・types は `app/` 配下(`app/app.vue`, `app/pages`, `app/components`, `app/composables`, `app/middleware`, `app/types`)。ルート直下の `components/` や `app.vue` は srcDir 外なので読み込まれない。サーバーコードは `server/`、共有ユーティリティは `shared/`(ルート直下、`#shared` で参照)。

## 構成

| 画面 | 認証 | 用途 |
|---|---|---|
| `/` | 不要 | トップページ。状態に応じてログイン/QRリンク |
| `/login` | 不要 | ログインページ(未認証時はグローバルミドルウェアがここへリダイレクト) |
| `/scan` | 必要 | QRコードをカメラで連続スキャン(`qr-scanner`)。**データセット選択**で「どの Spreadsheet のデータに対して作業するか」を決める(設計: `docs/datasets.md`)。**モード選択**で「照会」(従来: 1読み取りごとに `/result` へ遷移)と「記録」(連続で次々と読み、そのシートへ書く)を選べる。詳細は下の「スキャンの記録」。**データの取り込み**(端末に IndexedDB で保存して通信なしでスキャン・照会・チェックインを続ける)あり。詳細は下の「データセットと端末内の作業」。**画面の縦順はスキャン運用の頻度で決めている**(カメラが最上部 → その直下にデータセット選択とモード選択 → 末尾に「管理」欄として取り込みと記録モードの管理。カメラ枠の内側右上にスキャン範囲とライトのトグル。理由は下の「スキャンの記録」に書く) |
| `/records` | 必要(登録済み) | スキャンの記録履歴(`scan_events`)の閲覧。モード・状態・code・期間で絞り込み + seq 降順のカーソル分页。監査用(証跡は update/delete 不可) |
| `/scan-settings` | 必要(登録済み) | 記録モードの設定画面: 追加・変更(名前・書く列の組・フラグに書く値・payload キー・確認/連続・重複・見つからない code・有効無効)・削除・シートの列追加。既定の2モードも DB のシード行なので同じように編集・削除できる |
| `/result` | 必要 | QRの値(または一覧の行)を**端末内のミラー**(そのデータセットの取り込みデータ)で照会し、カード形式で結果表示(**通信の照会 API は無い**)。未取り込み・別利用者の取り込み・uid 未解決の端末は照会せず取り込みを案内する。このコードのスキャン記録履歴(日時付き・新しい順)は `GET /api/scan-history` を読んで同じカードに出す |
| `/items` | 必要 | データセットのレコード一覧(スクロールで追記 + code/氏名/備考のインクリメンタル検索 + 折りたたみできる年・組の絞り込み[単独 chip / 年×組マトリクス] + 折りたたみできる備考の絞り込み[有無の3ボタン + 部分一致] + 折りたたみできる任意 payload キーの絞り込み[キーの有無 + 値選択 + 部分一致] + 表示のみのキー選択 + 条件リセット + 行を開いても絞り込み状態を保持)。**一覧・年組の選択肢・項目(payload キー)の選択肢と件数はすべて端末内のミラー(IndexedDB の取り込みデータ)から出す**(下の「レコード一覧(`/items`)」節)。未取り込みの端末は「この端末に取り込み済みのデータがありません」の案内カードを出す(照会・スキャンと同じく取り込みが前提)
| `/unauthorized` | 不要(案内用) | Google認証済みだが users に紐付けがない場合の案内 + 許可依頼QR |
| `/register` | 必要(登録済み) | 利用者登録画面: 許可依頼QRを読んで依頼者のemail確認 → 許可 |
| `/share` | 必要(登録済み) | アプリ共有: アプリのトップURLのQRを表示。別のスマホのカメラ/QRリーダーで読むとトップが開き、未登録なら許可依頼フロー(/unauthorized)へ自動接続される。QRはドットスタイル描画(`app/components/QrDots.vue`、qrcode-vue3 の dot style 参考。既存の qrcode ライブラリの BitMatrix を SVG に描き直すだけ。finder は走査線比率 1:1:3:1:1 を保つ rounded 形なので jsQR/zxing/native リーダーで読める) |
| `/sync` | 必要(登録済み) | **データセット(取り込み定義)の管理画面**: 複数のスプレッドシートを定義として保存(追加・編集・削除)→ 1つのシートをプレビュー → 選んだデータを**この端末に取り込み**。取り込み済みデータセットは**ローカルコピーとして複数同時に保持**でき、「切り替えて作業」で作業中のデータセットを変えてもシートは読み直さない(コピーの削除もこの画面から)。データ本体は Supabase に置かない(シートが唯一の正。設計: `docs/datasets.md`) |
| `/purge` | 必要(登録済み + `can_purge`) | **端末データの消去指示**: スキャンのイベント終了をデータセットごとに中央(DB)へ宣言する。`sync_sources.purge_epoch` を +1 し監査行(`purge_events`)を残す。各端末は次回通信でそのデータセットの端末コピー(氏名・備考)を捨てる(設計: `docs/purge-design.md`)。表示と発動は `users.can_purge` の利用者だけ |
| `/revoke` | 必要(登録済み + `can_purge`) | **ログイン権限のリボーク**: 利用者一覧(スナップショット付き)から他の利用者のログイン権を無効化/解除する。`users.revoked_at` の soft revoke で `is_registered_user()` が全アクセスを即拒否(0012。自分のリボークは拒否、再許可は QR 承認 or restore) |

### Bottom navigation(`app/components/BottomNav.vue`)

全ページ下部に常駐する固定バー(`app/app.vue` が `NuxtPage` と一緒に描く)。項目は認証状態跟着出す(`app/middleware/auth.global.ts` と同じ `useState('auth-state')` を読む):

| 状態 | 表示項目 |
|---|---|
| 未認証 | トップ / ログイン(`/login`) |
| 認証済み・未登録 | トップ / 許可依頼(`/unauthorized`) / 管理(dropdown: ログアウト) |
| 認証済み・許可済み | トップ / QRスキャン(`/scan`) / 一覧(`/items`) / 管理(dropdown: アプリ共有`/share`・利用者登録`/register`・同期`/sync`・記録の設定`/scan-settings`・記録履歴`/records`・端末データの消去`/purge`とログイン権のリボーク`/revoke`(`can_purge` の利用者だけ表示)・ログアウト) |

- 管理系項目は「管理」ボタンの dropdown menu にまとめて常駐バーの項目数を抑える(dropdown はバーの上に開く。外側クリック / Escape / ルート変更で閉じる。格納先ルート(`/share`・`/register`・`/sync`・`/scan-settings`・`/records`)にいるとき「管理」が点灯し、menu 内の現ページは `aria-current="page"`)。許可依頼は未登録ユーザの主動作なのでバーに直接残す。
- ログアウトはルートではなく action(`useLogout()` → `POST /api/logout` → `/`)。ページ内の「ログアウト」ボタンは重複なので撤去した(`/index`・`/login`・`/scan`・`/register`・`/unauthorized`)。バー時代のログアウトは dropdown 内(dropdown 項目は route を変わらないので選択時に自前で閉じる)。
- `/result` では QRスキャン が点灯する(スキャンの延長という扱い)。
- 未認証時に保護リンクを出さない理由: ミドルウェアが `/login?returnTo=` に誘導するため、押しても遷移しない(出すと「動かないリンク」になる)。
- `app.vue` の render はミドルウェア(NuxtPage の setup)より先に走るため、BottomNav は SSR で未缓存の `auth-state` を自分で解決して缓存に入れる。ページ(`index`/`login`/`unauthorized`)も同じ缓存を再利用するので `/api/me` の重複照会にならない。
- バーは `position: fixed` なので `.page` の下端 padding を `calc(90px + env(safe-area-inset-bottom))` にしてコンテンツを隠れないようにする。

### API のエラーの案内(`shared/utils/apiError.ts`)

- **HTTP の status line は printable ASCII 限定**なので、`createError({ statusMessage: '日本語' })` は h3 の `sanitizeStatusMessage`(`[^\u0009\u0020-\u007E]` を除去)で status line から落ち、ofetch は `statusText` をエラー文に使うので画面は `400 "" ID ()` のような欠損文字列を見ていた(h3 自身も `message` を使うよう warn する)。対策として **`statusMessage` は ASCII の理由コード**(`spreadsheet_not_configured` など)、**日本語の案内は `message`**(body)、**画面の文言決定に使う構造は `data`**(body の `data`)に載せる。投げ方は `server/utils/apiError.ts` の `apiFailure(statusCode, payload, message)`。
- **画面側は `describeApiError(e)`** で「ユーザ向け文言(`friendly`)」と「開発者向けの素のメッセージ(`raw`)」に分ける。`friendly` は `data.reason`(理由コード)→ 文言で決め、理由コードがまだ載っていない throw 位置でも body の `message`(日本語のまま届く)をそのまま文言に復元する。`raw` は `data.detail`(ヘッダー一覧・Google の下情報)+ body の `message` + リクエスト行を1文字列に並べ、画面は `<details>` の「詳細(開発者向け)」に畳む(dev のコンソールと突き合わせられる)。401/403 はログイン・権限の案内に寄せる。
- **理由コードは `API_ERROR_REASONS`**(shared にある: `dataset_missing` / `dataset_not_found` / `source_id_required` / `spreadsheet_not_configured` / `service_account_not_configured` / `code_column_missing` / `record_column_missing` / `sheet_read_failed` / `sheet_write_failed`)。増やすときは `API_ERROR_REASONS` と `userMessageOf` の switch を同時に足す(忘れたら default の generic 文言が出る)。テスト: `test/unit/apiError.test.ts`。

### レコード一覧(`/items`)

- **データの読み方(通信の照会 API は無い)**: 一覧は**端末内のミラー**(`hinotike-offline` の `items` ストア、key = `sourceId|code`)だけを読む(シートを照会する server endpoint は撤去済み)。照合は `shared/utils/offline.ts` の `offlineItemsQuery`(取り込み行の `payload` を対象に、code・氏名・備考の部分一致、年・組・pairs、備考と任意キーの present/absent/contains/in をすべて AND で重ね、code 昇順のキーセットカーソルで分页する)。参数名は `code` `name` `years` `groups` `pairs` `remark`(部分一致) `remarkState`(`present|absent`、省略=条件なし) + `filters`(任意 payload キーの絞り込み。`key|mode|value` 形式で mode は `present|absent|contains|in`。URL では同じキーを複数並べられる) + `cursor` `limit`。応答相当は `{ rows, nextCursor, total }`(`total` は一致総件数)+ 取り込みメタの `capped`(上限打ち切り)の注記。
- **分页は code 昇順(数値比較)のキーセットカーソル**: `code > cursor` を次ページとして読む。offset と違い、検索条件を変えても既存ページの先頭がずれない(スクロール追記で重複・取りこぼししない)。1バッチは `ITEM_PAGE_SIZE`(25、照合側が `clampLimit` で 1〜100 に補正)。IDB の key は文字列順なので `offlineItemsQuery` が数値順に並び直してから切る。
- **検索は部分一致・大文字小文字無視**: code・氏名・備考・filters の contains は部分一致(欠落・null は一致しない。照合は `shared/utils/offline.ts` の `containsLocalText` = 小文字化の includes)。入力の `%` `_` は単なる文字として扱う(旧 PostgREST の ilike pattern は撤去したのでエスケープ規則は無い)。入力は `shared/utils/items.ts` の `normalizeFilter` で trim + `SEARCH_FILTER_MAX_LENGTH`(60)に切る(高コストな照合の防止)。
- **全件を一括で出さない UI**: 末尾の sentinel が画面に出た時点で IntersectionObserver が次のバッチを**端末ミラーから**読み、sentinel がまだ見えている限り自己継続して追記する(1バッチで viewport が埋まらない場合も続く)。IntersectionObserver が無い環境は「次の25件を表示」ボタンにフォールバックする。IO の有無はクライアントでしか分からないので、判定は `ref(false)` の初期値(SSR とクライアントの初回描画を一致させる)+ `onMounted` で実際の判定という2段にしている(単なる `typeof` 判定だと SSR がフォールバックボタンを描いて hydration mismatch になる)。
- **インクリメンタル検索**: 入力は 250ms のデバウンスでまとめ(code・氏名・備考の3欄を同時に扱う)、条件が変わるたびミラーの全行を絞り込み直し、1ページ目から読み直す。結果は generation で比較し、後発の絞り込みに負けた古い結果は適用しない(IDB の読み取りは順不同で届くので、連打の乱順で古い条件のリストに戻るのを防ぐ)。URL とは同期しない(`?code=&name=&years=&groups=&pairs=&remark=&remarkState=&filters=&showKeys=` は初期値としてだけ読む)。
- **入力の消去**: `app/components/ClearableInput.vue`(値があるときだけ右端に消去ボタンが出て、押すと空にする。Vuetify の `clearable` 相当)。このプロジェクトには Vuetify を入れていないので自前部品で同じ挙動を出す。
- **年・組の絞り込み(2モード)**: 絞り込み欄は折りたたみできる(`aria-expanded` のトグルボタン、閉じても選択状態はラベルに残る。縦に場所を取る年9×組5のマトリクスを普段は畳む)。`app/pages/items.vue` のモード切替で「年・組を単独で」と「年と組の組み合わせ」を選ぶ。**単独モード**は `app/components/FacetChipGroup.vue` の chip 多选択で、同一 facet 内は OR(選った値のどれか)、年と組の間は AND(両方の条件)。**組み合わせモード**は `app/components/YearGroupMatrix.vue`(行=年、列=組のマスを選び、選んだ「その年 + その組」だけを対象にする)。マスの件数は `shared/utils/offline.ts` の `offlineFacets`(取り込み全行をスキャンして `facetCounts` / `facetPairCounts` / `missingPairCount` で出す)の `pairs` から、0件のマスは `disabled`(「–」)。
- **ペアの照合(年×組マトリクス)**: `pairs=1:3,2:1` の形を `shared/utils/items.ts` の `parsePair` / `normalizePairs` / `pairKey` で `FacetPair` のリストに直し、`offlineItemsQuery` が「各ペアは 年 AND 組、ペア同士は OR」で照合する(旧 PostgREST の nested logic 組み立ては撤去した。`and(...)` の構文や引用の規則に気を払う必要は不要になった)。単独選択(years/groups)と同時に送ると単独条件とペアの AND になるが、UI はモード切替でもう一方の選択を消すので同時に送らない(見えない選択が条件に残らない)。ペア上限は `ITEM_PAIR_MAX`(60)。
- **備考の絞り込み(折りたたみ欄)**: 条件指定領域を大きくしないため、備考も年・組と同じ折りたたみ欄にする。3つのトグル(年・組/備考/項目)は `.filter-toggles` の1行に並び(ラベルは「年・組 (…)」「備考 (…)」「項目 (…)」と短い状態語だけで mobile でも折り返さない。開閉の意味は `aria-label` で伝える)、閉じた状態では縦の増分は0で、閉じていても選択状態はラベルに出る(「すべて/あり/なし」+ 検索語があれば「「振込」」)。開くと **有無の3ボタン**(すべて=条件なし / あり / なし。`aria-pressed`、デバウンスを待たずに即適用)+ **備考の部分一致入力**(code・氏名と同じデバウンス)だけが増える。
- **備考の有無の照合**: 値は `payload` の `備考`(`ITEM_REMARK_KEY`)。**あり** = 値が非空。**なし** = `shared/utils/items.ts` の `remarkAbsent`(`keyAbsent` の備考版)= 欠落・null・空文字を包含。空白のみの備考は照合側で trim できないため「あり」側に残る(備考の保存は trim するので通常起きない)。有無・文字検索・他の条件はすべて AND(「なし + 検索」は 0 件)。備考の有無の件数は項目欄では返さない(選択肢は年・組だけ。有無は2択なので件数なしで絞れる)。
- **任意 payload キーの絞り込み(折りたたみ欄「項目」)**: ボランティアのように取り込み定義で決まる任意のキーを、コード変更なしで絞り込み・表示できるようにする。キーの候補は `shared/utils/offline.ts` の `datasetKeys(ミラー全行, configuredPayloadKeys(取り込み時の定義スナップショット))`(画面 `app/pages/items.vue` が呼ぶ)が union で出す: 取り込み定義の `includeColumns`(空なら rename 適用後の全キー、`codeColumn` は除外)+ 実データの payload に出現したキー。応答相当は `{ keys: [{ key, presentCount, absentCount, options, fromConfig, seenInData }], scanned, truncated }`。定義に載る予定だがまだデータに無いキーは `seenInData=false`(「(定義待ち)」badge)で残す(黙って消えない)。UI は専用キー(学年/クラス/氏名/備考)を項目欄から除外する(二重コントロール防止)。各キーに **有無ボタン**(あり=present / なし=absent。再押で解除。件数付き)と **値 chip**(選択肢 ≤ `KEY_CHIP_MAX`(画面側定数 8)なら `FacetChipGroup` で多选択=同一キー内 OR)と **部分一致**(キー select + 語入力。1キーのみ)。複数のキー条件はすべて AND で重ねる(URL では `filters=key|mode|value` を複数送れる。上限 `KEY_FILTER_MAX`=8)。照合はいずれも `payload[key]` の文字列値(`payloadValue` と同じ読み)で `offlineItemsQuery` が走る(present=非空、absent=欠落・null・空文字、contains=部分一致、in=複数選択の OR)。**検索可能なキーの条件**は `shared/utils/items.ts` の `isFilterableKey`: キー名に `"` を含まない + 長さ ≤ `KEY_NAME_MAX_LENGTH`(40)。この規則は旧 PostgREST の jsonb パス照会での安全規則の名残(`"` を含むキーはパス組み立てが壊れ、長いキーは切断すると別のキー名の prefix に化ける)で、キー名の規則を一箇所に決めておくと取り込み定義・表示・絞り込みが同じキー集合を読む。条件に使えるキーは「表示のみ」に制限され、`parseKeyFilter` はそのキーの filters を null で捨てる(黙って全件になる条件を許さない)。
- **表示のみのキー選択**: 「行に表示する項目」の chip で選んだキーの値が `app/components/ItemRow.vue` の `.item-extras`(「キー: 値」の span 群。年・組・氏名は本体に出ているので除外)に追加される。絞り込み条件ではない(総件数は変わらない)のでリセットでも消えず、`useState` + localStorage(`items-show-keys`)に保存し、`?showKeys=` は初期値としてだけ読む。
- **条件のリセット**: 「条件をリセット」ボタンで code・氏名・年・組・ペア・備考の有無と検索・任意キーの有無/値選択/部分一致を一度に消す(chip・マス・有無ボタン・リセット・モード切替はデバウンスを待たずに即適用)。条件がなければボタンは無効。モード自体は維持する(絞り込み欄を開き直して続きを選ぶ)。表示のみのキー選択は条件ではないのでリセットでも消えない(localStorage に残る)。
- **行を開いても絞り込み状態は消えない**: ページは `definePageMeta({ keepalive: true, scrollToTop: false })`。行タップで `/result` に開いて一覧に戻ると(「一覧に戻る」でもブラウザの戻るでも)、入力・chip・マトリクスの選択・備考の有無と検索入力・任意キーの有無/値/部分一致の選択・表示のみのキー選択・絞り込み欄の折りたたみ・読み込み済みの行・スクロール位置がそのまま復活する(**通信の照会を再度走らせない**。絞り込み結果が複数あるとき1件ずつ開いて確認する用途)。keepalive はクライアント側の保持(component instance + DOM を deactivate するだけ)なので SSR の描画は毎回通常通り走る。表示/非表示の切替点は navigation guard で扱う — Nuxt は page component そのものを cache しない(Suspense/RouteProvider の vnode を cache する)ため、page 側の `onActivated`/`onDeactivated` は呼ばれない(Vue の KeepAlive は cache された instance の hook しか invoke しない)。`scrollToTop: false` は既定の「別ページへ遷移したら top にスクロール」を止めるので、去る時の位置を `scrollTo` で戻せる。去る時にデバウンス中の入力は確定させる(戻ったとき一覧の条件が入力欄とズレない)。非表示中は sentinel が detach 済みで「見えている」扱いになるため、`pageActive` の旗で追記を打ち切る(非表示中に全件を読み進めない)。条件は URL に写らないままなので、画面更新(再SSR)では URL の初期条件に戻る。
- **行部品**: `app/components/ItemRow.vue`(年/組/氏名/code の4要素 + `extraKeys` で追加した表示キーの値を `.item-extras` に「キー: 値」で並べる)。静的に表示列を増やしたいときはこの部品に `payloadValue(payload, key)` を足すだけで、ページと API は変更不要(API は payload をそのまま返す)。動的な追加は画面の「行に表示する項目」で選べる(上の「表示のみのキー選択」)。行全体が `/result?code=…` のリンク(行の中は span だけにして入れ子のリンクを作らないので、行まるごとタップでスキャンと同じ照会結果画面へ遷移する。当たり面积は min-height 44px)。
- **payload キーの集中**: 表示・検索に使う固定キーは `shared/utils/items.ts`(`ITEM_YEAR_KEY`/`ITEM_GROUP_KEY`/`ITEM_NAME_KEY`/`ITEM_REMARK_KEY`)。`scripts/columns.config.json`(rename 含む)と一致させること。一覧の備考検索と有無の絞り込みも同じキーを読むので、rename 後のキー名を変えたらこの定数だけ直せば追随する。**固定していないキー**(ボランティアなど)は定数を増やさない: キー発見(`datasetKeys` が取り込み時の定義スナップショット `configuredPayloadKeys` と実データの payload から導く)・条件語(`keyAbsent`/`parseKeyFilter`/`normalizeKeyFilters`/`serializeKeyFilters`)・照合(`offlineItemsQuery`)が `shared/utils/items.ts` と `shared/utils/offline.ts` に集約されているので、取り込み定義(`sync_sources` の include_columns / rename)を変えるだけで新しいキーが絞り込み・表示に現れる。
- `/scan` の「手入力(テスト用)」欄は撤去した(dev 限定の gating はなく、本番でも常に表示されていた)。code を直接照会したい場合はスキャンするか、`/items` の code 検索で絞り込んで行を開く(通信の照会経路は無いので URL からの照会はしない)
- **案内の出方(通信の照会 API は無いので一覧・照会ではエラーが出ない)**: 一覧・項目・選択肢は端末ミラーから出すので、データセットが未設定・スプレッドシート ID が空・code カラムがヘッダーに無いなどの**設定ミスは通信の照会を通らない**。シートを読むのは `GET /api/import`(取り込み)と `POST /api/source-preview`(プレビュー)だけで、理由コード付きの 400/502 を返し、`/sync` が `describeApiError` の `friendly` を error カードに出す(例: 「データセット "既定のシート" のスプレッドシート ID が未設定です。「同期」(/sync)でスプレッドシート ID を入力してください。」)。下に「詳細(開発者向け)」の折りたたみで素のメッセージ(サーバの `message` + リクエスト行 + 下情報)を併記する。未取り込みの端末は `/items`・`/result`・`/scan` が「この端末に取り込んでください」の案内を出す(通信の照会経路が無いので、一覧・照会・スキャンは取り込み済みでしか走らない)。別利用者が取り込んだミラーは氏名を出さない(一覧・照会・スキャンを使わず、再取り込みか「端末のデータを完全に削除」を案内する)。シート由来の失敗の理由コードと文言は `shared/utils/apiError.ts`(上の「API のエラーの案内」)。


### 照会結果(`/result`)

- **入口**: QRスキャンの検出(`/scan` の `navigateTo`)と、`/items` の行タップ(行リンク)。どちらも `/result?code=…` の SPA 遷移。
- **照会(通信の照会 API は無い)**: server に照会 endpoint は無い。画面は**端末内のミラー**だけを読む(`app/utils/offlineStore.ts` の `offlineGetItem(sourceId, code)` で1行を引き、`found`/`row` 相当をそのまま描く。表示の整形は画面側)。商品表示順は取り込み時の定義スナップショット(`productOrderKeys(meta.source)`)から作る。取り込み済みでこの利用者のミラーでなければ照会せず案内を出す: 未取り込み / 別利用者の取り込み(uid 不一致) / ログイン状態未解決(uidPending)。SSR で解決して `useState` で hydration に引き継ぎ、client-side遷移で code が変われば再照会する(旧結果の残存防止)。
- **カード表示**: 1枚のカードに見出し(氏名を大きく + 年組のタグ + 入金状況のタグ + コード)を作り、その下に **まとまりの枠** を並べる。
  - `.money-panel`: 購入金額・入金額・支払い方法を1つの枠に格子で並べる(3セル揃うとき3列、欠けるセルは2列 + 支払い方法が狭い画面で1行占有)。個数系や入金状況は枠に入れない。
  - `.product-panel`: 商品と個数を1つの枠にまとめる。見出しに `合計 N個` と `1商品あたり最大6個`、各行は 商品名 + 星のスロット6個(`★` が個数、`☆` が残り)+ 数字の個数(`N個`)。星は飾りなので `aria-hidden` を付け、スクリーンリーダーには数字だけを読む。0個は星を薄くして数字で 0個 を出す。想定外の6個超の値は星を6個まで埋めて数字はそのまま表示する。
  - 残りは `.result-list`(`dl` の `.result-row`)のラベル/値のリスト。狭い画面(<460px)ではラベルを値の上に回す。
- **縦詰め**: 見出し・金額枠・商品枠・残り項目をカード1枚に詰め、390×720 の viewport で結果画面はスクロールしない(検証: `node scripts/verify-items-page.mjs` の `縦詰め` 行)。枠の padding と行の padding は狭めに固定する。
- **並びと整形**: 見出しに出すキー(氏名/学年/クラス)、枠に出すキー(購入金額・入金額・支払い方法)、入金状況のタグ、個数系キーはリスト側で重複表示しない(`entries` の `taken` で除外)。リストは 領収書 → 備考 → その他(元の順) → 取り込み日時。金額系は 3桁区切り + 円、空の値は行を出さない(備考は下の編集行で必ず出す)。キー名は `scripts/columns.config.json` と合わせる(`shared/utils/items.ts` の定数を使う)。
- **備考のインライン編集**: 備考行だけ「編集」ボタンを添える(備考が空/欠落の行も必ず出し、空行の編集が「追加」の入口になる)。textarea に書いて「保存」すると `POST /api/remark-update`(`requireRegisteredUser`、body `{code, remark, sourceId?}`、上限 `REMARK_MAX_LENGTH`)へ。API は code からそのデータセットのシート内の行を `datasetFromSource`(シート索引の TTL キャッシュ)で引き、書き込み先は payload キーの rename 逆引き(rename 前の実カラム名、`shared/utils/sync.ts` の `sourceColumnFor`)、セル番地は `a1Cell` で、Sheets の `values.update`(RAW)で**そのシートだけ**に書く(応答は `{ok, code, remark, sheetTitle, range, sourceId}`。DB にデータ本体は無いので2段目の更新は無い=ズレる窗口が無い)。空の備考はシート側も空にする(取り込み側の empty skip と同じ挙動)。端末ミラーにも同じ値を写す(`app/utils/offlineStore.ts` の `offlineSetPayloadKey`。空値はキー削除として扱う)ので一覧・照会が即時に追随する。ミラー更新の失敗はシート保存を止めない(注記「シートには保存済みです(端末内のデータの更新に失敗したため、次の取り込みで一致します)」)。code NotFound は 404、Google の編集権限が無いサービスアカウントは 502。保存成功後はローカルの result を更新して再fetchしない。code が変わったら編集状態は閉じる。
- **SSR/クライアントで同じ文字列にする**: `toLocaleString` や `localeCompare` は ICU の挙動差で hydration mismatch の原因になるので使わない(3桁区切りは正規表現、個数系の並びは code point 順、取り込み日時 JST 表記は手計算)。
- **code が無い/見つからない**: code 無しは照会しない(案内カードを出す)。ミラーに見つからない場合は「この端末のデータの中にもありません」+コードを添えた案内カードを出す(取り込みし直すか、別のデータセットを選ぶ)。

## スキャンの記録(`/scan` の記録モード、`/scan-settings` の設定、`/records` の履歴)(設計: `docs/scan-modes.md`)

QR読み取りを「照会」ではなく「記録」にも使えるようにする。モード単位で「何を・どの列に・確認してからか」を決め、記録はスプレッドシートへ書き、証跡は `scan_events` に残す。

- **モード(`public.scan_modes`、マイグレーション 0006)**: `{ name, actions(jsonb), dedupe(warn|skip|allow), confirm_before_record, require_found, enabled, source_id }`。`actions` は1モードに1〜3個(`SCAN_ACTIONS_MAX`)で、各 action は `{ column, columnAt, literal, payloadKey, payloadAtKey }`(シートに書く列と、取り込み payload / 画面表示で読むキー)。シート/DB は snake_case、画面/API は camelCase なので `shared/utils/scan.ts` の `normalizeAction` が両方読む。
  - シードは2モード: 「チケット配布」(配布済 / 配布日時、`confirm_before_record=false` = 連続)と「チェックイン」(来場済 / 来場日時、`confirm_before_record=true` = 氏名を確認してから記録)。**この2つはマイグレーションの insert で作られた DB の行**なので、他のモードと同じように編集・削除できる(コードに埋めた既定値ではない。`scan_modes` が空のときだけ既定プリセットを画面に表示し、保存で行が作られる)。
  - 増減・変更は `/scan-settings`(設定画面)からまとめて行える。`/scan` の「管理」欄を開いた中にある「新しい記録を作る」(さらに1段折りたたみ)でもその場で作れる(スキャン画面から運用を始められる導線)。どちらも `POST /api/scan-config` に**ドラフトのリストを丸ごと**送る(リストが正 = 無い id は削除)。履歴のあるモードは FK が `on delete restrict` なので削除できず、400 で「無効化してください」を案内する(設定画面では有効/無効のトグルが並ぶ)。
  - RLS は他の管理テーブルと同じ「登録済みユーザのみ」(`public.is_registered_user()` で select/insert/update/delete。旧の同期設定・データ本体のテーブルのポリシーは 0009 で drop 済み)。`scan_events` は select/insert のみ(update/delete ポリシーなし = 証跡は不変)。
- **API**: `GET /api/scan-config`(モード一覧 + データセット一覧 `sources` + `serviceAccountConfigured` + `rowMissing` + `sourceMissing` + `sheetTitle`/`sheetHeaders`。シートの実ヘッダーは設定画面の「列が無い」判定用に読むだけで、読み取り失敗・未設定は `null` にする(API は落ちない — SSR がシート読み取りの失敗で落ちないようにする))、`POST /api/scan-config`(**モードリストを丸ごと**送る。各モードの `sourceId` 必須)、`POST /api/scan-flush`(`{modeId, codes: [{code, overwrite, at?}]}` → シートへまとめて書き、`scan_events` に証跡。返り値 `{modeId, sheetTitle, results, wrote, auditWritten}`)、`POST /api/scan-columns`(`{columns, sourceId, addToIncludeColumns}` → そのデータセットのシートの列を `spreadsheets:batchUpdate` の `appendDimension` で追加しヘッダーを `values.update` で書く。既定 grid 拡張に頼らない。`addDimensionRange` は spreadsheet 単位の endpoint に無いリクエストなので 400 になる(シート単位の endpoint の SheetContentRequest)。`codeColumn` は載せない)、`GET /api/scan-history`(mode/status/code/from/to + `cursor`(seq)/`limit`、`{ rows, nextCursor, total }`)、`POST /api/scan-offline-flush`(ローカル作業中にためた記録の確定: `{entries: [{modeId, code, at, overwrite}]}` を modeId ごとにグループして `flushScan`。entry の `at`(端末での読み取り時刻)をシート日時と証跡 `scan_events.at` にそのまま使う。返り値は flush と同じ `{modeId, sheetTitle, results, wrote, auditWritten}` — dedupe で `duplicate`/`skipped` になった行(復旧中に他で済になった行)は注記で数える)。**スキャンの照合は通信経由で行わない**(画面の `offlineScanCheckResponse` が端末ミラーから氏名・現在の済/未・読み取り時刻を出す。詳細は下の「オフラインモード」)。
- **シートの値と表示**: フラグ列には `SCAN_FLAG_VALUE`(`済`)、日時列には `formatJst()`(手計算の `YYYY-MM-DD HH:mm (JST)`。`toLocaleString` は環境差になるので使わない)。次の取り込みで payload にも同じ2キーが載る(payload はシート列から作る)。表示側の「済/未」は `recordState()` で正規化する(空・`未`・no/false/ng は未。フラグが空でも日時があれば済)。
- **書き込みはまとめる**: 照合は端末ミラー(`offlineScanCheckResponse`)で行い、シートは読まない(取り込み済みでこの利用者のミラーが作業中のデータセットと一致するときに走る。未取り込みは照合できないので取り込みの案内を出す)。連続モードは5件(`SCAN_AUTO_FLUSH_COUNT`)ため自動 flush + 「書き込みを確定」ボタンでまとめて flush(`values:batchUpdate`、1 range = 1セル、`SHEETS_BATCH_MAX`=100)。確認モードは「記録」ボタンで1件を確定した瞬間に flush する。ローカル作業 ON の間は通信せず端末のキューに積む(確定は「ためた記録を確定」)。シートが正なので**書く先はシートだけ**(旧のデータ本体テーブルへの反映は廃止。証跡は `scan_events`)。
- **payload が消えないための注意**: 取り込みは payload をそのデータセットの include_columns で作り直すため、記録で使う列がそのデータセットの include_columns に載っていないと次の取り込みで payload から消える。`POST /api/scan-columns` は列作成時に `sourceId` の**そのデータセットの** include_columns(`sync_sources` の行)へ追加する(`addToIncludeColumns: false` で抑制可。旧の同期設定の singleton 行は使わない)。取り込み定義の include/exclude・codeColumn とモードの列名(rename前の実名)の整合も同じ画面(`/sync`)で保つ。
- **重複(dedupe)**: 同じ code を `SCAN_DEDUPE_WINDOW_MS`(2.5秒)内で再読するとスキャン側で無視(`isSameScan`)。直前の読み取りは `useState('qr-last-scan')` に置く(`app/components/QrScanner.vue`)ので、スキャナーの再マウント(モード切替や、結果画面から戻ったときの自動再開)で窓がリセットされず、手元にある同じQRをすぐ再読しない。モードの `dedupe` は `warn`(既定・書き込まない、確認モードの「上書き」だけ `overwrite` で書く)/ `skip`(`skipped` の証跡だけ残す)/ `allow`(上書きして `duplicate` の証跡に上書き事実を残す)。
- **シート索引のキャッシュ**: code→行番号の索引はプロセス内キャッシュ(TTL 60秒)。列追加後は `invalidateSheetIndexCache` で捨てる。サービスアカウントは対象シートの**編集者以上**が必要(読み取りは readonly スコープのまま)。
- **画面**: `/scan` は `definePageMeta({ keepalive: true, scrollToTop: false })`(モード選択・セッションの待機列・作成欄が `/result` に開いても残る)。`app/components/QrScanner.vue` に `continuous` / `busy` props を追加(連続スキャンは検出しても止めない。`busy` の間の検出は捨てる)。`/records` は SSR で1ページ目を解決して `useState` に引き継ぎ、絞り込み変更で reload、`さらに表示` で seq カーソルの追記。`/scan-settings` は DB の値をドラフトとしてコピーし(`useState`)、編集したら「変更を保存」でリストを丸ごと POST、「変更を破棄」で DB の値を引き直す(保存していない変更はラベルに出る)。
- **照会 → 結果 → 「スキャンに戻る」は自動再開する**: 照会モードは検出1回で `stop()` して `/result` へ遷移し、`/scan` は keepalive で生存するので、そのまま戻るとカメラが止まったまま(「スキャン開始」を再度押す必要)になっていた。運用は「照会 → 結果を確認 → 次のQRをそのまま読む」なので、**戻ったらスキャナーを再マウントして自動再開する**(`app/pages/scan.vue` の `router.afterEach` で `/scan` への遷移を拾って `remountScanner()`。`useRoute()` を `watch` すると keepalive のページでは遷移を拾えない — 実測で発火しなかった)。ただし「スキャン停止」ボタンでの停止はユーザーの意思なので、`useState('qr-scan-stopped')`(停止時に true、`start()` で false)で意思を引き継ぎ、戻っても自動再開しない(「開始ボタンで再開できます」のまま)。照会モードも窓内の再読は無視するので、戻った直後に手元の同じQRを映しても「戻る → 即結果」の往復にならない。
- **列が無いときの注記(失敗を先に伝える)**: モードの書く列がシートのヘッダーに無いと flush は 400 になる。`/scan-settings` は各モードの列が `sheetHeaders` にあるかを見て「シートのヘッダーにありません」+「シートの列を追加」ボタンを出し、`/scan` は選択中のモードの欠け列を error で出す。取り込みカラムに無い列も「載せないと次の取り込みで payload から消えます」の注記と追加ボタンを出す。列の作成と書き込みには サービスアカウント鍵(本番は Worker の secret `GOOGLE_SERVICE_ACCOUNT_JSON`、dev は `.dev.vars` か `.env.development` の `GOOGLE_SERVICE_ACCOUNT_JSON_PATH`)+ 対象データセットのシート ID(`sync_sources` の行。未設定は 400)が必要なので、ローカル dev で列作成を試すときは `.dev.vars` か `GOOGLE_SERVICE_ACCOUNT_JSON_PATH` のどちらかが読める状態で dev サーバを起動する(鍵が無いと 400 の鍵エラーになる — 列追加が失敗したときはまずこれ)。
- **画面の縦順は「スキャン運用の頻度」で決める(スクロールなしでスキャン、かつレンズ位置に近いカメラ)**: 人間はスマホの**上部にあるレンズ**でQRを探すので、プレビューが画面中央だと手元のQRとプレビューの位置が大きくズレて探しにくい。一方でモード選択はカメラのすぐ下なら不便を感じず、オフライン準備や記録モードの管理は少し離れていても問題ない。そこで **カメラ枠を一番上**(`h1` の直下。枠の高さは `clamp(240px, 42vh, 450px)`。照合は映像解像度で行うので表示の縮小は検出に影響しない)に置き、その**直下**に QrScanner の「スキャン停止/開始」とモード選択 chip(`.chip-row`、font 13px/padding 7px)を置く(どちらも毎回触るものなのでカメラから離さない)。**スキャン範囲(50% / 25%×3)とライトはカメラ枠の内側右上トグル**(`.scan-corner-btn`。範囲は枠の大きさと直結する設定なので管理欄には落とさない。アクセシブル名は `aria-label` の「スキャン範囲: 50%」「スキャン範囲: 25%(ズーム)」、見た目は `50%` / `25%×3`)。**管理系(データの取り込み・ローカル作業の解除・端末のデータの完全削除、モードの無効化/削除、新しい記録を作る、記録の設定へのリンク)は画面末尾の `<details class="admin-card offline-card">` にまとめた** — 閉じると1行サマリ「管理 — 端末内のデータ: 有効("…" 取り込み …・N件) / 別利用者のデータ(この画面では使用しません) / 未取り込み(通信の良い場所で取り込む)」だけになる(bottom-nav の dropdown と同じ役割の欄で、開いてから操作する)。ただし**未確定のデータは折りたたみ外**に置く(オフラインの復旧確定 banner、pending card、エラー・注記)ので、閉じたままでも取りこぼしが見える。`QrScanner` の「スキャン中…」はカメラ内下部のキャプション(`pointer-events: none`)で別行にしない。状態行は `.muted` class を維持(検証スクリプトは画面上の最初の `.muted` を状態行として読むので、カメラより上に `.muted` を置かない — 管理欄の説明文は `.offline-desc`)。実測(`scripts/verify-camera.mjs` の layout 節): 390×640 / 430×800 / 412×915 でカメラ枠の top は 88px、カメラの中心は viewport 高さの 35% / 32% / 29%(= レンズ位置に近い)、停止/開始とモード chip まで bottom-nav 上に収まりスクロール不要。枠内トグルは scan overlay(`pointer-events: none`)に押されず click できる(360×560 は2段目の chip が nav に隠れる — カメラと状態は見える)。 **確認モードの pending card(氏名・済/未・記録/上書き/見送り)も枠の内側下部に被せる** — 枠の下に積むと 390×640 でカード(199px)が bottom-nav に158px隠れて「記録」を押すためにスクロールが必要だった(実測)。`app/components/QrScanner.vue` に `overlay` slot(枠の内側下部、キャプションの上に置く。キャプションより**後**に置くのは検証スクリプトが「画面上の最初の `.muted`」を状態行として読むため)を追加し、`/scan` が pending card を渡す。カードは compact(138px)で枠の中に収まり、390×640 / 430×800 / 360×560 すべてで bottom-nav 上に見え、「記録」ボタンは scan overlay に押されず click できる(実測は `verify-scan-confirm.mjs` と `verify-scan-offline.mjs` の収まり断言)。確認中はスキャンが `busy`(検出を捨てる)なのでプレビューの一部を覆う実害はなく、記録/見送り后は slot が消えて枠がそのまま復帰する。`/register` は slot を渡らないので従来そのまま。
- **読み取り音(「ピッ」)**: QRが読めた瞬間に短い合成音を鳴らす(`app/utils/scanBeep.ts`。2.2kHz の sine を 12ms で立ち上げ 120ms で減衰)。音声ファイルにしないのは、**オフラインモード**(通信の無い地下など)でも鳴る必要があるため(合成ならネットワークもアセットも不要)。同じQRを2.5秒窓内で再読したときは「読めた」ではないので鳴らない(誤読・再読でピッピッならない)。静音は `/scan` の「管理」欄にある「読み取り音: ON/OFF」スイッチで、この端末に記憶する(`localStorage`)。ブラウザの autoplay policy で AudioContext はユーザー操作が無いと鳴らないため、最初のタップ/キーで解放する(画面に着いた直後の自動スキャンで最初に読めたぶんは鳴らないことがある — 音を出さないのは誤読合図を出さない意味でも正当)。音は `QrScanner` 側で鳴らすので `/register` の読み取りでも鳴る。実測(`scripts/verify-scan-detect.mjs`): 中央のQRだけ検出なので音も1回だけ(枠外のQRは鳴らない)。実測(`scripts/verify-scan-return.mjs`): 窓内の再読で音が増えない、管理欄で静音を OFF にすると読めても鳴らない、ON に戻すと鳴る(音はヘッドレスでは出力されないため、検証は AudioContext の oscillator をラップして start() を数える)。
- **検証**: `node scripts/verify-scan-record.mjs`(dev サーバ + ローカル Supabase + シート設定。取り込み済みの端末で連続スキャンすると3件のQRが順に読みられて氏名が待機列に並び、同じQRの窓内再読は積み上がらない。使うコードは実行時にシートの行を `GET /api/import` の分页で読み、`配布済≠済` の行を3件 pick するので flush 実行後も再実行できる)。`VERIFY_SCAN_FLUSH=1` を付けると「書き込みを確定」まで実行し `/records` の履歴も確認する(**設定されたシートに 配布済/配布日時 を書く**ので、ローカルの dev シートに対してだけ実行すること)。設定画面の増減・変更・削除と導線は `node scripts/verify-scan-settings.mjs`(使い捨てのモードを「既存の列だけ使う」で作る = シートに列を書かない。作成 → `/scan` のチップに現れる → 改名と重複の扱いの変更 → 削除 → `/scan`・`/records`・bottom nav の dropdown から設定へ到達できる)。確認モードの記録は `node scripts/verify-scan-confirm.mjs`(チェックインで1件のQR → pending card の氏名(端末ミラー)→ 「記録」で即 flush → 記録後の状態を `GET /api/import` でシートを読み直して `来場済=済` を確認 → `/records` に履歴。**確認モードは即 flush するので 来場済/来場日時 を設定されたシートに書く** — dev シートに対してだけ実行すること)。照会→結果→「スキャンに戻る」の自動再開は `node scripts/verify-scan-return.mjs`(照会1件 → `/result` → 戻る → 開始ボタンを押さずに「スキャン中」+映像が流れる → 戻った直後に同じQRを2秒映しても `/scan` のまま(窓内の再読は無視)→ 別のQRがそのまま `/result` になる → 「スキャン停止」後に画面を戻ったら停止のまま。**シートへ一切書かない**)。単体は `test/unit/scan.test.ts`、RLS と証跡の統合は `test/supabase/scan-flow.test.ts`(`npm run test:local`)。

## オフラインモード(電波の悪い場所でのスキャン・照会・チェックイン)

地下など電波状況の悪い場所でもスキャン・照会・チェックインを続けられるように、通信がある場所で**データセットをこの端末に取り込み**(IndexedDB)、通信が戻ったらまとめてシートへ書く。シートが唯一の正なので、端末のミラーは「取り込み時の値」の鏡として使う(照合・一覧・照会ミラーは取り込み済みでしか走らない)。
**複数の spreadsheet のローカルコピーを同時に持つ**(2026-12-01): 取り込みは「そのデータセットのコピーだけ」を置き換える(他のデータセットの行・メタは温存)、切り替えは端末内のコピーを引き当てるだけで **spreadsheet を読み直さない**(`/sync`・`/scan` のデータセット選択/chips)。切り替えた各データセットでできること(照会・一覧・スキャン記録・備考編集・復旧確定)は従来と同じ。

- **準備(取り込み)**: `/scan` の管理欄(`<details>` の1行サマリ、デフォルト閉)にある「このデータを端末に取り込む」が `GET /api/scan-config`(モード設定)と `GET /api/import?sourceId=…`(code 昇順の分页、`OFFLINE_PAGE_BATCH`=100ずつ)を完走し、取り込み行を IndexedDB(`hinotike-offline` の `items` ストア、key = `sourceId|code` → 行そのまま)に保存する。上限は `OFFLINE_ITEM_MAX`(20000件、超えたら打ち切って注記)。取り込みは**そのデータセットの行範囲(`sourceId|` prefix)だけを消して書き直す**(他のデータセットのローカルコピーは温存)。メタ(定義スナップショット `source`・uid・モード設定・件数)は `snapshot` ストア(**key = `meta:<sourceId>`、1データセット1メタ**)と localStorage(`hinotike-offline-meta`、**メタの JSON 配列**)に置く(`shared/utils/offline.ts` の `parseOfflineMetaList` が復元、破損や旧形(uid 無し)は項目単位で「無効」扱い。旧 localStorage の単1メタオブジェクトも1件のリストとして読む)。SSR はブラウザストレージを読めないため初回描画は「未取り込み」で、`app/composables/useOfflineState.ts` が onMounted でメタ一覧と作業中の選択を復元する(hydration mismatch 回避)。取り込みの最後にページキャッシュをためる(`/scan`・`/`・`/items` を1度 fetch して SW の NetworkFirst で缓存。dev では SW が無いので素通し)。旧の「オフラインモード準備」ボタンと localStorage スナップショットは撤去した(取り込みがスキャンの前提。解除・完全削除も同じ管理欄)。
- **ローカル作業(通信なしで作業する)中の振る舞い**: `/scan` は各検出で `offlineActive()`(**作業中のデータセットのローカルコピー**が有効 + そのコピーの uid が現在の利用者)を見て、**端末ミラー**から氏名・済/未を解決する(`shared/utils/offline.ts` の `offlineScanCheckResponse`。**通信経由の照合 API は無い**。シート行の有無はローカルでは判定できない = 確定時の server がその時点のシートから再確定する)。氏名・済/未の pending card は通常通り、記録は IndexedDB の `queue` ストア(key = `modeId|code|at`、上限 `OFFLINE_QUEUE_MAX`=2000件、画面を閉じても残る)に積むだけ。連続モードの自動 flush はローカル作業中は通信しない(ローカル蓄積の注記だけ出す)。セッション欄の status は「未確定(ローカル)」表示。登録 QR は通常と同じ文言で拒否。照会モードは `/result?code=…` に SPA 遷移し、`/result` は**ミラーだけ**を照会する(取り込み済みでないと照会しない。履歴と備考編集は通信が戻ってから)。`/items` も通信せず `offlineItemsQuery` + `offlineFacets` + `datasetKeys` でミラーから**同じ意味で絞り込み・分页**する(部分一致・年/組の完全一致・pairs の OR・備考とキーの present/absent・異モード AND・code 数値昇順のキーセットカーソル・exact total をローカルで再現。IDB の key は文字列順なので数値順に並び直す)。年・組の選択肢と payload キーの発見もミラーから導出する(取り込み時の定義スナップショット由来の「載る予定」キーは `seenInData=false` で出る)。全行は初回の絞り込みで一度だけ読み、解除・再取り込み・**別のデータセットへの切り替え**で捨てる(切り替えは `pickActiveMeta` が作業中のコピーを引き当てるだけ = シート読み直しなし)。認証: `/scan` の SSR が埋め込んだ auth-state でミドルウェアは通信せず、state が無いローカル画面はフォールバックで「認証済み扱い」になるが、**根拠は uid を持つメタだけ**(`app/middleware/auth.global.ts` — `parseOfflineMeta` が uid 無いメタを null にするので旧形のメタでは通らない。通信が無い環境では identity を検証できないのでメタの uid を認証状態として引き継ぐ = 端末の信頼が根拠)。個々の API は失敗して error を出す(再ログインはオンラインのみ)。
- **復旧確定(任意のタイミングで)**: キュー >0 のとき `/scan` の Banner(`ためた記録を確定 N件`)が `POST /api/scan-offline-flush` を叩く(`OFFLINE_FLUSH_CHUNK`=100 ずつ、上限 `OFFLINE_FLUSH_MAX`=300)。entry は `{modeId, code, at, overwrite}` のみ(**氏名はサーバーへ送らない**)。server は**その時点のシート**を読み直して行位置と現在の状態を確定し(`loadSheetIndex`)、`at`(端末での読み取り時刻)をシート日時と証跡 `scan_events.at` にそのまま載せる。端末での照合(`offlineScanCheckResponse`)の `ok` は取り込み時の値+その時刻なので、オフラインの「済」は復旧中に他の端末が書いた可能性を吸収できない → `server/utils/scanRun.ts` の `ScanFlushInput` に `at` を追加、flushScan が per-entry の at を使い、不正値は復旧時刻にフォールバック。server は modeId ごとに `findScanMode` + `flushScan` を呼ぶ(**書く先はシートだけ**、証跡は `scan_events`)。取り込みを解除したぶん(`offlineQueued=false`)は `/api/scan-flush` でその場で確定できる。復旧中にシート側が先に「済」になっていた行は dedupe の既定(warn)で上書きせず `duplicate`/`skipped` を返し、注記「既に済だった N件は書き込みませんでした」を出す(`skipped` 設定は証跡だけ残す)。`write_failed` はキューに残す(もう一度確定できる)。確定ボタンはローカル作業 ON/OFF と独立(通信が戻っていれば書ける。戻っていなければ fetch が失敗しキューはそのまま残る)。
- **解除と削除**: 「ローカル作業を解除」は**作業中のコピー**のメタの有効フラグを false にするだけ(そのデータセットのミラーとためた記録は残り、そのデータセットのスキャン・照会・一覧は走らない=取り込みし直すか、別のローカルコピーに切り替えて作業する)。「**このコピーを削除**」(`/sync`)はそのデータセットの端末コピーだけ捨てる(`offlinePurgeSource`: その sourceId の items 行・`meta:<sourceId>`・localStorage のそのメタを消し、その source のためた記録は氏名だけ除去。他コピーは温存)。中央消去指示(0011、`useDevicePurge`)もデータセット単位で**全メタ**を epoch と比較して指示のあるコピーを捨てる。「**端末のデータを完全に削除**」(`app/utils/offlineStore.ts` の `purgeDeviceData()`)は items+snapshot のミラー(**全データセットのローカルコピー**)、localStorage のメタ(`hinotike-offline-meta`)と「作業中のデータセット」の選択(`hinotike-active-source`)、SW のページキャッシュ(`hinotike-pages`)をまとめて消す。**ためた記録は捨てずに氏名だけ除去する**(`offlineStripQueueNames()` — 確定に必要な入力は `modeId`/`code`/`at`/`overwrite` のみなので、通信が戻ればそのまま確定できる)。ためた記録を本当に捨てたいときは「ためた記録をすべて捨てる」(2段階確認 → `offlineClearQueue()`)を使う。ログアウト(`app/composables/useLogout.ts`)も `purgeDeviceData()` を呼ぶ(端末を渡したときに氏名一覧を残さない)。
- **端末データの保護(個人情報)**: ミラーは平文の JSON を端末のブラウザストレージに置く(暗号化しない — OS のディスク暗号化・端末のロックに依存)。守る側は (1) **uid 紐づけ**: 取り込み時の `auth.uid()` を `OfflineMeta.uid` に写し、`mirrorBelongsToUser()` / `localWorkAllowed()` の一致判定で「取り込んだ利用者」だけ端末のデータを使う(別ユーザが同じブラウザにログインしたとき、一覧・照会・スキャンは使わず取り込みを案内する。通信の照会経路は無い。旧形の uid 無いメタは `parseOfflineMeta` が null にする)。(2) **サーバーへ氏名を送らない**: 復旧確定の body は `{modeId, code, at, overwrite}` のみ。(3) **削除経路**: 上記の purge で IDB+localStorage+Cache Storage を消す。Cache Storage の缓存 HTML には email が載るので、削除で一緒に消す(一覧の氏名は缓存に載らない — ミラーはクライアントでしか読めず、SSR は「未取り込み」の案内を描く)。実測は `node scripts/verify-device-purge.mjs`(dev サーバ+ローカル Supabase。ミラーをスクリプトが IndexedDB に直接置いて、①別利用者の uid のミラーを /scan・/items・/result で使わない(氏名が画面に出ない)②「端末のデータを完全に削除」で items/snapshot/localStorage のメタと選択/ページキャッシュが消え、ためた記録は code だけ残り氏名は 0件③「ためた記録をすべて捨てる」で queue 0④ログアウトで同じ削除が走る を断言する)。
- **PWA**: ページ HTML(`/` と `/scan` と `/items`)を `workbox.runtimeCaching` の NetworkFirst(`cacheName: OFFLINE_PAGE_CACHE_NAME`=`'hinotike-pages'`、`networkTimeoutSeconds: 3`。`navigateFallback: null` のまま — fallback ページの route はしない)でキャッシュし、JS チャンクは precache なので、オフラインでも `/scan` と `/items` が開け、`/result` は SPA 遷移で HTML 無く開ける。cacheName は `shared/utils/offline.ts` の定数を `nuxt.config.ts` が import する1系統(削除側 `offlineClearPageCache()` の `caches.delete` とズレない)。缓存 HTML には email が載るので、端末データの削除とログアウトで消す(一覧の氏名は SSR では描画されない — ミラーはクライアントでしか読めない)。`/records` はオフライン対応しない(証跡はサーバー側のみ)。
- **検証**: `node scripts/verify-scan-offline.mjs`(dev サーバ + ローカル Supabase。取り込み(`GET /api/import` の分页)→ `context.setOffline(true)` でチェックインの確認カード(氏名はミラーから)→ 記録でローカルキュー 1件 → reload 後も banner が残る persistence → `/items` の端末一覧(ミラー注記・氏名絞り込みがローカルで効く・年・組の chip がミラーから生成)。`VERIFY_OFFLINE_FLUSH=1` を付けると復旧確定まで実行し(**dev シートに 来場済/来場日時 を書く**)、記録後の状態を `GET /api/import` の payload で確認(`来場済=済`)+ `/records` の証跡(`at` がそのまま残る)を見る(照合は通信経由で行わないので状態はシートから読む。未記録の行を pick するので反復実行できる)。ゲート未指定の末尾では「端末のデータを完全に削除」を実測する(items/snapshot が 0、localStorage のメタと「作業中のデータセット」の選択が消える、ページキャッシュ `hinotike-pages` が消える、ためた記録は氏名だけ除去されて code が残る)→「ためた記録をすべて捨てる」(2段階確認)で queue=0。取り込みメタに **uid が載る**ことも確認する(別ユーザのローカル作業の根)。オフラインのページ起動とオフライン SPA 遷移は dev で SW が無いのでこのスクリプトでは検証しない(prod build の SW で確認)。単体は `test/unit/offline.test.ts`(meta の往復/破損/uid 必須/モード補正、flush entry の正規化、ローカル照合の済/未/duplicate/not_found、queue id の衝突、`offlineItemsQuery` の一覧の照合意味[部分一致・年/組・pairs・備考とキーの有無・カーソル分页・exact total]、facet/keys の導出)。

## 認証の仕組み

- **モジュール**: `@nuxtjs/supabase`。クライアント/サーバーの cookie・セッション運用を1系統に統一(自前 browser plugin と自前 server client は撤去)。
- **ルート保護**: `app/middleware/auth.global.ts` — デフォルト拒否 + 公開ルートホワイトリスト(`publicRoutes`)。新しいページは自動的に保護される。
- **SSR cookie 転送**: SSR の内部 fetch はブラウザ cookie を自動では持たないため、`$fetch('/api/me', { headers: useRequestHeaders(['cookie']) })` で明示転送する。
- **権限判定の集約**: 「登録済み」判定は SQL 関数 `is_registered_user()` に集約。RLS(`sync_sources_*_registered`・`scan_modes_*_registered`・証跡のポリシー。旧のデータ本体テーブルと旧の同期設定テーブルのポリシーは 0009 で drop 済み)と API guard(`server/utils/authguard.ts`)が同じ根で判定する。RPC(`create_registration_request` / `preview_registration_request` / `approve_registration_request`)も同じ関数+ `auth.role()` を見る。
- **ログイン開始**: サーバー側 `GET /api/auth/login`(`serverSupabaseClient` + `skipBrowserRedirect` → 自側 `sendRedirect`)。ブラウザ client で OAuth を開始しない。
- **OAuth callback**: `GET /api/auth-callback` で code→セッション交換(PKCE verifier は cookie)→ RPC `link_my_user()` で自動紐付け → 検証済み `returnTo` へリダイレクト。エラーは固定コード(`shared/utils/auth.ts` の `AUTH_ERROR_CODES`)のみ URL に載せ、内部メッセージはログに出す。
- **リダイレクト検証**: `isSafeLocalPath()` — `/` で始まり `//` と `/\\` を拒否(プロトコル相対 URL による外部リダイレクト防止)。
- **ログアウト**: サーバー側 `/api/logout`(モジュール signOut + `sb-*` cookie 削除)+ **この端末のデータの削除**(`purgeDeviceData()`: ミラー・localStorage・ページキャッシュを消し、ためた記録は氏名だけ除去して残す)。クライアント signOut との二重ログアウトは撤去。ログアウト後にオフライン運用するには、通信のある場所で取り込みし直す。

## 利用権限と登録運用

許可リストは `users` テーブル。登録経路は2つ(どちらも検証済み email + ドメイン制限の条件と同じ)。

### A. 管理者による email 事前登録(最初の利用者はこちら)
1. 管理者が `users` に **email を事前登録**(初回ログインの前。UUID は不要):
   ```sql
   insert into public.users (email, name, can_purge) values ('user@example.com', '太郎', true);
   ```
   (ダッシュボードの SQL Editor で実行可。**最初の利用者**は必ずこの経路 — QRによる許可には
   すでに許可済みの利用者が1人必要なので。`can_purge=true` は「端末データの消去指示」を出せる
   スーパーユーザ的 position(通常は最初期ユーザ。他ユーザへの付与/剥奪も SQL で行う。0011))
2. ユーザが初回ログイン → callback が `link_my_user()` を呼び、**検証済み email 完全一致**の未紐付け行に `auth_user_id` を自動紐付け。
   このとき身分スナップショット(`avatar_url` / `provider` / `provider_subject`)も auth.users の OAuth メタデータから吸って行に保管する(0010)。
   管理者が事前登録で入れておいた `name` は上書きしない(coalesce)。

### B. QRによる許可依頼(2人目以降の運用)
1. 新しい利用者がアプリで Google ログイン → 未紐付けなら `/unauthorized` に「許可を求める」ボタンが出る。
2. ボタンが RPC `create_registration_request()` で依頼行(1人1行・15分有効・一回用 nonce)を作り、
   QRの中身 `hinotike-registration:<nonce uuid>` を画面に表示する。
3. 許可済みの利用者が `/register`(利用者登録画面)でそのQRを読む →
   `POST /api/approval-preview` が依頼者の email + name + プロフィール画像(picture)を表示 → 確認して「許可する」→
   `POST /api/approval-approve` が RPC `approve_registration_request()` を呼ぶ
   (検証済み email + ドメイン許可を再検証 → users 行の紐付け/作成 + 身分スナップショット(`avatar_url` / `provider` / `provider_subject`)の保管 → nonce 消費 + `approved_by` 記録)。
4. 依頼者側は `/api/me` を polling(2.5秒)し、`authorized: true` になると自動で `/scan` へ遷移する
   (ミドルウェアの `auth-state` 缓存を更新してから遷移するので缓存の旧判定で戻されない)。

安全面の設計:
- QRに uid / email を直接載せない。nonce は依頼者自身のセッションでしか作れず、
  撮影したQRは有効期限切れ・消費済み・再生成で無効になる(replay・無承認の許可防止)。
- 承認は preview→確認→approve の二段階。スキャンした人は**誰を許可するか**を email で確認してから承認する。
- 承認者も依頼者と同じ条件(検証済み email、`user_email_domains` のドメイン制限)が適用される。
  QR経路がドメイン制限のバイパスにならない。
- 再生成で古いQRは無効化(依頼は1人1行)。消費済み/期限切れ/登録済みは固定文言で idempotent に扱う。
- コード照会用のQR(チケットの値)とは namespace が別(`hinotike-registration:` 接頭辞)。
  `/scan` で登録QRをスキャンすると「利用者登録用のQRです」の案内が出て記録しない(端末ミラーには見つからないだけ)。`/register` でチケットのコードを送ると 400。
- ドメイン制限(任意): `user_email_domains` に行がある場合はそのドメインのみ紐付け許可。0 行 = 制限なし。
- スナップショット(0010)は**紐付けの瞬間**に埋める(`link_my_user` は `auth_user_id is null` の行だけ更新)。
  0010 適用**前にすでに紐付け済み**だった行は自動では埋まらないので、1回だけ backfill を実行する:
  ```sql
  update public.users u
     set avatar_url = coalesce(u.avatar_url, au.raw_user_meta_data ->> 'picture'),
         provider = coalesce(u.provider, au.raw_app_meta_data ->> 'provider'),
         provider_subject = coalesce(u.provider_subject, au.raw_user_meta_data ->> 'sub')
  from auth.users au
  where au.id = u.auth_user_id and u.avatar_url is null and u.provider is null;
  ```
  (Google の sub は `raw_user_meta_data ->> 'sub' / 'provider_id'` にある — 関数も同じ場所を読む。
  本番では 0010 適用前に紐付け済みだった行(管理者行)に 2026-11-28 にこの 1回 backfill を実行済み)

### C. リボーク(ログイン権の無効化。0012)
`can_purge` の利用者が **`/revoke` 画面**(管理 dropdown に表示される)から他の利用者のログイン権を無効化できる。
行を「消す」のではなく `users.revoked_at` / `revoked_by` を立てる **soft revoke** にする:
- RLS と guard の共通根 `is_registered_user()` が revoked 行を除外 → 全画面・APIが即座に拒否され、
  その利用者は `/unauthorized`(許可依頼の案内)になる。解除(restore)も同じ画面から。
- users 行と登録時の身分スナップショットが残るので「誰だったか」が監査として読める(0010):
  `name` / `email`(登録時の表示名と検証済み email)、`avatar_url`(Google プロフィール画像)、
  `provider` / `provider_subject`(Google の sub は email 変更でも安定なので Workspace のユーザと照合できる)。
- 自分のリボークは `forbidden_self` で拒否(唯一のスーパーユーザのセルフロックアウト防止)。
- リボーク後に `link_my_user()` で自動復活しない。再許可は QR 承認(人間の承認。revoked 行を un-revoke する)
  またはスーパーユーザの restore のみ。
- auth ユーザごと消したい(_hard delete_)場合は従来どおりダッシュボードから auth ユーザを削除(cascade で users 行も消える)。
  記録を残したいなら削除前に当該行の email / name / provider_subject を控えておく。

### D. 端末データの消去指示(0011、設計: `docs/purge-design.md`)
コントロールパネルの代わりに**Supabase DB が中央**。指示はデータセット単位で、`sync_sources.purge_epoch`(単調カウンタ)を +1 する:
1. `can_purge` の利用者(`/purge` 画面。管理 dropdown に表示される)が「イベント終了 → 端末コピーを消去」を押す
   → RPC `issue_dataset_purge(source_id)`(can_purge ガード)→ epoch +1 + 監査行 `purge_events`(select/insert のみ = 不変)。
2. 端末は取り込み時の epoch をメタ(`OfflineMeta.purgeEpoch`。`/api/import` の応答から)に持つ。
   次回通信(`/scan`・`/items` の mount、`/api/scan-flush`・`/api/scan-offline-flush` のあと)で
   `GET /api/purge-state` の現在 epoch と比較し、**自分より新しければそのデータセットのミラーを捨てる**
   (`app/composables/useDevicePurge.ts` → `offlineStore.offlinePurgeSource`: items 行・メタ・その source のキュー氏名・SW 缓存。ためた記録は code/modeId/at として残る)。
3. epoch は単調増加なので指示の読み取りは idempotent・replay 安全。再取り込みは現在 epoch を写すので
   イベント終了後の再取り込み(= 新しいイベント)は消されない。

限界: ブラウザの IndexedDB はサーバーから強制削除できない — 適用は「端末が次回オンラインになったとき」。
永久オフライン・改変されたクライアントには届かない(緩和: ミラーの uid 紐付け・ログアウト時 purge・将来 TTL 自動消去案)。

## セットアップ

1. `npm install`
2. `.env.example` をコピーして `.env` を作り、値を設定:
   - `NUXT_PUBLIC_SUPABASE_URL` / `NUXT_PUBLIC_SUPABASE_KEY`(sb_publishable_...)
   - `NUXT_PUBLIC_APP_URL`(本番の公開 baseUrl。tunnel 等を使う場合)
   - 開発ホスト許可は `DEV_ALLOWED_HOSTS` / `NUXT_VITE_ALLOWED_HOST`(nuxt.config にホストをハードコードしない)
   - アプリサーバーは Secret key を使わない(データ本体のテーブルは撤去済み — 取り込み定義 `sync_sources` と記録 `scan_modes`/`scan_events` は RLS の `is_registered_user()` で許可する。Secret key は CLI のシート dump / 定義の読み取りだけ。高権限なので Worker に置かない)
3. Supabase 側:
   - `supabase/migrations/` の 0001 → 0002 → 0003 → 0004 → 0005 → 0006 → 0007 → 0008 → 0009 → 0010 → 0011 → 0012 を SQL Editor でこの順に実行(users / ドメイン表 / RLS と関数 + 許可依頼の依頼テーブルと RPC + スキャンの記録モード `scan_modes`(シード2モード)と証跡 `scan_events`(select/insert のみ)+ 取り込み定義 `sync_sources`(複数行・シード行)+ 記録モードのデータセット紐づけ(`scan_modes.source_id` / `scan_events.source_id`)+ **レガシーの drop**(データ本体のテーブルと旧の同期設定の singleton 行。0003〜0005 のファイルは履歴整合のため残す)+ **身分スナップショット**(users の `avatar_url` / `provider` / `provider_subject` と link/preview/approve 関数の更新)+ **端末データの消去指示**(users の `can_purge`・`sync_sources.purge_epoch`・監査 `purge_events`・RPC `issue_dataset_purge`)+ **ログイン権のリボーク**(users の `revoked_at` / `revoked_by` と `is_registered_user()` の revoked 除外・link/preview/approve の revoked 扱い・RPC `list_users` / `revoke_user` / `restore_user`)。関数が RLS ポリシーより先に作成される順になっている
     - 旧スキーマからの移行は `supabase/migrations/0009_drop_legacy.sql` がデータ本体のテーブルと旧の同期設定のテーブルを drop する(旧データの復元はしない — シートが唯一の正なので、データは取り込みで端末に置く)
   - Authentication → Third-party providers → Google を有効化
   - Authentication → URL Configuration:
     - Site URL: `<site-url>`
     - Redirect URLs: `<site-url>/api/auth-callback` を**アクセスするホスト全部**で登録
       例: `http://localhost:3000/api/auth-callback`,
       `https://your-tunnel-host.example.com/api/auth-callback`
     - 未登録ホストの redirectTo は Site URL ルートに `?code=` を付けてフォールバックされる
       (server/middleware/oauth-root-callback.ts が `/api/auth-callback` に救済するが、
       PKCE verifier はオリジンの cookie にあるため別オリジンでは交換できない → 必ず登録)
   - 利用許可ユーザの email を `users` に事前登録(ダッシュボード or Secret key)。
     **少なくとも1人**は必ずこの経路で登録しておく(QRによる許可運用には許可済みの利用者が必要)
 4. データセット(スプレッドシート)の定義(UI から発動 / `/sync`。設計: `docs/datasets.md`):
    - 取り込み定義は DB の `public.sync_sources`(**複数行**、1行 = 1データセット。マイグレーション 0007/0008)が正。
      `/sync` 画面でスプレッドシート ID(**シートのリンクを貼れば ID を取り出します**。
      `…/spreadsheets/d/<id>/edit#gid=…` の URL をそのまま貼れるので、ID 部分を選択して転記しなくてよい。
      ID そのものも通る。リンクの `#gid=` はタブの内部 ID でワークシート名にならないため、タブ指定は
      ワークシート名の欄で行う)・ワークシート・code カラム・取り込みカラム(空 = 全カラム)・除外・
      行フィルタ(有効レコードを表すカラム名 + 許容値のリスト。リスト空 = そのカラムの値が非空なら有効。カラム名空 = フィルタなし)・rename を編集し、
      「保存」→ そのデータセットの「プレビュー」→「このデータを端末に取り込み」の順で実行する
      (旧の同期設定の singleton 行とデータ本体テーブルへの upsert は撤去した — シートが唯一の正、データ本体は端末の IndexedDB)
    - シート読み取りは Worker 側で行う(googleapis 不使用): サービスアカウント鍵から JWT(RS256)を自前署名し
      oauth2 の jwt-bearer grant で access token を取り、Sheets REST API(v4)を fetch で読む
      (`server/utils/googleSheets.ts`。署名は Web Crypto を優先する — workerd の `crypto.subtle.importKey` は
      `RSASSA-PKCS1-v1_5` に `hash` が必須で、無いと pkcs8 import が失敗して node:crypto 側へ落ちていた(workerd 実測:
      `Missing field "hash" in "algorithm"`)。今は `{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }` を渡すので
      Worker 上で Web Crypto が直接動く。node:crypto はフォールバックとして残す)
    - 備考編集は同じ鍵で `values.update` を叩く(`server/utils/googleSheets.ts` の `updateCellValue`。
      jwt-bearer の scope を `spreadsheets`(編集)に切り替えて取得する)。読み取りは `spreadsheets.readonly` のまま。
      サービスアカウントの email を対象スプレッドシートに**編集者以上の権限**で共有していないと書き込みは 403 になる
    - 鍵は Worker の secret `GOOGLE_SERVICE_ACCOUNT_JSON`(鍵 JSON の文字列)に置く。本番の Worker は
      Supabase の Secret key を持たない(DB は定義・記録モード・証跡だけ)
    - **env の名前を2系統に分けた**(旧形の混同が dev の不具合の原因):
      - `GOOGLE_SERVICE_ACCOUNT_JSON` = 鍵 **JSON の文字列**(本番の secret / `.dev.vars`)
      - `GOOGLE_SERVICE_ACCOUNT_JSON_PATH` = 鍵ファイルの **パス**(ローカル dev・CLI。`scripts/service-account.json`)
      `.env` / `.env.development` にパスを `GOOGLE_SERVICE_ACCOUNT_JSON` として置いていた旧形は、`npm run dev` が
      `.env.development` を process.env に写すため「鍵の文字列」と誤読されて `JSON.parse` が失敗し、
      `__env__` の実鍵を読む前に「鍵なし」→ シートの読み書きが全部 400 になっていた。
      現在は `readServiceAccountKey()` が **Workers env(`globalThis.__env__`) → process.env の順に「鍵として読める候補」**
      を探すので dev は `.dev.vars` の実鍵を使い、JSON が無いときは `GOOGLE_SERVICE_ACCOUNT_JSON_PATH`(または JSON
      ではない値)を fs から読む(dev/node のみ。Workers にはファイルシステムが無いので失敗すれば null)。
      env ファイルはパスを `GOOGLE_SERVICE_ACCOUNT_JSON_PATH` に置いた。単体: `test/unit/google-credentials.test.ts`
    - 開発中に Worker(`wrangler dev`)でシート操作を試すなら `.dev.vars` に同じ鍵 JSON を置く(コミットしない)
    - `.dev.vars` の**値は1行に compact JSON で書く**( dotenv 形式なので Google の鍵ファイルを
      pretty-print のまま13行で展開すると1行目(`{`)だけ値として読まれ、`parseServiceAccountJson()` が
      失敗して「鍵なし」→ 400 になる)。生成は:
      `printf 'GOOGLE_SERVICE_ACCOUNT_JSON=%s\n' "$(node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync("scripts/service-account.json","utf8")))'))" > .dev.vars`
      ファイル名は `.dev.vars`(`.dev.vers` は wrangler が見えない上、gitignore の対象外なので鍵がコミットされる)。
      `npm run dev` も nitro の cloudflare dev plugin が `getPlatformProxy()` を走るため `.dev.vars` を
      `globalThis.__env__` に写す(起動ログに `Using secrets defined in .dev.vars` が出る)。
      `.dev.vars` を置かない dev でも `GOOGLE_SERVICE_ACCOUNT_JSON_PATH`(`.env.development` にある)から鍵を読むので、
      列作成・書き込みまでそのまま検証できる(旧: 鍵 JSON を env に直接渡す `GOOGLE_SERVICE_ACCOUNT_JSON="$(cat …)" npm run dev` が必要だった)

    - 手動/CLI のシート確認(Worker を起動せずに取り込み結果を見る): `npm run sheets:preview`(tsx → `scripts/import-sheets.ts`)。
      **Supabase にデータは書かない**(シートが唯一の正で、行は端末に置く)。定義は `public.sync_sources` が正で、
      行が無い/ID が空なら env の `GOOGLE_SPREADSHEET_ID`(ID かシートのリンクのどちらでも読める)を使う。
      鍵は `GOOGLE_SERVICE_ACCOUNT_JSON_PATH`(パス)か
      JSON 文字列の `GOOGLE_SERVICE_ACCOUNT_JSON`。`npm run sheets:preview:local` は `.env.development` が指す
      ローカル Supabase の定義を読む(`npm run sheets:dump -- --env <file> --source <id> --out <path>` で行を JSON に書く)。
      CLI は取り込み**しない**(シートを dump するだけ。旧「シート → データ本体テーブルの upsert」経路は撤去済み)
    - 注意: `npm run dev` は `.env.development`(ローカル Supabase)を読むため、dev で見えるデータは**その DB の
      定義が指すシート**になる(本番のシートをローカル dev から書き換えないこと)
5. `npm run dev` → http://localhost:3000
6. `npm test` — 単体テスト(`isSafeLocalPath` / エラーコード / 登録QRのコード検証)。ローカル Supabase が起動していれば `npm run test:local` で登録→紐付け→照会フローと QR許可フロー(依頼作成→preview→approve→consumed・再利用拒否)の統合テストが実際に実行される(env がない場合は自動スキップ)。dev サーバが動いていれば `node scripts/verify-registration-flow.mjs` で API 一式の実挙動検証もできる(devログイン使用)

## 本番デプロイ(Cloudflare Workers + GitHub Actions)

このアプリは Cloudflare Workers 単独で動く(仮想マシン/Node サーバー不要)。nitro の preset を
`cloudflare-module` にして、`.output/server/index.mjs`(fetch ハンドラ)と `.output/public`(静的資産+SW)を
Workers + Assets としてデプロイする。`nodejs_compat` を有効にする(同期の JWT 署名が `node:crypto` に
フォールバックする経路を持つため)。

- ビルド+デプロイ: `npm run deploy:cf`(`nuxt build` → `npx wrangler deploy`)。 Workers の設定はルートの `wrangler.jsonc`
  (worker 名 `hinotike`、main=`.output/server/index.mjs`、assets=`.output/public`、`compatibility_date` 2026-11-01 + `nodejs_compat`、
  `vars` に `NUXT_PUBLIC_APP_URL`)。ローカルで Workers の挙動を見るなら `npm run preview:cf`(`.dev.vars` を読む)。
- 公開値はビルド時に焼き込む(`NUXT_PUBLIC_SUPABASE_URL` / `NUXT_PUBLIC_SUPABASE_KEY` は publishable key なので公開してよい)。
  `NUXT_PUBLIC_APP_URL` は `wrangler.jsonc` の vars で設定し、変更は `wrangler v1` の再デプロイで反映する。
- シークレット(リポジトリに置かない): Workers の Secret `GOOGLE_SERVICE_ACCOUNT_JSON`(鍵 JSON の文字列)。
  初回は Cloudflare ダッシュボード → Workers & Pages → `hinotike` → Settings → Secrets → Add secret に貼る
  (または `npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON`)。再デプロイでも残る。
  改行が `\n` エスケープのまま渡っても `server/utils/googleSheets.ts` の `normalizePrivateKey` が実改行に戻す。
- GitHub Actions(`.github/workflows/deploy.yml`): main の push → `npm ci` → `npm test` → `npm run typecheck` →
  (必須変数が空ならビルド前に失敗するガード)→ `npm run build` → `npx wrangler deploy`。
  リポジトリ側で設定する値(Settings → Secrets and variables → Actions):
  - vars: `NUXT_PUBLIC_SUPABASE_URL`(例 `https://<project-ref>.supabase.co`)、`NUXT_PUBLIC_APP_URL`(本番ホスト)
  - secrets: `NUXT_PUBLIC_SUPABASE_KEY`(publishable key で可)、`CF_API_TOKEN`(Workers を deploy できる権限の token)、`CF_ACCOUNT_ID`
  Actions から `wrangler secret put` はしない(鍵 JSON を Actions に載せないため)。
- **定例のデプロイ(毎回手順を探さないための固定手順)**: 本番デプロイは `main` への push で Actions が走るので、必要な操作は「commit → push → 確認」の3つだけ。ローカルで `npm run deploy:cf` は実行しない(ローカルの wrangler ログインは期限切れになる上、CI が同じ commit をビルドして deploy 済みなので二重になる)。確認は `npm run deploy:status`(`scripts/deploy-status.mjs`: HEAD の SHA と `deploy.yml` のジョブを照合し、本番の `/api/health` を叩いて `OK(HEAD <sha> が本番に反映済み)` を出す)。ジョブが走っている間は `npm run deploy:status --wait` で待つ。ジョブが失敗したときは `gh run list --workflow=deploy.yml --limit 3` → `gh run view <id> --log`(ログが取れない環境では run の URL を開く)。DB のマイグレーション差分は `npx supabase migration list --remote=gfcqidgvrtxxosthulna` で確認し、差分があれば `npx supabase db push --remote=gfcqidgvrtxxosthulna --yes`(履歴のズレは `npx supabase migration repair 0001..0005 --status applied --remote=gfcqidgvrtxxosthulna --yes` で揃える)。Workers の Secret(`GOOGLE_SERVICE_ACCOUNT_JSON`)とデータセット定義(`sync_sources` の行)はダッシュボード側なのでこのスクリプトは確認しない(必要なら `npx wrangler login` → `npx wrangler secret list`)。
- 配信ドメイン: 本番ホストは `https://hinotike.hinogakuenpta.org`。Cloudflare ダッシュボードの Workers →
  `hinotike` → Settings → Custom domains に追加する(DNS レコードは自動作成される)。
  同じホストを `wrangler.jsonc` の `vars.NUXT_PUBLIC_APP_URL` と GitHub の vars `NUXT_PUBLIC_APP_URL` に書く。
- Supabase の URL Configuration は本番ホストで登録する: Site URL `https://hinotike.hinogakuenpta.org`、
  Redirect URLs `https://hinotike.hinogakuenpta.org/api/auth-callback`(Google OAuth 側でも同じホストを
  Authorized origins に含める)。未登録ホストからの認証は完結しない(PKCE verifier はオリジンの cookie にある)。
- カメラ(PWA / `getUserMedia`)は HTTPS 必須 → Cloudflare の自動 TLS で満たされる。

## ローカル Supabase での開発・検証(Docker が使える環境)

```bash
npm run supabase:start   # 初回はイメージ取得。API http://127.0.0.1:54321 / Studio http://127.0.0.1:54323 / Mailpit(メール) http://127.0.0.1:54324
npm run supabase:reset   # マイグレーション変更後にローカル DB を再作成(supabase/migrations/*.sql を適用)
npm run supabase:stop
```

- `npm run dev` は `nuxt dev --dotenv .env.development` でローカル Supabase の dev デフォルトキーを読み、本番用の `.env` は dev では使わない(hosted Supabase の認証テストをしたいときは shell の env 変数で上書きできる)。
- スキーマは start/reset で `supabase/migrations/*.sql`(0001→…→0009 の順)が自動適用される。ホスト版には同じファイルを Dashboard の SQL Editor で流す(`supabase/schema.sql` は作らない)。hosted への `db push` は `npx supabase db push --remote=<project-ref>` で、**Supabase の access token(SUPABASE_ACCESS_TOKEN)が必要**。hosted の SQL Editor は token を使わず同じ SQL をそのまま実行できる
  hosted への `db push` は `npx supabase db push --remote=<project-ref>` で、**Supabase の access token(scoped: database_write)か DB のパスワード(`--password`)が必要**(service_role key では DB に繋がらない)。まず `--dry-run` で適用されるマイグレーションを確認する。
- 統合テスト: `npm run test:local`(email 事前登録 → 初回ログインの `link_my_user()` 自動紐付け → `is_registered_user()` / ドメイン制限 / **取り込み定義 `sync_sources` の RLS** を確認。旧「データ本体テーブルの閲覧・キー絞り込み」のテストは撤去した(テーブルが無い)。QR許可フロー(`registration_requests` の作成→preview→approve→consumed・再利用拒否)もローカル Supabase で実行する。中央消去指示フロー(`issue_dataset_purge` の can_purge ガード → epoch +1 → 監査 `purge_events` の RLS)も実行する。リボークフロー(`list_users`/`revoke_user`/`restore_user` の can_purge ガード → `is_registered_user()` false → 自分のリボーク拒否 → restore → QR承認での再許可(un-revoke))も実行する。env がなければ自動スキップ
- **ローカルでは Google OAuth は使えない**(ローカル gotrue はサードパーティプロバイダ非対応)。UI 検証は dev 限定のパスワードログインで行う:
  ```bash
  npm run supabase:dev-user          # 許可側テストユーザ(users 事前登録行あり)→ dev ログインで /scan に直达
  node scripts/create-dev-user.mjs newcomer@example.com dev-password-2026 --no-registration
                                     # 依頼側(新利用者)テストユーザ: auth ユザのみ → dev ログインで /unauthorized に誘導
  npm run dev                        # → /login の「dev ログイン」フォーム → セッション cookie が張られ /scan・/result が閲覧できる
  ```
  QR許可フローの UI 検証は**別 cookie jar の2ウィンドウ**(通常ウィンドウ=許可者 / シークレットウィンドウ=依頼者)で行う:
  依頼者ウィンドウの /unauthorized の「許可を求める」で QR 表示 → 許可者ウィンドウの /register でカメラ読み(別画面の QR を Webcam で写す)→ email 確認 → 許可 → 依頼者側は polling で自動 /scan 遷移。
  API 一式の実挙動確認は `node scripts/verify-registration-flow.mjs`(dev サーバ + ローカル Supabase が必要)。
  bottom navigation の項目・アクティブ表示・コンテンツとの重なりは `node scripts/verify-bottom-nav.mjs` をヘッドレス Chrome で確認する(未認証 / 許可済み / 未登録の3状態。未登録テストユーザがないときはそのシナリオはスキップされる)。
  `/items` のスクロール追記・インクリメンタル検索・行の code リンク・nav との重なり、絞り込み欄の折りたたみ(年・組・備考・項目のトグル3個が1行に並び、閉じた時の条件領域の縦を増やさない)、年×組マトリクスの件数とマス選択、備考/項目の「あり+なし」の網羅性(全件=あり+なし)、項目の再押で解除・備考/年/組との AND、`filters=` が URL に載ること、行を開いても絞り込み状態が復元されること(行タップとブラウザ戻るの両方)、取り込み済みの端末で**端末ミラーから**一覧が埋まること(`offlineItemsQuery` / `offlineFacets` / `datasetKeys` が読み、氏名・年・組が実際に出る)は `node scripts/verify-items-page.mjs` でヘッドレス Chrome 確認(dev サーバ + ローカル Supabase。取り込みは `/scan` の「このデータを端末に取り込む」で先に済ませる。**撤去した通信照会 endpoint を一度も呼んでいないことを断言する**(該当リクエストが 0件であること)
  スキャンの記録(連続モードで3件のQRを順に流すと氏名が待機列に並び、同じQRの窓内再読は積み上がらない)は `node scripts/verify-scan-record.mjs` で確認する(dev サーバ + ローカル Supabase + `sync_sources` のシート設定 + シートの鍵が必要。鍵は `.dev.vars`(Worker の env に写る)か `.env.development` の `GOOGLE_SERVICE_ACCOUNT_JSON_PATH`(パス → fs から読む)で読めること。取り込み済みの端末でスキャンするのでシートの行が端末ミラーにあり(`GET /api/import` の分页)。既定はシートへ書かない。`VERIFY_SCAN_FLUSH=1` で「書き込みを確定」→ `/records` の履歴まで確認するが、設定されたシートに `配布済` / `配布日時` を書くので dev シートに対してだけ実行すること)
  dev フォームと `/api/auth/dev-login` は本番ビルドでは無効(NODE_ENV=production で 404、UI 非表示)。hosted Supabase を指す dev(`npm run dev:tunnel`)でも無効になる(dev ユーザはローカルにしか存在しないため)。
- メール確認リンクの確認は Mailpit (http://127.0.0.1:54324)。

## スマホ(Android / iOS)

- カメラは HTTPS 必須。本番は HTTPS で配信するか、開発中は ngrok/Cloudflare tunnel 等経由。
  (localhost はブラウザが安全とみなすため PC ではカメラ可、スマホからは HTTPS が必要)
- `/scan` のカメラは「スキャン開始」ボタンを押して起動する(`getUserMedia` はユーザー操作が必要。画面に着いたときは自動で開始しようとする)。照会結果(`/result`)から「スキャンに戻る」で戻ったら再マウントして自動再開する(「スキャン停止」で止めた場合は再開しない)。ヘッドレス Chrome(fake device)での起動検証は `node scripts/verify-camera.mjs`、戻り後の自動再開は `node scripts/verify-scan-return.mjs`。
- iOS Safari: `playsinline` の video でカメラ連続読み取りに対応(zxing)。
- 背面カメラ優先: `facingMode` は zxing のデフォルトデバイス選択。必要なら QrScanner を調整。

### Cloudflare tunnel で `desktop1.sakurastyle.jp` として開発する

Supabase はブラウザから直接見に行かない(認証・照会すべてサーバー側)ため、**Supabase 自体を tunnel に載せる必要はない**。tunnel が付ける `X-Forwarded-Host` / `X-Forwarded-Proto` から公開 origin を導くので、リダイレクトと OAuth の `redirect_to` はトンネルのホスト名で正しい URL になる(優先順: 設定した `appUrl` → 隧道ヘッダー → リクエストの Host)。2モードどちらでも Supabase が正しく動く:

- **ローカル Supabase + dev パスワードログイン**(UI・カメラ検証用): 通常どおり `npm run dev` + tunnel を dev サーバー(port 3000)へ。「dev ログイン」フォームが出る(`.env.development` の `DEV_ALLOWED_HOSTS` に desktop1 を許可済み)。ローカル gotrue は Google プロバイダ非対応なので Google ボタンは完結しない。
- **hosted Supabase + Google 認証の実検証**: `npm run dev:tunnel`(`.env` の hosted キーを使い、`NUXT_PUBLIC_APP_URL`/`DEV_ALLOWED_HOSTS` を desktop1 に固定)。dev フォームは非表示、`/api/auth/dev-login` は 404。ダッシュボードの Redirect URLs に `https://desktop1.sakurastyle.jp/api/auth-callback` を登録しておくこと。

ローカル Supabase を tunnel に載せるのは避ける(ローカルスタックは dev の共用キーで運用されており、公開するとkeyが漏れる)。

## PWA

モジュールは `@vite-pwa/nuxt`(vite-plugin-pwa ベース、generateSW)。方針は「インストール可能 + アプリシェルキャッシュのみ」。

- **manifest**(`nuxt.config.ts` の `pwa`): name/short_name `Hinotike`、`theme_color`/`background_color` はテーマと同じ `#0f172a`、`display: standalone`、`start_url`/`scope` は `/`。
- **head注入**: `<link rel="manifest">` は `app/app.vue` の `<VitePwaManifest />`(SSR head に出る)。favicon(`public/favicon.svg`、文字なしのQRマーク)と apple-touch-icon は `app.head.link`(Nuxt4に `app.favicon` は無い)。
- **アイコン**: `public/icons/*.png`(192/512、maskable 含む)。元SVGは `docs/icon-drafts/icon-512.svg` / `icon-maskable-512.svg`(案Aのスキャン枠+QRを横帯の上下に配置し、中央に「ひのチケ」を横帯として通す)。再生成は `npm run icons`(`scripts/render-icons.mjs`、chromium でSVG→PNG)。maskable版は全面背景+safe zone(中央80%)にコンテンツを収める。
- **オフライン**: precache はビルド静的資産+manifest(JS チャンクを含むので SPA 遷移の画面はオフラインでも開ける)。ページ HTML は `/` と `/scan` と `/items` を `workbox.runtimeCaching` の NetworkFirst(`hinotike-pages`、通信が戻れば fresh な SSR、通信失敗時は cache を返す。SSR ページなので network-first でないと古い他人の HTML を固定で返してしまう)。`workbox.navigateFallback: null` — fallback ページの route はしない(それ以外のページはオフライン時は素直に通信エラー)。API(`/api/*`)と Supabase はキャッシュしない(認証付き動的データ。オフラインで使うデータは `/scan` の「オフラインモード準備」で IndexedDB にダウンロードする — 上の「オフラインモード」節)。
- **SW登録**: モジュールの autoRegister(vite-plugin-pwa の `virtual:registerSW` が client に注入される)。`registerType: autoUpdate` → skipWaiting+clientsClaim。dev では SW 無効(モジュール既定)。
- インストールには HTTPS 配信が必要(localhost は例外扱い)。Android は manifest の maskable icon、iOS は apple-touch-icon でホーム画面アイコンが決まる。

## 必要に応じた調整

- シートのカラムを画面の固定列として出したい場合: 取り込み定義(`sync_sources` の include_columns / rename)でキー名を決め、表示は `app/components/ItemRow.vue` の `payloadValue(payload, key)` で出す。DB にデータ本体は無いのでマイグレーション側の変更は不要(端末ミラーの `payload` が表示の元)。絞り込みのキー名も `datasetKeys`(取り込み時の定義スナップショット + 実データの payload)から出る。
- 一覧の表示列を増やしたい場合: 画面の「行に表示する項目」で選ぶだけで済む(コード変更不要。`app/components/ItemRow.vue` が `extraKeys` のキーの値を `.item-extras` に出す。表示キーの選択は URL の `?showKeys=` と localStorage の両方で復元する)。常に固定で列として出したいなら `app/components/ItemRow.vue` に `payloadValue(payload, key)` を追加する(一覧は端末ミラーを読むので通信側の変更は無い)。
- users の登録をスプレッドシートから行いたい場合: users 用の同期処理を追加(email 事前登録方式と相性好)。
