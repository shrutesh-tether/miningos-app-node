'use strict'

const { setTimeout: sleep } = require('timers/promises')
const {
  WORK_ORDER_THING_TYPE,
  WORK_ORDER_ACTION_WAIT_ATTEMPTS,
  WORK_ORDER_ACTION_WAIT_MS,
  RACK_VALIDATION_ERRORS,
  AUTH_PERMISSIONS,
  WORK_ORDER_REPAIR_BATCH_SUFFIX
} = require('../../constants')
const { flattenRpcResults } = require('../../utils')

const RACK_PERM_NAMES = new Set(Object.values(AUTH_PERMISSIONS))

async function getWorkOrderRackId (ctx) {
  if (ctx._workOrderRackId) return ctx._workOrderRackId
  const results = await ctx.dataProxy.requestData('listRacks', {
    type: WORK_ORDER_THING_TYPE
  })
  const rack = flattenRpcResults(results)[0]
  if (!rack || !rack.id) throw new Error('ERR_WORK_ORDER_RACK_NOT_FOUND')
  ctx._workOrderRackId = rack.id
  return rack.id
}

async function loadWorkOrder (ctx, id) {
  const results = await ctx.dataProxy.requestData('listThings', {
    query: { id, type: WORK_ORDER_THING_TYPE }
  })
  return flattenRpcResults(results)[0] || null
}

async function resolveThingByIdentifier (ctx, identifier) {
  const results = await ctx.dataProxy.requestData('listThings', {
    query: {
      $or: [
        { id: identifier },
        { code: identifier },
        { 'info.serialNum': identifier },
        { 'info.macAddress': identifier }
      ]
    }
  })
  return flattenRpcResults(results).find(t => t?.type !== WORK_ORDER_THING_TYPE) || null
}

function isMiner (thing) {
  const type = String(thing?.type || '')
  return type === 'miner' || type.startsWith('miner-')
}

// The attach flow stamps parentDeviceId with the WO's raw miner identifier,
// which is not always the thing id — the code and serial written alongside it
// identify the miner just as reliably.
function isPartAttachedToMiner (part, miner) {
  const info = part.info || {}
  if (info.parentDeviceId === miner.id) return true
  if (miner.code && info.parentDeviceCode === miner.code) return true
  return Boolean(miner.info?.serialNum && info.parentDeviceSN === miner.info.serialNum)
}

// Every repair WO records its subject part as the diagnosis move on create.
function diagnosisPartId (wo) {
  const moves = Array.isArray(wo?.info?.partsMoves) ? wo.info.partsMoves : []
  return moves.find(move => move?.role === 'diagnosis' && move.partId)?.partId ?? null
}

// The WO rack rejects every write on a locked WO, but WO writes are queued
// actions, so its refusal only shows up after the request returns. Checking
// here answers the caller up front and stops multi-step flows (part moves
// followed by a WO write) before their first side effect.
function assertWorkOrderUnlocked (wo) {
  if (wo?.info?.locked !== true) return
  const err = new Error('ERR_WO_LOCKED')
  err.statusCode = 400
  throw err
}

// WOs stored before the lock existed carry none of the lock fields.
function withLockFields (wo) {
  if (!wo?.info) return wo
  wo.info.locked = wo.info.locked === true
  wo.info.lockedBy = wo.info.lockedBy ?? null
  wo.info.lockedAt = wo.info.lockedAt ?? null
  return wo
}

async function submitWorkOrderAction (ctx, req, action, paramObj, rackId, opts = {}) {
  rackId = rackId || await getWorkOrderRackId(ctx)
  const { permissions } = await ctx.authLib.getTokenPerms(req._info.authToken)

  // The WO route already authorizes the operation, but the ork re-checks the
  // caller's write permission per target rack and silently drops racks that
  // fail it. A repaired device's status write targets its own rack (e.g.
  // miner-*), which roles like repair_technician cannot write directly, so the
  // push would end with ERR_ORK_ACTION_CALLS_EMPTY. Callers opt in by passing
  // the target's thing type, from which the capability is derived the same way
  // the ork derives it from the rack registry type (rack ids are free-form).
  // A type outside the permission names leaves the perms untouched, so such
  // racks run unelevated as before.
  let authPerms = permissions || []
  if (opts.elevateRackWrite) {
    const cap = String(opts.elevateRackWrite).split('-')[0]
    if (RACK_PERM_NAMES.has(cap)) {
      const rackPerm = `${cap}:rw`
      if (!authPerms.includes(rackPerm)) {
        // Keep one entry per capability so the elevated level cannot be
        // shadowed for a first-match consumer; the ork's own matcher scans
        // every entry, so this is defensive only.
        authPerms = [...authPerms.filter(p => !p.startsWith(`${cap}:`)), rackPerm]
      }
    }
  }

  const results = await ctx.dataProxy.requestData('pushAction', {
    action,
    query: { rack: rackId },
    params: [{ rackId, ...paramObj }],
    voter: req._info.user.metadata.email,
    authPerms,
    ...(opts.batchActionUID ? { batchActionUID: opts.batchActionUID } : {})
  }, (res, arr) => {
    if (res?.error) arr.push({ id: null, errors: [res.error] })
    else arr.push(res)
  })

  const ids = results.map(r => r?.id).filter(id => id !== null && id !== undefined)
  if (ids.length) req._woActionIds = (req._woActionIds || []).concat(ids)

  return results
}

