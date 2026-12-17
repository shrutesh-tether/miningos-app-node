'use strict'

const { flattenRpcResults } = require('../../utils')
const {
  WORK_ORDER_THING_TYPE,
  WORK_ORDER_TYPES,
  WORK_ORDER_TERMINAL_STATUSES,
  MINER_LOCATIONS,
  IN_OPERATION_STATUS,
  FAULTY_STATUS
} = require('../../constants')
const { assertWorkOrderUnlocked, updateThingConfirmed, repairBatchActionUID, withWorkOrderBusy, diagnosisPartId } = require('../lib/work.orders')
const { getHbmConfig, partKind, seatOf, isSeated, isAttached, assertSeatFits } = require('../lib/hbm')

const PARENT_LINK_FIELDS = ['parentDeviceId', 'parentDeviceCode', 'parentDeviceSN']

function _fail (code, statusCode = 400) {
  const err = new Error(code)
  err.statusCode = statusCode
  return err
}

async function _loadThing (ctx, query) {
  const results = await ctx.dataProxy.requestData('listThings', { query })
  return flattenRpcResults(results)[0] || null
}

const _loadWorkOrder = (ctx, id) => _loadThing(ctx, { id, type: WORK_ORDER_THING_TYPE })
const _loadPart = (ctx, id) => _loadThing(ctx, { id, type: { $ne: WORK_ORDER_THING_TYPE } })

async function _recordSwap (ctx, req, wo, outMove, replacementMove) {
  const latest = await _loadWorkOrder(ctx, wo.id)
  const moves = Array.isArray(latest?.info?.partsMoves) ? latest.info.partsMoves : []
  if (moves.some(move => move?.role === 'replacement')) throw _fail('ERR_WO_HBM_ALREADY_REPLACED')

  await updateThingConfirmed(ctx, req, { id: wo.id }, { partsMoves: [...moves, outMove, replacementMove] }, 'ERR_WO_REPLACE_RECORD_FAILED')
}

function _swapMoves ({ hbm, outPart, replacement, seat, toLocation, outStatus, reason, before, voter, ts }) {
  const kind = partKind(outPart)
  return [{
    role: 'out',
    partId: outPart.id,
    partCode: outPart.code ?? null,
    partModel: outPart.info?.subType ?? null,
    deviceType: kind,
    fromLocation: hbm.location,
    toLocation,
    fromPos: seat,
    toPos: null,
    fromStatus: before.outStatus,
    toStatus: outStatus,
    partStatus: outStatus,
    reason: reason ?? null,
    ts,
    user: voter
  }, {
    role: 'replacement',
    partId: replacement.id,
    partCode: replacement.code ?? null,
    partModel: replacement.info?.subType ?? null,
    deviceType: kind,
    replacesPartId: outPart.id,
    replacesPartCode: outPart.code ?? null,
    fromLocation: before.replacementLocation,
    toLocation: hbm.location,
    fromPos: null,
    toPos: seat,
    fromStatus: before.replacementStatus,
    toStatus: IN_OPERATION_STATUS,
    ts,
    user: voter
  }]
}

function _swapAlreadyDone (hbm, wo, outPart, replacement) {
  const seat = wo.info?.devicePos
  return Boolean(
    seat && replacement &&
    outPart.info?.workOrderId === wo.id &&
    outPart.info?.location !== hbm.location &&
    replacement.info?.workOrderId === wo.id &&
    replacement.info?.location === hbm.location &&
    seatOf(replacement) === seat &&
    partKind(replacement) === partKind(outPart)
  )
}

async function replaceWorkOrderPart (ctx, req) {
  const { replacementPartId, toLocation, reason, status } = req.body
  const woId = req.params.id

  return withWorkOrderBusy(ctx, woId, 'ERR_WO_REPLACE_IN_PROGRESS', () =>
    _replace(ctx, req, { woId, replacementPartId, toLocation, reason, status }))
}

