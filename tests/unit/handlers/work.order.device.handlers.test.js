'use strict'

const test = require('brittle')
const Ajv = require('ajv')
const { editWorkOrderDeviceInfo } = require('../../../workers/lib/server/handlers/work.order.device.handlers')
const schemas = require('../../../workers/lib/server/schemas/work.orders.schemas')
const { WO_RACK, userMeta, part, buildHbmCtx, rejects } = require('../helpers/hbm')

const MINER_RACK = 'miner-am-s19xp-rack-1'

const miner = (info = {}) => ({
  id: 'miner-1',
  code: 'M-0001',
  type: 'miner-am-s19xp',
  rack: MINER_RACK,
  info: { serialNum: 'MINER-SN', deviceModel: 'S19XP', location: 'workshop.lab', ...info }
})

const attached = { parentDeviceId: 'miner-1', parentDeviceCode: 'M-0001', parentDeviceSN: 'MINER-SN' }
const controller = (info = {}) => part('controller', 'cb-1', { macAddress: 'AA:BB:CC:DD:EE:01', subType: 'CB-AVA', ...attached, ...info })
const psu = (info = {}) => part('psu', 'psu-1', { serialNum: 'PSU-SN', subType: 'APW12', ...attached, ...info })

const minerWo = (info = {}) => ({
  id: 'wo-1',
  code: 'IVI-3-0001',
  type: 'inventory-work_order',
  rack: WO_RACK,
  info: {
    type: 3,
    status: 'open',
    deviceType: 'miner',
    deviceModel: 'S19XP',
    deviceIdentifier: 'MINER-SN',
    minerIdentifier: 'miner-1',
    partsMoves: [{ partId: 'psu-1', partCode: 'PSU-psu-1', role: 'diagnosis', ts: 1, user: 'op@test' }],
    ...info
  }
})

const sparePartWo = (info = {}) => ({
  ...minerWo({ type: 4, deviceType: 'psu', deviceModel: 'APW12', deviceIdentifier: 'PSU-SN', minerIdentifier: undefined, ...info })
})

const keptRows = (overrides = {}) => [
  { id: 'cb-1', macOrSn: 'AA:BB:CC:DD:EE:01', model: 'CB-AVA', ...overrides['cb-1'] },
  { id: 'psu-1', macOrSn: 'PSU-SN', model: 'APW12', ...overrides['psu-1'] }
]

const request = (body, id = 'wo-1') => ({ ...userMeta('tech@test'), params: { id }, body })

test('device info: miner SN and model reach the miner, every kept part and the WO', async (t) => {
  const things = [minerWo(), miner(), controller(), psu()]
  const flow = buildHbmCtx({ things })

  const res = await editWorkOrderDeviceInfo(flow.ctx, request({ serialNumber: 'MINER-SN-2', model: 'S19XP-H', parts: keptRows() }))

  const [wo, m, cbThing, supply] = things
  t.is(m.info.serialNum, 'MINER-SN-2')
  t.is(m.info.deviceModel, 'S19XP-H')
  t.is(cbThing.info.parentDeviceSN, 'MINER-SN-2')
  t.is(supply.info.parentDeviceSN, 'MINER-SN-2')
  t.is(wo.info.deviceIdentifier, 'MINER-SN-2')
  t.is(wo.info.deviceModel, 'S19XP-H')
  t.alike(flow.updates().map(u => u.id), ['miner-1', 'cb-1', 'psu-1', 'wo-1'], 'miner, then parts, then the WO header')
  t.alike(flow.updates()[1].info, { parentDeviceSN: 'MINER-SN-2' }, 'unchanged part fields are not rewritten')
  t.alike(res, { workOrderId: 'wo-1', minerUpdated: true, updatedPartIds: ['cb-1', 'psu-1'], workOrderUpdated: true })
})

test('device info: a controller row writes its MAC, other parts their SN, both with subType', async (t) => {
  const things = [minerWo(), miner(), controller(), psu()]
  const flow = buildHbmCtx({ things })

  await editWorkOrderDeviceInfo(flow.ctx, request({
    parts: keptRows({ 'cb-1': { macOrSn: 'AA:BB:CC:DD:EE:02', model: 'CB-NEW' }, 'psu-1': { macOrSn: 'PSU-SN-2' } })
  }))

  t.alike(flow.updates().map(u => [u.id, u.info]), [
    ['cb-1', { macAddress: 'AA:BB:CC:DD:EE:02', subType: 'CB-NEW' }],
    ['psu-1', { serialNum: 'PSU-SN-2' }]
  ])
  t.is(things[2].info.serialNum, undefined, 'the controller SN is left alone')
})

