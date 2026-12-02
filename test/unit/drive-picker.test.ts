import { describe, expect, it } from 'vitest'
import {
  driveChildrenOf,
  driveEntrySection,
  driveFolderQuery,
  driveMyRootFolderQuery,
  driveMyRootSheetQuery,
  drivePathLabel,
  driveScanFolderQuery,
  driveScanSheetQuery,
  driveSheetQuery,
  isSafeDriveId,
  sanitizeDriveSearch,
  sheetAccessReasonOf,
  spreadsheetIdFrom,
} from '../../shared/utils/sync'

describe('sanitizeDriveSearch(Drive の検索語の正規化)', () => {
  it('クォート・バックスラッシュ・制御文字を空白に直し、複数空白を1つにまとめる', () => {
    // Drive の q は `'…'` のリテラルなので、クォートをそのまま渡すとクエリの閉じ位置が崩れる
    expect(sanitizeDriveSearch("フォーム's")).toBe('フォーム s')
    expect(sanitizeDriveSearch('a" or mimeType = "text')).toBe('a or mimeType = text')
    expect(sanitizeDriveSearch('  チケット   2026  ')).toBe('チケット 2026')
    expect(sanitizeDriveSearch('改行\n\t入り')).toBe('改行 入り')
  })

  it('上限で切り、非文字は空にする', () => {
    expect(sanitizeDriveSearch('あ'.repeat(100))).toHaveLength(60)
    expect(sanitizeDriveSearch(null)).toBe('')
    expect(sanitizeDriveSearch(undefined)).toBe('')
    expect(sanitizeDriveSearch('')).toBe('')
  })
})