function _rackFailure (errCode, errors) {
  const validation = RACK_VALIDATION_ERRORS.find(code => errors.some(e => String(e).includes(code)))
  const err = new Error(validation || `${errCode}:${errors.join(',')}`)
  err.statusCode = validation ? 400 : 409
  return err
}

function assertActionApplied (results, errCode) {
  const errors = (results || []).flatMap(r => r?.errors || [])
  if (errors.length) throw _rackFailure(errCode, errors)
}

async function _loadActions (ctx, ids) {
  return ctx.dataProxy.requestData('getActionsBatch', { ids }, (res, arr) => {
    if (Array.isArray(res)) arr.push(...res)
  })
}

async function assertActionsExecuted (ctx, req, errCode, actionIds = null, { strict = false } = {}) {
  const ids = actionIds || req._woActionIds || []
  if (!ids.length && !strict) return

  for (let attempt = 0; ids.length && attempt < WORK_ORDER_ACTION_WAIT_ATTEMPTS; attempt++) {
    const entries = await _loadActions(ctx, ids)
    if (!entries.length && !strict) return

    const done = entries.filter(e => e?.type === 'done')
    if (entries.length && done.length === entries.length) {
      const errors = done.flatMap(e => Object.values(e.action?.targets || {})
        .flatMap(target => (target.calls || []).map(call => call.error).filter(Boolean)))
      if (!errors.length) return
      throw _rackFailure(errCode, errors)
    }

    await sleep(WORK_ORDER_ACTION_WAIT_MS)
  }

  if (strict) {
    const err = new Error(`${errCode}:ERR_ACTION_NOT_CONFIRMED`)
    err.statusCode = 409
    throw err
  }
}

// Batch UID of a WO's part repairs, as the ork builds it for the UI's repair
// batches (<ts>-<batch uid>-<suffix>, batch uid = WO id). Repair History lists
// done actions by this UID, so actions pushed one by one with the same UID
// show as one repair, with the WO's out / replacement moves as its rows.
function repairBatchActionUID (woId, ts = Date.now()) {
  return `${ts}-${woId}-${WORK_ORDER_REPAIR_BATCH_SUFFIX}`
}

async function updateThingConfirmed (ctx, req, thing, info, errCode, { batchActionUID } = {}) {
  const results = await submitWorkOrderAction(ctx, req, 'updateThing', { id: thing.id, info }, thing.rack, { elevateRackWrite: thing.type, batchActionUID })
  assertActionApplied(results, errCode)
  const ids = results.map(r => r?.id).filter(id => id !== null && id !== undefined)
  await assertActionsExecuted(ctx, req, errCode, ids, { strict: true })
  return results
}

async function withWorkOrderBusy (ctx, woId, errCode, run) {
  const busy = ctx._woBusy || (ctx._woBusy = new Set())
  if (busy.has(woId)) {
    const err = new Error(errCode)
    err.statusCode = 409
    throw err
  }
  busy.add(woId)
  try {
    return await run()
  } finally {
    busy.delete(woId)
  }
}

module.exports = {
  getWorkOrderRackId,
  loadWorkOrder,
  resolveThingByIdentifier,
  isMiner,
  isPartAttachedToMiner,
  diagnosisPartId,
  assertWorkOrderUnlocked,
  withLockFields,
  submitWorkOrderAction,
  assertActionApplied,
  assertActionsExecuted,
  updateThingConfirmed,
  repairBatchActionUID,
  withWorkOrderBusy
}