async function _replace (ctx, req, { woId, replacementPartId, toLocation, reason, status }) {
  const wo = await _loadWorkOrder(ctx, woId)
  if (!wo) throw _fail('ERR_WORK_ORDER_NOT_FOUND', 404)
  if (wo.info?.type !== WORK_ORDER_TYPES.HBM) throw _fail('ERR_WO_REPLACE_NOT_SUPPORTED')
  if (WORK_ORDER_TERMINAL_STATUSES.includes(wo.info?.status)) throw _fail('ERR_WO_INVALID_STATUS_TRANSITION')
  assertWorkOrderUnlocked(wo)

  const moves = Array.isArray(wo.info.partsMoves) ? wo.info.partsMoves : []
  if (moves.some(move => move?.role === 'replacement')) throw _fail('ERR_WO_HBM_ALREADY_REPLACED')

  const hbm = await getHbmConfig(ctx)
  if (!hbm) throw _fail('ERR_HBM_NOT_CONFIGURED')
  if (!MINER_LOCATIONS.includes(toLocation)) throw _fail('ERR_INVALID_LOCATION')
  if (toLocation === hbm.location) throw _fail('ERR_WO_HBM_OUT_LOCATION_INVALID')

  const outPartId = diagnosisPartId(wo)
  const outPart = outPartId ? await _loadPart(ctx, outPartId) : null
  if (!outPart) throw _fail('ERR_PART_NOT_FOUND')
  if (replacementPartId === outPart.id) throw _fail('ERR_REPLACES_PART_SELF')
  const replacement = await _loadPart(ctx, replacementPartId)
  const voter = req._info.user.metadata.email
  const ts = Date.now()

  if (!isSeated(hbm, outPart)) {
    if (!_swapAlreadyDone(hbm, wo, outPart, replacement)) throw _fail('ERR_WO_HBM_PART_NOT_SEATED')
    const [outMove, replacementMove] = _swapMoves({
      hbm,
      outPart,
      replacement,
      seat: wo.info.devicePos,
      toLocation: outPart.info.location,
      outStatus: outPart.info.status ?? null,
      reason,
      before: { outStatus: null, replacementLocation: null, replacementStatus: null },
      voter,
      ts
    })
    await _recordSwap(ctx, req, wo, outMove, replacementMove)
    return { workOrderId: wo.id, pos: wo.info.devicePos, out: outMove, replacement: replacementMove }
  }
  const seat = seatOf(outPart)

  if (!replacement) throw _fail('ERR_WO_REPLACEMENT_NOT_FOUND')
  if (partKind(replacement) !== partKind(outPart)) throw _fail('ERR_WO_REPLACEMENT_DEVICE_TYPE_INVALID')
  if (replacement.info?.location === hbm.location || isAttached(replacement)) {
    throw _fail('ERR_WO_REPLACEMENT_NOT_AVAILABLE')
  }
  assertSeatFits(hbm, replacement, seat)

  const outStatus = status ?? FAULTY_STATUS
  const link = { workOrderId: wo.id, ...(wo.code ? { workOrderCode: wo.code } : {}) }
  // Both updates carry one repair batch UID so the swap shows on Repair
  // History. They still go one after the other: the replacement can only take
  // the seat once the out part has left it. parentDeviceId: null is what the
  // page counts as a removal; code and SN are cleared with it so isAttached()
  // agrees. The rollback below restores all three and is left untagged.
  const tagged = { batchActionUID: repairBatchActionUID(wo.id, ts) }
  const detached = Object.fromEntries(PARENT_LINK_FIELDS.map(field => [field, null]))
  const parentLink = Object.fromEntries(PARENT_LINK_FIELDS.map(field => [field, outPart.info?.[field] ?? null]))

  await updateThingConfirmed(ctx, req, outPart, { location: toLocation, pos: null, status: outStatus, ...detached, ...link }, 'ERR_WO_REPLACE_OUT_FAILED', tagged)

  try {
    await updateThingConfirmed(ctx, req, replacement, { location: hbm.location, pos: seat, status: IN_OPERATION_STATUS, ...link }, 'ERR_WO_REPLACEMENT_PUSH_FAILED', tagged)
  } catch (err) {
    try {
      await updateThingConfirmed(ctx, req, outPart, {
        location: hbm.location,
        pos: seat,
        status: outPart.info?.status ?? IN_OPERATION_STATUS,
        ...parentLink,
        ...link
      }, 'ERR_WO_REPLACE_ROLLBACK_FAILED')
    } catch (rollbackErr) {
      const failure = _fail(`ERR_WO_REPLACE_ROLLBACK_FAILED:${err.message}`, 500)
      failure.detail = { outPartId: outPart.id, seat, toLocation, rollback: rollbackErr.message }
      throw failure
    }
    throw err
  }

  const [outMove, replacementMove] = _swapMoves({
    hbm,
    outPart,
    replacement,
    seat,
    toLocation,
    outStatus,
    reason,
    before: {
      outStatus: outPart.info?.status ?? null,
      replacementLocation: replacement.info?.location ?? null,
      replacementStatus: replacement.info?.status ?? null
    },
    voter,
    ts
  })
  await _recordSwap(ctx, req, wo, outMove, replacementMove)

  return { workOrderId: wo.id, pos: seat, out: outMove, replacement: replacementMove }
}

module.exports = { replaceWorkOrderPart }