describe('driveSheetQuery / driveFolderQuery(フォルダをたどる一覧の Drive クエリ)', () => {
  it('検索語が空はスプレッドシートすべて', () => {
    expect(driveSheetQuery('')).toBe("mimeType = 'application/vnd.google-apps.spreadsheet'")
    expect(driveSheetQuery('   ')).toBe("mimeType = 'application/vnd.google-apps.spreadsheet'")
  })

  it('フォルダ ID を渡すとそのフォルダの中だけ(`in parents`)', () => {
    expect(driveSheetQuery('', '1FolderId_ABCdef')).toBe(
      "mimeType = 'application/vnd.google-apps.spreadsheet' and '1FolderId_ABCdef' in parents",
    )
    expect(driveFolderQuery('', '1FolderId_ABCdef')).toBe(
      "mimeType = 'application/vnd.google-apps.folder' and '1FolderId_ABCdef' in parents",
    )
    expect(driveFolderQuery('チケット')).toBe(
      "mimeType = 'application/vnd.google-apps.folder' and name contains 'チケット'",
    )
  })

  // フォルダ ID は画面から来る値なので、`q` に載せる前に形を見る(不正な値は条件から落とす)
  it('フォルダ ID が不安全な値のときは全体の一覧になる(クエリに inject しない)', () => {
    expect(driveSheetQuery('', "x' or name contains 'y")).toBe("mimeType = 'application/vnd.google-apps.spreadsheet'")
    expect(driveSheetQuery('', '')).toBe("mimeType = 'application/vnd.google-apps.spreadsheet'")
    expect(driveSheetQuery('', null)).toBe("mimeType = 'application/vnd.google-apps.spreadsheet'")
    expect(isSafeDriveId('short')).toBe(false)
    expect(isSafeDriveId('1AbcDef-XYZ_1234567890')).toBe(true)
  })

  it('検索語は名前の部分一致にする(リテラルは1組だけ)', () => {
    expect(driveSheetQuery('チケット')).toBe(
      "mimeType = 'application/vnd.google-apps.spreadsheet' and name contains 'チケット'",
    )
    // injection 用のクォートは正規化で落ちるため、リテラルが閉じたままになる
    const q = driveSheetQuery("x' or name contains 'y")
    expect(q.match(/'/g)).toHaveLength(4)
    expect(q).toBe("mimeType = 'application/vnd.google-apps.spreadsheet' and name contains 'x or name contains y'")
  })

  it('フォルダ ID と検索語を同時に渡す(フォルダ内の絞り込み)', () => {
    expect(driveSheetQuery('チケット', '1FolderId_ABCdef')).toBe(
      "mimeType = 'application/vnd.google-apps.spreadsheet' and '1FolderId_ABCdef' in parents and name contains 'チケット'",
    )
  })
})

describe('drivePathLabel(候補行に出す場所)', () => {
  it('長いパスは末尾の2段だけ残す(最上位側の名前は共通なので情報価値がない)', () => {
    const path = '日野学園PTAドライブ / イベント管理 / 04.ひのまつり / 2026ひのまつり / チケット配布キット'
    expect(drivePathLabel(path)).toBe('…/2026ひのまつり/チケット配布キット')
    expect(drivePathLabel('イベント管理 / 04.ひのまつり')).toBe('イベント管理 / 04.ひのまつり')
    expect(drivePathLabel('親のみ')).toBe('親のみ')
    expect(drivePathLabel(null)).toBe('')
    expect(drivePathLabel('')).toBe('')
  })
})

describe('driveChildrenOf(親の条件が利かないときのフォールバック)', () => {
  const rows = [
    { id: 'a', name: 'チケット配布キット', parents: ['folderA'] },
    { id: 'b', name: '別の場所のシート', parents: ['folderOther'] },
    { id: 'c', name: 'マイドライブ直下', parents: ['root'] },
    { id: 'd', name: '親が読めないシート', parents: [] },
  ]
  it('parents にそのフォルダの id を含む行だけ残す', () => {
    expect(driveChildrenOf(rows, 'folderA')).toEqual([rows[0]])
    expect(driveChildrenOf(rows, 'root')).toEqual([rows[2]])
  })
})

describe('driveEntrySection(ルート `/` の画面の群分け)', () => {
  const driveIds = new Set(['driveIdXYZ'])
  const listed = new Set(['folderRootA', 'sharedTopB', 'driveIdXYZ'])

  it('親に root があるものはマイドライブの直下(mine)', () => {
    expect(driveEntrySection(['root'], listed, driveIds)).toBe('mine')
  })

  it('親に共有ドライブの id があるものはそのドライブの直下(drive)', () => {
    expect(driveEntrySection(['driveIdXYZ'], listed, driveIds)).toBe('drive')
  })

  it('親が一覧の中のフォルダなら深い階層 = 出さない(null)', () => {
    expect(driveEntrySection(['folderRootA'], listed, driveIds)).toBe(null)
    expect(driveEntrySection(['sharedTopB'], listed, driveIds)).toBe(null)
  })

  it('親がこの一覧に無いフォルダは共有されている項目(shared = Drive の Shared with me)', () => {
    expect(driveEntrySection(['ownerFolderNotListed'], listed, driveIds)).toBe('shared')
  })

  it('親の列が空は共有されている項目として扱う(見落としを防ぐ)', () => {
    expect(driveEntrySection([], listed, driveIds)).toBe('shared')
  })
})

describe('ルート `/` の群の Drive クエリ(マイドライブ直下 / 共有されている項目)', () => {
  it('マイドライブの直下は parents に root を要求する(files.list は親の条件無しだと全階層を返す)', () => {
    expect(driveMyRootFolderQuery('')).toBe("mimeType = 'application/vnd.google-apps.folder' and 'root' in parents")
    expect(driveMyRootSheetQuery('チケット')).toBe(
      "mimeType = 'application/vnd.google-apps.spreadsheet' and 'root' in parents and name contains 'チケット'",
    )
  })

  it('共有の最上位は「親の条件なしのスキャン」で探す(`me in permissions` は Drive が 400 で拒否する = 実測)', () => {
    expect(driveScanFolderQuery('')).toBe("mimeType = 'application/vnd.google-apps.folder'")
    expect(driveScanSheetQuery('チケット')).toBe(
      "mimeType = 'application/vnd.google-apps.spreadsheet' and name contains 'チケット'",
    )
    expect(driveScanFolderQuery("x' or name contains 'y")).toBe(
      "mimeType = 'application/vnd.google-apps.folder' and name contains 'x or name contains y'",
    )
  })

  it('injection 用のクォートは正規化で落ちる(リテラルが閉じたまま)', () => {
    const q = driveMyRootSheetQuery("x' or name contains 'y")
    expect(q.match(/'/g)).toHaveLength(6)
  })
})

describe('sheetAccessReasonOf(アプリがシートを読めない理由を画面の案内にマップする)', () => {
  it('403/401 は共有不足、404 はシートが無い、それ他は read_failed', () => {
    expect(sheetAccessReasonOf('シート一覧の取得失敗 (403): Permission denied')).toBe('not_shared')
    expect(sheetAccessReasonOf('シート一覧の取得失敗 (401): Unauthorized')).toBe('not_shared')
    expect(sheetAccessReasonOf('シート一覧の取得失敗 (404): Not found')).toBe('not_found')
    expect(sheetAccessReasonOf('シート一覧の取得失敗 (500): Internal')).toBe('read_failed')
    expect(sheetAccessReasonOf('ネットワークの失敗')).toBe('read_failed')
    expect(sheetAccessReasonOf(null)).toBe('read_failed')
  })
})

describe('選んだファイルの ID はそのままデータセットの spreadsheetId として通る', () => {
  it('Drive のファイル ID(ID そのもの)と webViewLink(リンク)の両方が同じ ID に解決される', () => {
    const id = '1AbcDef-XYZ_1234567890'
    expect(spreadsheetIdFrom(id)).toBe(id)
    expect(spreadsheetIdFrom(`https://docs.google.com/spreadsheets/d/${id}/edit`)).toBe(id)
  })
})
