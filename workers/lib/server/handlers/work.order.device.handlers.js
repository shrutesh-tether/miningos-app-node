'use strict'

const { flattenRpcResults } = require('../../utils')
const {
  WORK_ORDER_THING_TYPE,
  WORK_ORDER_TYPES,
  WORK_ORDER_TERMINAL_STATUSES
} = require('../../constants')
const {
  loadWorkOrder,
  assertWorkOrderUnlocked,
  updateThingConfirmed,
  repairBatchActionUID,
  withWorkOrderBusy,
  resolveThingByIdentifier,
  isMiner,
  isPartAttachedToMiner,
  diagnosisPartId
} = require('../lib/work.orders')
const { clearRepairDashboardCache } = require('../lib/repair.dashboard')
const { partKind } = require('../lib/hbm')

const SUPPORTED_TYPES = [WORK_ORDER_TYPES.MICROBT_MINER, WORK_ORDER_TYPES.MICROBT_NON_MINER]

function _fail (code, statusCode = 400) {
  const err = new Error(code)
  err.statusCode = statusCode
  return err
}

async function _loadParts (ctx, ids) {
  if (!ids.length) return []
  const results = await ctx.dataProxy.requestData('listThings', {
    query: { id: { $in: ids }, type: { $ne: WORK_ORDER_THING_TYPE } },
    limit: ids.length
  })
  return flattenRpcResults(results)
}

// Only the fields that differ from the live thing are written, so a request
// that already landed writes nothing and a retry after a partial failure
// writes only what is still missing.
function _changes (current, wanted) {
  return Object.fromEntries(Object.entries(wanted)
    .filter(([field, value]) => value !== undefined && value !== (current?.[field] ?? null)))
}

const _hasChanges = (info) => Object.keys(info).length > 0

async function editWorkOrderDeviceInfo (ctx, req) {
  const woId = req.params.id
  return withWorkOrderBusy(ctx, woId, 'ERR_WO_DEVICE_INFO_IN_PROGRESS', () => _edit(ctx, req, woId))
}

async function _edit (ctx, req, woId) {
  const { serialNumber, model, parts } = req.body

  const wo = await loadWorkOrder(ctx, woId)
  if (!wo) throw _fail('ERR_WORK_ORDER_NOT_FOUND', 404)
  if (!SUPPORTED_TYPES.includes(wo.info?.type)) throw _fail('ERR_WO_DEVICE_INFO_NOT_SUPPORTED')
  if (WORK_ORDER_TERMINAL_STATUSES.includes(wo.info?.status)) throw _fail('ERR_WO_INVALID_STATUS_TRANSITION')
  assertWorkOrderUnlocked(wo)

  const plan = wo.info.type === WORK_ORDER_TYPES.MICROBT_MINER
    ? await _planMiner(ctx, wo, { serialNumber, model, parts: parts || [] })
    : await _planSparePart(ctx, wo, { serialNumber, model, parts })

  const woInfo = _changes(wo.info, { deviceIdentifier: serialNumber, deviceModel: model })
  return _apply(ctx, req, wo, plan, woInfo)
}

async function _planSparePart (ctx, wo, { serialNumber, model, parts }) {
  if (parts !== undefined) throw _fail('ERR_WO_DEVICE_INFO_PARTS_NOT_ALLOWED')

  const partId = diagnosisPartId(wo)
  const [part] = partId ? await _loadParts(ctx, [partId]) : []
  if (!part) throw _fail('ERR_PART_NOT_FOUND')

  const info = _changes(part.info, { serialNum: serialNumber, deviceModel: model })
  return { miner: null, minerInfo: {}, partUpdates: _hasChanges(info) ? [{ part, info }] : [] }
}

async function _planMiner (ctx, wo, { serialNumber, model, parts }) {
  const miner = wo.info.minerIdentifier ? await resolveThingByIdentifier(ctx, wo.info.minerIdentifier) : null
  if (!miner || !isMiner(miner)) throw _fail('ERR_WO_MINER_NOT_FOUND')

  const ids = parts.map(row => row.id)
  if (new Set(ids).size !== ids.length) throw _fail('ERR_WO_DEVICE_INFO_DUPLICATE_PART')
  const loaded = new Map((await _loadParts(ctx, ids)).map(part => [part.id, part]))

  // The WO header is written last, so on a retry after the miner's SN already
  // changed it still holds the SN the parts were attached under.
  const minerAsAttached = { id: miner.id, code: miner.code, info: { serialNum: wo.info.deviceIdentifier } }

  const partUpdates = []
  for (const row of parts) {
    const part = loaded.get(row.id)
    if (!part) throw _fail('ERR_PART_NOT_FOUND')
    if (!isPartAttachedToMiner(part, miner) && !isPartAttachedToMiner(part, minerAsAttached)) {
      throw _fail('ERR_WO_PART_NOT_ATTACHED')
    }
    const info = _changes(part.info, {
      [partKind(part) === 'controller' ? 'macAddress' : 'serialNum']: row.macOrSn,
      subType: row.model,
      parentDeviceSN: serialNumber
    })
    if (_hasChanges(info)) partUpdates.push({ part, info })
  }

  const minerInfo = _changes(miner.info, { serialNum: serialNumber, deviceModel: model })
  return { miner, minerInfo, partUpdates }
}

async function _apply (ctx, req, wo, { miner, minerInfo, partUpdates }, woInfo) {
  const done = { minerUpdated: false, updatedPartIds: [], workOrderUpdated: false }
  // One batch UID keeps the edit a single entry on Repair History, as the
  // UI's repair batch did.
  const tagged = { batchActionUID: repairBatchActionUID(wo.id) }

  try {
    if (_hasChanges(minerInfo)) {
      await updateThingConfirmed(ctx, req, miner, minerInfo, 'ERR_WO_DEVICE_INFO_MINER_FAILED', tagged)
      done.minerUpdated = true
    }
    for (const { part, info } of partUpdates) {
      await updateThingConfirmed(ctx, req, part, info, 'ERR_WO_DEVICE_INFO_PART_FAILED', tagged)
      done.updatedPartIds.push(part.id)
    }
    if (_hasChanges(woInfo)) {
      await updateThingConfirmed(ctx, req, { id: wo.id }, woInfo, 'ERR_WO_DEVICE_INFO_WO_FAILED')
      clearRepairDashboardCache(ctx)
      done.workOrderUpdated = true
    }
  } catch (err) {
    err.detail = { ...err.detail, ...done }
    throw err
  }

  return { workOrderId: wo.id, ...done }
}

module.exports = { editWorkOrderDeviceInfo }