test('device info: miner and part writes share one repair batch UID; the WO write is untagged', async (t) => {
  const flow = buildHbmCtx({ things: [minerWo(), miner(), controller(), psu()] })

  await editWorkOrderDeviceInfo(flow.ctx, request({ serialNumber: 'MINER-SN-2', parts: keptRows() }))

  const uids = flow.pushed.map(p => p.batchActionUID)
  t.ok(/^\d+-wo-1-repair$/.test(uids[0]))
  t.alike(uids, [uids[0], uids[0], uids[0], undefined])
})

test('device info: nothing to change writes nothing', async (t) => {
  const flow = buildHbmCtx({ things: [minerWo(), miner(), controller(), psu()] })

  const res = await editWorkOrderDeviceInfo(flow.ctx, request({ serialNumber: 'MINER-SN', model: 'S19XP', parts: keptRows() }))

  t.is(flow.pushed.length, 0)
  t.alike(res, { workOrderId: 'wo-1', minerUpdated: false, updatedPartIds: [], workOrderUpdated: false })
})

test('device info: a retry after a failed part write finishes only what is left', async (t) => {
  const things = [minerWo(), miner(), controller(), psu()]
  let failures = 1
  const flow = buildHbmCtx({ things, callErrors: { 'psu-1': () => (failures-- > 0 ? 'ERR_RACK_DOWN' : undefined) } })
  const body = { serialNumber: 'MINER-SN-2', parts: keptRows() }

  try {
    await editWorkOrderDeviceInfo(flow.ctx, request(body))
    t.fail('expected the psu write to fail')
  } catch (err) {
    t.ok(err.message.startsWith('ERR_WO_DEVICE_INFO_PART_FAILED'))
    t.alike(err.detail, { minerUpdated: true, updatedPartIds: ['cb-1'], workOrderUpdated: false })
  }
  t.is(things[0].info.deviceIdentifier, 'MINER-SN', 'the WO header waits for the parts')

  const before = flow.updates().length
  const res = await editWorkOrderDeviceInfo(flow.ctx, request(body))

  t.alike(flow.updates().slice(before).map(u => u.id), ['psu-1', 'wo-1'], 'the miner and the controller are not written again')
  t.is(things[3].info.parentDeviceSN, 'MINER-SN-2')
  t.is(things[0].info.deviceIdentifier, 'MINER-SN-2')
  t.alike(res, { workOrderId: 'wo-1', minerUpdated: false, updatedPartIds: ['psu-1'], workOrderUpdated: true })
})

test('device info: a part attached only by the old miner SN is still accepted on retry', async (t) => {
  const things = [minerWo(), miner({ serialNum: 'MINER-SN-2' }), psu({ parentDeviceId: 'MINER-SN', parentDeviceCode: null })]
  const flow = buildHbmCtx({ things })

  await editWorkOrderDeviceInfo(flow.ctx, request({ serialNumber: 'MINER-SN-2', parts: keptRows().slice(1) }))

  t.alike(flow.updates().map(u => u.id), ['psu-1', 'wo-1'])
})

test('device info: a part not on the WO miner is refused before any write', async (t) => {
  const flow = buildHbmCtx({ things: [minerWo(), miner(), controller({ parentDeviceId: 'miner-2', parentDeviceCode: 'M-0002', parentDeviceSN: 'OTHER' }), psu()] })

  await rejects(t, editWorkOrderDeviceInfo(flow.ctx, request({ serialNumber: 'MINER-SN-2', parts: keptRows() })), 'ERR_WO_PART_NOT_ATTACHED')
  t.is(flow.pushed.length, 0)
})

test('device info: unknown and repeated part ids are refused', async (t) => {
  const flow = buildHbmCtx({ things: [minerWo(), miner(), controller(), psu()] })

  await rejects(t, editWorkOrderDeviceInfo(flow.ctx, request({ parts: [{ id: 'nope', macOrSn: 'X', model: 'Y' }] })), 'ERR_PART_NOT_FOUND')
  await rejects(t, editWorkOrderDeviceInfo(flow.ctx, request({ parts: [keptRows()[0], keptRows()[0]] })), 'ERR_WO_DEVICE_INFO_DUPLICATE_PART')
})

