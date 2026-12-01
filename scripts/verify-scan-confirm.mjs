// `/scan` の「確認モード(氏名を確認してから記録)」を実測する検証。
// チェックイン(confirm_before_record=true)で 1件のQRを流し、pending card の氏名 → 「記録」ボタン →
// その場で flush されてシートに書かれる(= payload の済/未が済になる)までを確認する。
//
//   node scripts/verify-scan-confirm.mjs [baseUrl]
//
// 注意: 確認モードは記録ボタンで即 flush するので、**設定されたスプレッドシートに 来場済 / 来場日時 を書く**。
// ローカルの dev シート(scripts/service-account.json が指す ID)に対してだけ実行すること。
// 記録後の状態は /api/import でシートを読むので、列がシートに存在する必要がある(`/scan-settings` で列を追加する)。
// 390x640 に落としてから流れを確認カードのレイアウトも見る: 確認カードはカメラ枠の内側下部に
// 被せるので、枠の中に収まり bottom-nav 上に見え、ボタンが押せることまで断言している。
import { chromium } from 'playwright-core'
import pkg from '@zxing/library'

const { QRCodeWriter, BarcodeFormat } = pkg

const base = process.argv[2] ?? 'http://127.0.0.1:3000'
// 測り行は**端末ミラーから選ぶ**(スキャンの照合はミラーだけが見る。固定の code/氏名は
// シートの行が変わると確認カードが出なくなる)。取り込み後に `来場済` が空の行を選ぶ。
let CODE = '1018'
let NAME = '田中桔平'

function matrixData(text) {
  const m = new QRCodeWriter().encode(text, BarcodeFormat.QR_CODE, 100, 100, new Map())
  const data = []
  for (let y = 0; y < m.getHeight(); y++) for (let x = 0; x < m.getWidth(); x++) data.push(m.get(x, y) ? 1 : 0)
  return data
}

// シートの行を /api/import の分页で読む(server の照会APIは撤去した。取り込み応答が唯一の sheet 読み)。
async function sheetRows(pg, maxPages = 10) {
  return pg.evaluate(async (pages) => {
    // import は sourceId 必須(どのデータセットの作業か決める)。ID が空の定義は避ける。
    const cfg = await (await fetch('/api/sync-config')).json()
    const sources = cfg.sources ?? []
    const source = sources.find((s) => s.enabled !== false && s.spreadsheetId) ?? sources[0]
    if (!source?.id) return []
    const rows = []
    let cursor = 0
    for (let i = 0; i < pages; i++) {
      const j = await (await fetch(`/api/import?sourceId=${source.id}&limit=200&cursor=${cursor}`)).json()
      rows.push(...(j.rows ?? []))
      if (!j.nextCursor) break
      cursor = Number(j.nextCursor)
    }
    return rows
  }, maxPages)
}

const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})
const page = await browser.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`console: ${m.text().slice(0, 140)}`)
})

/** 中央枠に1つのQRだけ描く(captureStream は作った canvas に紐付くので同じ canvas を再利用する)。 */
async function streamCode(text) {
  const data = matrixData(text)
  await page
    .evaluate((d) => {
      const video = document.querySelector('video')
      const w = video.videoWidth || 640
      const h = video.videoHeight || 480
      const side = Math.floor(Math.min(w, h) * 0.5)
      let canvas = window.__scanCanvas
      if (!canvas || canvas.width !== w || canvas.height !== h) {
        canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        window.__scanCanvas = canvas
        video.srcObject = canvas.captureStream(10)
        void video.play?.()?.catch?.(() => {})
      }
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, w, h)
      ctx.fillStyle = '#000'
      const m = Math.max(2, Math.floor(side / 100))
      const qrPx = 100 * m
      for (let y = 0; y < 100; y++) {
        for (let x = 0; x < 100; x++) {
          if (d[y * 100 + x]) ctx.fillRect(Math.floor((w - qrPx) / 2) + x * m, Math.floor((h - qrPx) / 2) + y * m, m, m)
        }
      }
    }, data)
    .catch(() => console.log(`streamCode(${text}) was interrupted by the page`))
}

// ページ側で評価する関数(Node の `page` は中で使えないので式をインラインにする)
const scanning = () =>
  () => [...document.querySelectorAll('.muted')].map((p) => p.textContent ?? '').join(' | ').includes('スキャン中')

const failures = []

/** 端末ミラー(items ストア)の行を読む(取り込み済みの実データ。スキャンの照合はこれだけ見る)。 */
async function mirrorRows() {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('hinotike-offline')
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction('items', 'readonly')
      const req = tx.objectStore('items').getAll()
      req.onsuccess = () => resolve(req.result ?? [])
      req.onerror = () => reject(tx.error)
    })
    db.close()
    return rows
  })
}

