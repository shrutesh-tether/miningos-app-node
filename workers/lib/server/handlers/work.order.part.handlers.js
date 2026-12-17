'use strict'

const { flattenRpcResults } = require('../../utils')
const {
  WORK_ORDER_THING_TYPE,
  WORK_ORDER_TYPES,
  WORK_ORDER_HBM_DEVICE_TYPES,
  WORK_ORDER_TERMINAL_STATUSES,
  WORK_ORDER_NOTE_KIND
} = require('../../constants')
const {
  getWorkOrderRackId,
  assertWorkOrderUnlocked,
  updateThingConfirmed,
  withWorkOrderBusy,
  diagnosisPartId
} = require('../lib/work.orders')
const { getHbmConfig, partKind, seatOf, isSeated, isHbmPart } = require('../lib/hbm')

const PART_FIELDS = ['deviceType', 'deviceModel', 'deviceIdentifier']
const SWAP_ROLES = ['out', 'replacement']

function _fail (code, statusCode = 400) {
  const err = new Error(code)
  err.statusCode = statusCode
  return err
}

async function _listThings (ctx, query) {
  const results = await ctx.dataProxy.requestData('listThings', { query })
  if (results.some(res => res && !Array.isArray(res) && res.error)) {
    throw _fail('ERR_WO_PART_CHANGE_LOOKUP_FAILED', 503)
  }
  return flattenRpcResults(results)
}

const _loadWorkOrder = async (ctx, id) => (await _listThings(ctx, { id, type: WORK_ORDER_THING_TYPE }))[0] || null
const _loadPart = async (ctx, id) => (await _listThings(ctx, { id, type: { $ne: WORK_ORDER_THING_TYPE } }))[0] || null

const _movesOf = (wo) => (Array.isArray(wo.info?.partsMoves) ? wo.info.partsMoves : [])

async function _resolveNewPart (ctx, identifier, deviceType, currentId) {
  const things = (await _listThings(ctx, {
    $or: [
      { id: identifier },
      { code: identifier },
      { 'info.serialNum': identifier },
      { 'info.macAddress': identifier }
    ]
  })).filter(thing => thing?.type !== WORK_ORDER_THING_TYPE)
  if (!things.length) throw _fail('ERR_PART_NOT_FOUND')

  const parts = things.filter(thing => partKind(thing))
  if (!parts.length) throw _fail('ERR_WO_HBM_PART_REQUIRED')

  const current = parts.find(thing => thing.id === currentId)
  if (current) return current

  const wanted = deviceType === undefined ? parts : parts.filter(thing => partKind(thing) === deviceType)
  if (!wanted.length) throw _fail('ERR_INVALID_DEVICE_TYPE')
  if (new Set(wanted.map(thing => thing.id)).size > 1) throw _fail('ERR_WO_PART_IDENTIFIER_AMBIGUOUS')
  return wanted[0]
}

function _undoOf (wo, oldPart) {
  const moves = _movesOf(wo)
  const diagnosis = moves.find(move => move?.role === 'diagnosis' && move.partId === oldPart.id)
  if (moves.some(move => move !== diagnosis && move?.partId === oldPart.id)) {
    throw _fail('ERR_WO_HBM_PART_CHANGE_NOT_ALLOWED')
  }
  if (oldPart.info?.workOrderId !== wo.id) return { unlink: false, status: null }

  const { fromStatus, toStatus } = diagnosis || {}
  if (toStatus == null || toStatus === fromStatus || oldPart.info?.status !== toStatus) {
    return { unlink: true, status: null }
  }
  if (fromStatus == null) throw _fail('ERR_WO_HBM_PART_CHANGE_NOT_ALLOWED')
  return { unlink: true, status: fromStatus }
}

async function _noteUnlinkFailure (ctx, req, wo, oldPart, err) {
  const rackId = await getWorkOrderRackId(ctx)
  await ctx.dataProxy.requestData('saveThingComment', {
    rackId,
    thingId: wo.id,
    comment: `Part ${oldPart.code || oldPart.id} still points at this work order: ${err.message}`,
    user: req._info.user.metadata.email,
    kind: WORK_ORDER_NOTE_KIND
  }, (res, arr) => { arr.push(res) })
}

