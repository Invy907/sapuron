import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { DrawingSegment } from './types/database'
import {
  buildManufactureGroups, manufactureLengths, manufactureRowKey, ManufactureListView,
} from '../components/manufacture-list-view'
import {
  buildCornerBarPrintSummary, cornerBarDisplayLabel, getCornerBarShape, makeCornerBarBar,
  normalizeCornerBarBars, setCornerBarNameKind, changeCornerBarBarDiameter,
} from './corner-bar-presets'
import { aggregateAdditionalRebars } from './corner-bar-summary'

const seg: DrawingSegment = {
  id: 's1', drawing_id: 'd', page_no: 1, x1: 0, y1: 0, x2: 100, y2: 0,
  length_mm: 3640, bar_type: 'D13', quantity: 3, memo: null, label: '外周', created_at: '',
}
const key = manufactureRowKey(seg, [])
assert.deepEqual(manufactureLengths(seg, [], -30, {}), { nominalMm: 3640, actualMm: 3610 })
const overrides = { [key]: { nominalMm: 3600 } }
assert.deepEqual(manufactureLengths(seg, [], -30, overrides), { nominalMm: 3600, actualMm: 3570 })
assert.deepEqual(manufactureLengths(seg, [], -30, { [key]: { nominalMm: 3600, actualMm: 3550 } }), { nominalMm: 3600, actualMm: 3550 })
const rows = buildManufactureGroups([seg, { ...seg, id: 's2' }], [], -30, overrides)[0]!.rows
assert.deepEqual(rows.map(r => [r.key, r.nominalMm, r.actualMm, r.qty]), [[key, 3600, 3570, 2]])
assert.deepEqual(manufactureLengths(seg, [], -30, { [key]: { nominalMm: NaN, actualMm: -1 } }), { nominalMm: 3640, actualMm: 3610 })
assert.equal(manufactureRowKey(seg, []), key) // 編集で保存キー・元図面は変わらない。
assert.equal(seg.length_mm, 3640)

const shape = getCornerBarShape('L')!
for (const name of ['Z筋', '大コーナー', '主筋補強', '<自由名称>']) {
  const bars = setCornerBarNameKind([makeCornerBarBar(shape, 'SPECIAL_CORNER', 'D13')], name)
  const restored = normalizeCornerBarBars(shape, { bars: JSON.parse(JSON.stringify(bars)) })
  assert.equal(restored[0]!.nameKind, name)
  const changed = changeCornerBarBarDiameter(shape, 'SPECIAL_CORNER', restored[0]!, 'D16')
  assert.equal(changed.nameKind, name)
  assert.equal(cornerBarDisplayLabel('SPECIAL_CORNER', name), name)
  const placements = [{ category: 'SPECIAL_CORNER', shape_type: 'L', bars: restored, color: 'red' }]
  assert.equal(buildCornerBarPrintSummary(placements).detailRows[0]!.label, name)
  assert.equal(aggregateAdditionalRebars(placements).groups[0]!.specRows[0]!.categoryLabel, name)
  assert.equal(setCornerBarNameKind(restored, null)[0]!.nameKind, undefined)
}
const noop = () => {}
for (const position of ['inline', 'below', 'after-arrival'] as const) {
  const html = renderToStaticMarkup(createElement(ManufactureListView, {
    segments: [seg], units: [], adjustmentMm: -30,
    customerCompany: '乃一建設', customerName: 'ますだ薬局', customerAddress: '吉野町',
    customerDate: 'R8.12\nR8.12.3（木）', productionText: '製作', productionPosition: position,
    customerArrival: '', customerMemo: '', showTsumikomi: false, nameFontPx: null, dateFontPx: null, memoFontPx: 13,
    onCustomerCompanyChange: noop, onCustomerNameChange: noop, onCustomerAddressChange: noop, onCustomerDateChange: noop,
    onShowTsumikomiChange: noop, onCustomerArrivalChange: noop, onCustomerMemoChange: noop, onMemoFontPxChange: noop,
    onProductionTextChange: noop, onProductionPositionChange: noop, onLengthOverrideChange: noop,
    lengthOverrides: overrides,
  }))
  assert.ok(html.includes('呼称長さ (mm)') && html.includes('実寸長さ (mm)'))
  assert.ok(html.includes('製作の表示位置'))
  const printed = html.slice(html.indexOf('hidden shrink-0 items-start leading-tight print:flex'))
  assert.ok(printed.includes('R8.12\nR8.12.3（木）'))
  assert.ok(printed.includes('製作'))
  assert.ok(html.includes('3,570'))
}
console.log('Manufacture feedback: length edits, persisted legend names and multiline production headers passed.')