test('device info: a missing miner is refused', async (t) => {
  const flow = buildHbmCtx({ things: [minerWo({ minerIdentifier: 'gone' }), controller()] })
  await rejects(t, editWorkOrderDeviceInfo(flow.ctx, request({ serialNumber: 'X' })), 'ERR_WO_MINER_NOT_FOUND')
})

test('device info: spare-part WO updates the diagnosis part and the WO header', async (t) => {
  const things = [sparePartWo(), psu({ parentDeviceId: null, parentDeviceCode: null, parentDeviceSN: null })]
  const flow = buildHbmCtx({ things })

  const res = await editWorkOrderDeviceInfo(flow.ctx, request({ serialNumber: 'PSU-SN-2', model: 'APW12-B' }))

  t.alike(flow.updates().map(u => [u.id, u.info]), [
    ['psu-1', { serialNum: 'PSU-SN-2', deviceModel: 'APW12-B' }],
    ['wo-1', { deviceIdentifier: 'PSU-SN-2', deviceModel: 'APW12-B' }]
  ])
  t.alike(res, { workOrderId: 'wo-1', minerUpdated: false, updatedPartIds: ['psu-1'], workOrderUpdated: true })
})

test('device info: spare-part WO writes the SN, not the MAC, for a controller', async (t) => {
  const things = [sparePartWo({ partsMoves: [{ partId: 'cb-1', role: 'diagnosis' }] }), controller()]
  const flow = buildHbmCtx({ things })

  await editWorkOrderDeviceInfo(flow.ctx, request({ serialNumber: 'CB-SN' }))

  t.alike(flow.updates()[0], { rackId: 'inventory-miner_part-controller-rack-1', id: 'cb-1', info: { serialNum: 'CB-SN' } })
})

test('device info: spare-part WO refuses parts and a missing diagnosis part', async (t) => {
  const flow = buildHbmCtx({ things: [sparePartWo(), psu()] })
  await rejects(t, editWorkOrderDeviceInfo(flow.ctx, request({ parts: [] })), 'ERR_WO_DEVICE_INFO_PARTS_NOT_ALLOWED')

  const empty = buildHbmCtx({ things: [sparePartWo({ partsMoves: [] })] })
  await rejects(t, editWorkOrderDeviceInfo(empty.ctx, request({ serialNumber: 'X' })), 'ERR_PART_NOT_FOUND')
})

test('device info: HBM, closed, cancelled, locked and missing WOs are refused', async (t) => {
  const refuse = async (wo, code, status) => {
    const flow = buildHbmCtx({ things: [wo, miner(), controller()] })
    await rejects(t, editWorkOrderDeviceInfo(flow.ctx, request({ serialNumber: 'X' })), code, status)
    t.is(flow.pushed.length, 0)
  }
  await refuse(minerWo({ type: 5 }), 'ERR_WO_DEVICE_INFO_NOT_SUPPORTED')
  await refuse(minerWo({ status: 'closed' }), 'ERR_WO_INVALID_STATUS_TRANSITION')
  await refuse(minerWo({ status: 'cancelled' }), 'ERR_WO_INVALID_STATUS_TRANSITION')
  await refuse(minerWo({ locked: true }), 'ERR_WO_LOCKED')
  await refuse({ ...minerWo(), id: 'other' }, 'ERR_WORK_ORDER_NOT_FOUND', 404)
})

test('device info: a second edit of the same WO in flight is refused', async (t) => {
  const flow = buildHbmCtx({ things: [minerWo(), miner(), controller(), psu()] })
  flow.ctx._woBusy = new Set(['wo-1'])
  await rejects(t, editWorkOrderDeviceInfo(flow.ctx, request({ serialNumber: 'X' })), 'ERR_WO_DEVICE_INFO_IN_PROGRESS', 409)
})

test('device info schema: accepts the edit body, refuses empty and unknown fields', (t) => {
  const validate = new Ajv().compile(schemas.deviceInfo.body)
  t.ok(validate({ serialNumber: 'SN', model: 'M', parts: keptRows() }))
  t.ok(validate({ parts: [] }))
  t.absent(validate({}), 'an empty body changes nothing')
  t.absent(validate({ serialNumber: '' }))
  t.absent(validate({ parts: [{ id: 'cb-1', macOrSn: 'X' }] }), 'model is required')
  t.absent(validate({ parts: [{ id: 'cb-1', macOrSn: 'X', model: 'Y', type: 'controller' }] }))
  t.absent(validate({ minerId: 'miner-1' }))
})