// /scan の取り込みボタンで端末ミラーを作る。**照合は端末ミラーだけ**なので、取り込まないと
// QRを読んでもマッチせず確認カードが出ない(実測: 新しいブラウザプロファイルだと「未取り込み」で
// 確認カードが一度も出ず FAIL していた)。
async function importMirror() {
  await page.getByRole('group', { name: '作業するデータセット' }).getByRole('button', { name: 'このデータを端末に取り込む' }).click()
  await page
    .waitForFunction(() => document.body.textContent?.includes('取り込み完了'), undefined, { timeout: 120000 })
    .catch(() => failures.push('取り込み完了の注記が出ない(ミラーが無いとスキャンできない)'))
}

try {
  await page.goto(`${base}/login`, { waitUntil: 'networkidle' })
  // dev は Vite の hydration が後着する。先に押すと click ハンドラが未接続で通信が起きない。
  await page.waitForTimeout(1200)
  await page.getByRole('button', { name: 'dev ログイン' }).click()
  await page.waitForFunction(() => location.pathname === '/scan', { timeout: 15000 })
  await page.waitForFunction(scanning, undefined, { timeout: 15000 })
  // 照合は端末ミラーだけなので、先にこの端末へ取り込む
  await importMirror()

  // まだ 来場済 が空の行を選ぶ(= 確認カードが出る行。すでに済の行は確認カードが出ない)
  const mirror = await mirrorRows()
  const target = mirror.find((r) => r && typeof r.code === 'string' && r.code && !String(r.payload?.来場済 ?? '').trim()) ?? null
  if (!target) failures.push('端末ミラーに 来場済 が空の行が無い(確認モードの測り行が無い)')
  CODE = String(target?.code ?? CODE)
  NAME = String(target?.payload?.氏名 ?? target?.name ?? '')
  console.log(`測り行: code=${CODE} 氏名=${NAME}`)

  // チェックイン(confirm_before_record=true)= 氏名を確認してから記録するモード
  await page.getByRole('button', { name: 'チェックイン' }).click()
  // モード選択でスキャナーを再マウントするので待ってから描く
  await page.waitForTimeout(1500)
  await page.waitForFunction(scanning, undefined, { timeout: 10000 })

  // スマホサイズに落としてから流す(確認カードが枠の内側下部に収まり、bottom-nav 上に
  // 見えることを実測するため。描画は video.videoWidth ベース so 表示サイズの影響なし)
  await page.setViewportSize({ width: 390, height: 640 })
  await page.waitForTimeout(300)

  await streamCode(CODE)
  await page
    .waitForFunction((n) => document.querySelector('.pending-card')?.textContent?.includes(n), NAME, { timeout: 15000 })
    .catch(() => failures.push('確認カードに氏名が現れない'))
  const pending = await page.textContent('.pending-card').catch(() => '')
  console.log(`確認カード: ${pending.replace(/\s+/g, ' ').slice(0, 180)}`)
  const buttons = await page.evaluate(() => [...document.querySelectorAll('.pending-card button')].map((b) => b.textContent?.trim()))
  console.log(`確認カードのボタン: ${JSON.stringify(buttons)}`)

  // 確認カードはカメラ枠の内側下部(QrScanner の overlay slot)に出る。枠の下に積むと
  // 390x640 でカードが bottom-nav に158px隠れてスクロールが必要だった(実測)ので、
  // 「枠の中 / nav の上 / ボタンが押せる」をここで固定する。
  // 「記録」は busy の間 disabledになる(disabled は hit-test されない)ので、有効化されてから測る
  await page.waitForFunction(() => {
    const b = document.querySelector('.pending-card button')
    return !!b && !b.disabled
  }, undefined, { timeout: 15000 }).catch(() => {})
  // スキャンの実際の位置(最上部)で測る(下にスクロールしたままだと画面外の座標を hit してしまう)
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(200)
  const fit = await page.evaluate(() => {
    const p = document.querySelector('.pending-card')?.getBoundingClientRect()
    const box = document.querySelector('.scan-box')?.getBoundingClientRect()
    const nav = document.querySelector('.bottom-nav')?.getBoundingClientRect()
    const btn = document.querySelector('.pending-card button')
    const r = btn?.getBoundingClientRect()
    const hit = r ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null
    return {
      insideCamera: !!(p && box && p.top >= box.top && p.bottom <= box.bottom + 1),
      aboveNav: !!(p && nav && p.bottom <= nav.top),
      recordHit: !!(btn && hit && btn.contains(hit)),
      btnInViewport: !!(r && r.top >= 0 && r.bottom <= window.innerHeight),
      hitTag: hit?.tagName ?? null,
      statusFirstMuted: document.querySelector('.muted')?.textContent?.includes('スキャン中') ?? false,
    }
  })
  console.log(`確認カードの収まり: ${JSON.stringify(fit)}`)
  if (!fit.insideCamera) failures.push('確認カードがカメラ枠の内側に出ていない(縦を積んでいる)')
  if (!fit.aboveNav) failures.push('確認カードが bottom-nav に隠れる(スクロールが必要)')
  if (!fit.recordHit) failures.push('確認カードの「記録」ボタンが別の要素に押されている')
  if (!fit.btnInViewport) failures.push('確認カードの「記録」が画面内に見えない(スクロールが必要)')
  if (!fit.statusFirstMuted) failures.push('画面上の最初の .muted がカメラの状態行でなくなっている')

  // 連続モードと違い、確認前に待機列へ勝手に積まない(誤読の安全弁)
  const sessionBefore = await page.textContent('.session-list').catch(() => '')
  if (sessionBefore.includes(NAME)) failures.push('確認モードが待機列に勝手に積んだ')

  await page.getByRole('button', { name: /^記録$/ }).click()
  // 取り込み済みの端末はローカル作業中なので、確認モードの「記録」は**端末にためる**だけ行う
  // (現行の運用)。シートへ書くのは「ためた記録を確定」(通信が戻っていればここで書ける)。
  await page
    .waitForFunction(() => document.body.textContent?.includes('氏名を確認して端末に記録しました'), undefined, { timeout: 20000 })
    .catch(() => failures.push('記録の注記(端末にためた)が出ない'))
  await page.getByRole('button', { name: /ためた記録を確定/ }).click()
  await page
    .waitForFunction(() => document.body.textContent?.includes('シートに書き込み'), undefined, { timeout: 30000 })
    .catch(() => failures.push('ためた記録の確定(flush)の注記が出ない'))
  console.log(`flush 注記: ${(await page.textContent('body').catch(() => '')).match(/\d+件をシートに書き込みました[^※]*/)?.[0] ?? ''}`)

  // 記録された状態を**シートから**読む(server の照合 API は撤去した)。シート索引は TTL キャッシュを
  // 通るので flush 直後の再読は古い値になり得る。新値が載るまで待つ。
  let check = { state: null, recordedAt: null }
  for (let i = 0; i < 9; i++) {
    const after = (await sheetRows(page)).find((r) => String(r.code) === CODE)
    check = { state: after?.payload?.['来場済'] ?? null, recordedAt: after?.payload?.['来場日時'] ?? null }
    if (check.state) break
    await page.waitForTimeout(10000)
  }
  console.log(`記録後の状態: ${JSON.stringify(check)}`)
  if (check.state !== '済') failures.push('記録後の状態が済にならない')
  if (!check.recordedAt) failures.push('記録日時が載らない')

  await page.goto(`${base}/records`, { waitUntil: 'networkidle' })
  const history = await page.textContent('body').catch(() => '')
  if (!history.includes(CODE)) failures.push(`/records に ${CODE} の履歴がない`)
  if (!history.includes('来場済')) failures.push('/records の履歴に 来場済 が表示されない')
  console.log(`/records: ${CODE} の履歴 ${history.includes(CODE) ? 'あり' : 'なし'} / 来場済の表示 ${history.includes('来場済') ? 'あり' : 'なし'}`)
} catch (e) {
  failures.push(`例外: ${e instanceof Error ? e.message : String(e)}`)
}
if (errors.length) failures.push(`画面エラー: ${errors.join(' | ')}`)
// dev サーバにサービスアカウント鍵が無いと check/flush が 400 になり、上の失敗は全部その副作用なので原因を先頭に書く。
  // 鍵は dev では `GOOGLE_SERVICE_ACCOUNT_JSON_PATH`(.env.development にある)から fs で読むか `.dev.vars` の
  //  JSON(`globalThis.__env__`)を使う(server/utils/googleSheets.ts の readServiceAccountKey)。
  //  ここが 400 になるのは「鍵ファイルも .dev.vars も無い」場合(scripts/service-account.json を置くか .dev.vars を作る)
  if ((await page.textContent('body').catch(() => '')).includes('GOOGLE_SERVICE_ACCOUNT_JSON')) {
    failures.unshift(
      'dev サーバに サービスアカウント鍵が無いので書き込みが 400 で落ちた(`GOOGLE_SERVICE_ACCOUNT_JSON_PATH` が指すファイル(scripts/service-account.json)か `.dev.vars` の鍵 JSON が必要です)',
    )
  }

  if (failures.length) {
  console.log(`FAIL: ${failures.join(' / ')}`)
  console.log(`画面=${(await page.textContent('body').catch(() => '')).slice(0, 200)}`)
}
console.log(`verdict: ${failures.length === 0 ? 'OK(氏名確認→記録→シート書き込みまで動作)' : 'FAIL'}`)
await browser.close()
process.exit(failures.length === 0 ? 0 : 1)