async function _plan (ctx, req, info) {
  const wo = await _loadWorkOrder(ctx, req.params.id)
  if (wo?.info?.type !== WORK_ORDER_TYPES.HBM) return null

  const currentId = diagnosisPartId(wo)
  if (info.deviceIdentifier === undefined || info.deviceIdentifier === wo.info.deviceIdentifier) {
    if (info.deviceType === undefined) return null
    const current = currentId ? await _loadPart(ctx, currentId) : null
    const allowed = current ? [partKind(current)] : WORK_ORDER_HBM_DEVICE_TYPES
    if (!allowed.includes(info.deviceType)) throw _fail('ERR_INVALID_DEVICE_TYPE')
    return null
  }

  const part = await _resolveNewPart(ctx, info.deviceIdentifier, info.deviceType, currentId)
  const kind = partKind(part)
  if (info.deviceType !== undefined && info.deviceType !== kind) throw _fail('ERR_INVALID_DEVICE_TYPE')
  if (part.id === currentId) return null

  if (WORK_ORDER_TERMINAL_STATUSES.includes(wo.info.status)) throw _fail('ERR_WO_INVALID_STATUS_TRANSITION')
  assertWorkOrderUnlocked(wo)
  if (info.partsMoves !== undefined) throw _fail('ERR_WO_HBM_PART_CHANGE_NOT_ALLOWED')

  const moves = _movesOf(wo)
  if (moves.some(move => SWAP_ROLES.includes(move?.role))) throw _fail('ERR_WO_HBM_ALREADY_REPLACED')

  const hbm = await getHbmConfig(ctx)
  if (!isHbmPart(hbm, part)) throw _fail('ERR_WO_HBM_PART_REQUIRED')

  const oldPart = currentId ? await _loadPart(ctx, currentId) : null
  const undo = oldPart ? _undoOf(wo, oldPart) : { unlink: false, status: null }
  return { wo, hbm, oldPart, part, kind, moves, undo }
}

async function _apply (ctx, req, info, { wo, hbm, oldPart, part, kind, moves, undo }) {
  const link = { workOrderId: wo.id, ...(wo.code ? { workOrderCode: wo.code } : {}) }

  await updateThingConfirmed(ctx, req, part, link, 'ERR_WO_PART_CHANGE_LINK_FAILED')
  if (undo.status !== null) {
    await updateThingConfirmed(ctx, req, oldPart, { status: undo.status, ...link }, 'ERR_WO_PART_CHANGE_RESTORE_FAILED')
  }

  const latest = await _loadWorkOrder(ctx, wo.id)
  if (!latest || JSON.stringify(_movesOf(latest)) !== JSON.stringify(moves)) {
    throw _fail('ERR_WO_PART_CHANGE_CONFLICT', 409)
  }

  const diagnosis = {
    partId: part.id,
    partCode: part.code,
    role: 'diagnosis',
    ts: Date.now(),
    user: req._info.user.metadata.email
  }
  const results = await updateThingConfirmed(ctx, req, { id: wo.id }, {
    ...info,
    deviceType: kind,
    deviceModel: info.deviceModel ?? part.info?.subType ?? wo.info.deviceModel,
    deviceCode: part.code ?? null,
    devicePos: isSeated(hbm, part) ? seatOf(part) : null,
    deviceStatus: info.deviceStatus ?? null,
    partsMoves: [diagnosis, ...moves.filter(move => move?.role !== 'diagnosis')]
  }, 'ERR_WO_PART_CHANGE_FAILED')

  if (undo.unlink) {
    try {
      await updateThingConfirmed(ctx, req, oldPart, { workOrderId: null, workOrderCode: null }, 'ERR_WO_PART_CHANGE_UNLINK_FAILED')
    } catch (err) {
      await _noteUnlinkFailure(ctx, req, wo, oldPart, err).catch(() => {})
    }
  }

  return results
}

async function changeWorkOrderPart (ctx, req, info) {
  if (!PART_FIELDS.some(field => info[field] !== undefined)) return null
  if (!await _plan(ctx, req, info)) return null

  return withWorkOrderBusy(ctx, req.params.id, 'ERR_WO_PART_CHANGE_IN_PROGRESS', async () => {
    const plan = await _plan(ctx, req, info)
    return plan ? _apply(ctx, req, info, plan) : null
  })
}

module.exports = { changeWorkOrderPart }
