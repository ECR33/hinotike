// 複数データセットのローカルコピーと切り替えを実測する(一時スクリプト。dev サーバ + ローカル Supabase + dev シート前提)。
// 1) /sync で既存のシートをもう1つのデータセット定義として複製して保存
// 2) 両方をこの端末に取り込む → items/メタが**2データセットぶん共存**することを確認
// 3) 「切り替えて作業」で active を変えても**ストレージが変わらない**(= シート読み直しなし)ことを確認
// 4) /items のミラー注記が作業中のデータセット名に追随することを確認
// 5) 「このコピーを削除」でそのコピーだけ消え、他が温存されることを確認
// 6) 後片付け: 複製した定義を削除(シートには一切書かない)
import { chromium } from 'playwright-core'

const base = process.argv[2] ?? 'http://localhost:3000'
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true })
const page = await browser.newPage()
const failures = []
const ok = (label, cond, extra = '') => {
  if (cond) console.log(`${label}: OK ${extra}`)
  else failures.push(`${label}${extra ? ` (${extra})` : ''}`)
}

const mirrorNote = async () => ((await page.textContent('body').catch(() => '') ?? '').match(/この端末のデータ\([^)]*\)/)?.[0] ?? '')

const storeCounts = async () => page.evaluate(async () => {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('hinotike-offline')
    req.onupgradeneeded = () => {
      for (const s of ['snapshot', 'items', 'queue']) {
        if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const count = (store) => new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly')
    const req = tx.objectStore(store).count()
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const snapshotKeys = await new Promise((resolve, reject) => {
    const tx = db.transaction('snapshot', 'readonly')
    const req = tx.objectStore('snapshot').getAllKeys()
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const items = await count('items')
  const snapshot = await count('snapshot')
  db.close()
  const metas = JSON.parse(localStorage.getItem('hinotike-offline-meta') ?? '[]')
  return {
    items,
    snapshot,
    snapshotKeys,
    metas: Array.isArray(metas) ? metas : [metas],
    active: localStorage.getItem('hinotike-active-source'),
  }
})

try {
  await page.goto(`${base}/login`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(1200) // dev は Vite の hydration が後着する
  await page.getByRole('button', { name: 'dev ログイン' }).click()
  await page.waitForFunction(() => location.pathname === '/scan', { timeout: 15000 })

  const cfg = await page.evaluate(async () => (await (await fetch('/api/sync-config')).json()))
  const sourceA = (cfg.sources ?? []).find((s) => s.enabled)
  if (!sourceA?.id || !sourceA.spreadsheetId) {
    failures.push('dev に有効なデータセット(シート ID 付き)が無い — 実行できません')
    throw new Error('no dev source')
  }

  await page.goto(`${base}/sync`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(800)
  const nameB = `multi-copy-B-${Date.now()}`

  // 新しいデータセットDraftを追加し、A と同じシートを別定義として保存する
  await page.getByRole('button', { name: '+ データセットを追加' }).click()
  await page.waitForTimeout(300)
  await page.locator('#dsName').fill(nameB)
  await page.locator('#spreadsheetId').fill(sourceA.spreadsheetId)
  await page.locator('#worksheet').fill(sourceA.worksheet ?? '')
  await page.locator('#codeColumn').fill(sourceA.codeColumn ?? 'ID')
  await page.locator('#includeColumns').fill((sourceA.includeColumns ?? []).join('\n'))
  await page.locator('#rename').fill(Object.entries(sourceA.rename ?? {}).map(([f, t]) => `${f} -> ${t}`).join('\n'))
  await page.getByRole('button', { name: '定義を保存' }).click()
  let cfg2 = null
  for (let i = 0; i < 20; i++) {
    cfg2 = await page.evaluate(async () => (await (await fetch('/api/sync-config')).json()))
    if ((cfg2.sources ?? []).some((s) => s.name === nameB)) break
    await page.waitForTimeout(500)
  }
  ok('2つ目のデータセット定義が作れる', (cfg2?.sources ?? []).some((s) => s.name === nameB && s.id != null), `id=${(cfg2?.sources ?? []).find((s) => s.name === nameB)?.id}`)
  const sourceB = (cfg2?.sources ?? []).find((s) => s.name === nameB)

  // データセットA を取り込み → B を選択して取り込み(両方のローカルコピーが共存する)
  const chip = (name) => page.getByRole('button', { name, exact: false }).first()
  await chip(sourceA.name).click()
  await page.getByRole('button', { name: 'このスマホに取り込む' }).click()
  await page
    .waitForFunction(() => document.body.textContent?.includes('取り込み完了'), undefined, { timeout: 60000 })
    .catch(() => failures.push('A の取り込み注記が出ない'))
  await chip(nameB).click()
  await page.getByRole('button', { name: 'このスマホに取り込む' }).click()
  await page
    .waitForFunction(() => document.body.textContent?.includes('取り込み完了'), undefined, { timeout: 60000 })
    .catch(() => failures.push('B の取り込み注記が出ない'))

  const afterBoth = await storeCounts()
  ok('メタはデータセット単位で2件(snapshot)', afterBoth.snapshot === 2 && afterBoth.snapshotKeys.length === 2, JSON.stringify(afterBoth.snapshotKeys))
  ok('localStorage のメタは配列で2件', afterBoth.metas.length === 2, afterBoth.metas.map((m) => m.sourceId).join(','))
  ok('items は2データセットぶん共存(同じ code でも sourceId|code で別行)', afterBoth.items === afterBoth.metas[0]?.itemCount + afterBoth.metas[1]?.itemCount, `items=${afterBoth.items}`)
  ok('取り込み直後の作業中はそのデータセット(B)', afterBoth.active === String(sourceB?.id), `active=${afterBoth.active}`)

  // 切り替え: A のローカルコピーへ(シートは読み直さない = ストレージの件数もキーも変化しない)
  await page.getByRole('button', { name: `切り替えて作業: ${sourceA.name}` }).click()
  await page.waitForTimeout(500)
  const afterSwitch = await storeCounts()
  ok('切り替えで active が A に変わる', afterSwitch.active === String(sourceA.id), `active=${afterSwitch.active}`)
  ok('切り替え後も両コピーが温存(読み直しなし)', afterSwitch.items === afterBoth.items && afterSwitch.snapshot === 2)
  ok('切り替え注記が出る', (await page.textContent('body') ?? '').includes('切り替えました'))

  await page.goto(`${base}/items`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(800)
  const itemsNote = await mirrorNote()
  ok('/items のミラー注記が作業中の A に追随', itemsNote.includes(`"${sourceA.name}"`), itemsNote.slice(0, 60))

  // B に戻す(/scan の chips でも切り替えできる)
  await page.goto(`${base}/scan`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(800)
  ok('/scan の chips に両方の ✓端末 が出る', (await page.textContent('body') ?? '').includes('✓端末'))
  await chip(nameB).click()
  await page.waitForTimeout(600)
  const backToB = await storeCounts()
  ok('chips 切り替えで active が B に戻る(温存のまま)', backToB.active === String(sourceB?.id) && backToB.items === afterBoth.items)
  await page.goto(`${base}/items`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(800)
  const noteB = await mirrorNote()
  ok('/items のミラー注記が B に追随', noteB.includes(`"${nameB}"`), noteB.slice(0, 60))

  // B のコピーだけ削除 → A のコピーは温存、作業中は A にフォールバック
  await page.goto(`${base}/sync`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(800)
  await page.getByRole('button', { name: `このコピーを削除: ${nameB}` }).click()
  await page.waitForTimeout(1000)
  const afterPurge = await storeCounts()
  ok('コピー削除でそのコピーだけ消える', afterPurge.snapshot === 1 && afterPurge.items === afterBoth.items - (afterBoth.metas.find((m) => m.sourceId === sourceB?.id)?.itemCount ?? 0), `snapshot=${afterPurge.snapshot} items=${afterPurge.items}`)
  ok('コピー削除でメタリストも1件', afterPurge.metas.length === 1 && afterPurge.metas[0]?.sourceId === sourceA.id)
  ok('作業中の選択が A にフォールバック', afterPurge.active === String(sourceA.id), `active=${afterPurge.active}`)

  // 後片付け: 複製した定義を削除して保存し直す(シートには書かない)
  await chip(nameB).click()
  await page.getByRole('button', { name: 'このデータセットを削除' }).click()
  await page.getByRole('button', { name: '保存' }).click()
  await page.waitForTimeout(1500)
  const cfg3 = await page.evaluate(async () => (await (await fetch('/api/sync-config')).json()))
  ok('複製した定義を削除(後片付け)', !(cfg3.sources ?? []).some((s) => s.name === nameB))

  console.log(`verdict: ${failures.length === 0 ? 'OK(複数ローカルコピー+切り替え+コピー削除)' : `FAIL (${failures.join(' / ')})`}`)
} catch (e) {
  console.error(`verdict: FAIL (${e instanceof Error ? e.message : String(e)})`)
} finally {
  await browser.close()
}

process.exit(failures.length === 0 ? 0 : 1)
