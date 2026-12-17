'use strict'

const { randomUUID } = require('crypto')
const { parseJsonQueryParam, flattenRpcResults, escapeRegex, listThingsWithCount } = require('../../utils')
const {
  WORK_ORDER_THING_TYPE,
  WORK_ORDER_TYPES,
  WORK_ORDER_REPAIR_TYPES,
  WORK_ORDER_HBM_DEVICE_TYPES,
  WORK_ORDER_TERMINAL_STATUSES,
  WORK_ORDER_NOTE_KIND,
  WORK_ORDER_CONFIRMED_ISSUES,
  WORK_ORDER_VALID_DEVICE_TYPES,
  SPARE_PART_INITIAL_LOCATION,
  MINER_ROOM_LOCATION,
  MAINTENANCE_CONTAINER,
  IN_OPERATION_STATUS
} = require('../../constants')
const { renderWorkOrderCsv, renderWorkOrdersBulkCsv, renderRmaCsv } = require('../lib/work.order.export')
const {
  submitWorkOrderAction,
  getWorkOrderRackId,
  loadWorkOrder,
  assertWorkOrderUnlocked,
  withLockFields,
  assertActionApplied,
  assertActionsExecuted,
  resolveThingByIdentifier,
  isMiner,
  isPartAttachedToMiner
} = require('../lib/work.orders')
const { changeWorkOrderPart } = require('./work.order.part.handlers')
const { clearRepairDashboardCache } = require('../lib/repair.dashboard')
const { getHbmConfig, resolveTankMove, assertPlacementsFree, seatOf, isHbmPart, isSeated, partKind } = require('../lib/hbm')

function _badRequest (code) {
  const err = new Error(code)
  err.statusCode = 400
  return err
}

function _occupiesSocket (thing) {
  const { container, pos } = thing?.info || {}
  return Boolean(container && container !== MAINTENANCE_CONTAINER && pos)
}

// A miner leaving the miner room gives up its socket: pos is cleared and the
// container parked at 'maintenance'. A miner entering the room must carry the
// group/socket picked in the UI (container + pos, subnet when the group has one).
function _minerPlacementInfo (deviceType, toLocation, placement = {}) {
  if (deviceType !== 'miner' || toLocation == null) return {}
  if (toLocation === MINER_ROOM_LOCATION) {
    const { pos, container, subnet } = placement
    if (!pos || !container) {
      const err = new Error('ERR_WO_MINER_ROOM_PLACEMENT_REQUIRED')
      err.statusCode = 400
      throw err
    }
    return { pos, container, ...(subnet ? { subnet } : {}) }
  }
  return { pos: '', container: MAINTENANCE_CONTAINER }
}

async function _resolveReplacement (ctx, { type, deviceType, part, toLocation, identifier, movingIds, usedIds }) {
  if (type !== WORK_ORDER_TYPES.MOVE) throw _badRequest('ERR_WO_REPLACEMENT_NOT_ALLOWED')
  if (deviceType !== 'miner') throw _badRequest('ERR_WO_REPLACEMENT_DEVICE_TYPE_INVALID')
  if (!toLocation || toLocation === MINER_ROOM_LOCATION) throw _badRequest('ERR_WO_REPLACEMENT_NOT_LEAVING_MINER_ROOM')

  const fromLocation = part.info?.location ?? null
  if (fromLocation !== null && fromLocation !== MINER_ROOM_LOCATION) {
    throw _badRequest('ERR_WO_REPLACEMENT_NOT_LEAVING_MINER_ROOM')
  }
  if (!_occupiesSocket(part)) throw _badRequest('ERR_WO_REPLACEMENT_POSITION_UNKNOWN')

  const replacement = await resolveThingByIdentifier(ctx, identifier)
  if (!replacement) throw _badRequest('ERR_WO_REPLACEMENT_NOT_FOUND')
  if (!isMiner(replacement)) throw _badRequest('ERR_WO_REPLACEMENT_DEVICE_TYPE_INVALID')
  if (movingIds.has(replacement.id)) throw _badRequest('ERR_WO_REPLACEMENT_IS_MOVING')
  if (usedIds.has(replacement.id)) throw _badRequest('ERR_WO_REPLACEMENT_DUPLICATE')
  if (replacement.info?.location === MINER_ROOM_LOCATION || _occupiesSocket(replacement)) {
    throw _badRequest('ERR_WO_REPLACEMENT_NOT_AVAILABLE')
  }
  usedIds.add(replacement.id)

  const { container, pos, subnet } = part.info || {}
  return { thing: replacement, identifier, vacated: { container, pos, subnet: subnet ?? null } }
}

function _replacementInfo (replacement, woId) {
  const { container, pos, subnet } = replacement.vacated
  return {
    location: MINER_ROOM_LOCATION,
    status: IN_OPERATION_STATUS,
    container,
    pos,
    ...(subnet ? { subnet } : {}),
    workOrderId: woId
  }
}

async function _moveAttachedParts (ctx, req, { miner, deviceType, toLocation, woId, voter, ts }) {
  if (deviceType !== 'miner' || toLocation == null) return []

  const results = await ctx.dataProxy.requestData('listThings', {
    query: { 'info.parentDeviceId': miner.id }
  })
  const parts = flattenRpcResults(results).filter(t => t?.type !== WORK_ORDER_THING_TYPE)

  const moves = []
  for (const part of parts) {
    const partResults = await submitWorkOrderAction(ctx, req, 'updateThing', {
      id: part.id,
      info: { location: toLocation, workOrderId: woId }
    }, part.rack, { elevateRackWrite: part.type })
    assertActionApplied(partResults, `ERR_ATTACHED_PART_MOVE_PUSH_FAILED:${part.id}`)
    moves.push({
      partId: part.id,
      partCode: part.code,
      parentDeviceId: miner.id,
      parentDeviceCode: miner.code,
      role: 'attached',
      fromLocation: part.info?.location ?? null,
      toLocation,
      ts,
      user: voter
    })
  }
  return moves
}

function _buildReplacementMove (replacement, part, voter, ts) {
  const { thing, vacated } = replacement
  return {
    partId: thing.id,
    partCode: thing.code,
    deviceType: 'miner',
    deviceModel: thing.type ?? null,
    deviceIdentifier: replacement.identifier,
    role: 'replacement',
    replacesPartId: part.id,
    replacesPartCode: part.code,
    fromLocation: thing.info?.location ?? null,
    toLocation: MINER_ROOM_LOCATION,
    fromStatus: thing.info?.status ?? null,
    toStatus: IN_OPERATION_STATUS,
    fromContainer: thing.info?.container ?? null,
    fromPos: thing.info?.pos ?? null,
    toContainer: vacated.container,
    toPos: vacated.pos,
    ts,
    user: voter
  }
}

function _assertHbmDeviceType (type, deviceType) {
  if (type === WORK_ORDER_TYPES.HBM && !WORK_ORDER_HBM_DEVICE_TYPES.includes(deviceType)) {
    throw _badRequest('ERR_INVALID_DEVICE_TYPE')
  }
}

async function _hbmWorkOrderSeat (ctx, deviceType, part) {
  const hbm = await getHbmConfig(ctx)
  if (!isHbmPart(hbm, part)) throw _badRequest('ERR_WO_HBM_PART_REQUIRED')
  if (partKind(part) !== deviceType) throw _badRequest('ERR_INVALID_DEVICE_TYPE')
  return isSeated(hbm, part) ? seatOf(part) : null
}

function _seatTrail (tank) {
  return tank ? { fromPos: tank.fromPos, toPos: tank.toPos } : {}
}

function _registerMove (part) {
  const toPos = partKind(part) ? seatOf(part) : null
  return {
    fromLocation: null,
    toLocation: part.info?.location ?? SPARE_PART_INITIAL_LOCATION,
    ...(toPos !== null ? { toPos } : {})
  }
}

async function createWorkOrder (ctx, req) {
  const { type, deviceType, deviceIdentifier } = req.body

  if (!WORK_ORDER_VALID_DEVICE_TYPES.includes(deviceType)) {
    const err = new Error('ERR_INVALID_DEVICE_TYPE')
    err.statusCode = 400
    throw err
  }

  _assertHbmDeviceType(type, deviceType)

  const voter = req._info.user.metadata.email
  const woId = randomUUID()
  const { info: extraInfo, ...body } = req.body
  const info = { ...body, ...extraInfo, createdBy: voter, createdAt: Date.now() }

  if (WORK_ORDER_REPAIR_TYPES.includes(type)) {
    const part = await resolveThingByIdentifier(ctx, deviceIdentifier)
    if (!part) {
      const err = new Error('ERR_PART_NOT_FOUND')
      err.statusCode = 400
      throw err
    }
    if (type === WORK_ORDER_TYPES.HBM) {
      const devicePos = await _hbmWorkOrderSeat(ctx, deviceType, part)
      if (devicePos !== null) info.devicePos = devicePos
    }
    if (part.code) info.deviceCode = part.code
    info.partsMoves = [{
      partId: part.id,
      partCode: part.code,
      role: 'diagnosis',
      ...(info.deviceStatus
        ? { fromStatus: part.info?.status ?? null, toStatus: info.deviceStatus }
        : {}),
      ts: Date.now(),
      user: voter
    }]
    if (info.deviceStatus) {
      const partResults = await submitWorkOrderAction(ctx, req, 'updateThing', { id: part.id, info: { status: info.deviceStatus, workOrderId: woId } }, part.rack, { elevateRackWrite: part.type })
      assertActionApplied(partResults, 'ERR_PART_MOVE_PUSH_FAILED')
    }
  } else if (type === WORK_ORDER_TYPES.REGISTER) {
    const part = await resolveThingByIdentifier(ctx, deviceIdentifier)
    if (!part) {
      const err = new Error('ERR_PART_NOT_FOUND')
      err.statusCode = 400
      throw err
    }
    if (part.code) info.deviceCode = part.code
    info.partsMoves = [{
      partId: part.id,
      partCode: part.code,
      ..._registerMove(part),
      role: 'register',
      ts: Date.now(),
      user: voter
    }]
  } else if (type === WORK_ORDER_TYPES.MOVE) {
    const part = await resolveThingByIdentifier(ctx, deviceIdentifier)
    if (!part) {
      const err = new Error('ERR_PART_NOT_FOUND')
      err.statusCode = 400
      throw err
    }
    const hbm = await getHbmConfig(ctx)
    const tank = resolveTankMove(hbm, part, info.location, info.pos, info.deviceStatus)
    const placement = info.location != null ? _minerPlacementInfo(deviceType, info.location, info) : {}
    if (tank?.entersTank) await assertPlacementsFree(ctx, hbm, [{ part, pos: tank.toPos }])
    const toStatus = tank ? tank.status : (info.deviceStatus ?? null)
    const replacement = info.replacementIdentifier
      ? await _resolveReplacement(ctx, {
        type,
        deviceType,
        part,
        toLocation: info.location,
        identifier: info.replacementIdentifier,
        movingIds: new Set([part.id]),
        usedIds: new Set()
      })
      : null
    const ts = Date.now()
    if (part.code) info.deviceCode = part.code
    info.partsMoves = [{
      partId: part.id,
      partCode: part.code,
      fromLocation: part.info?.location ?? null,
      toLocation: info.location ?? null,
      fromStatus: part.info?.status ?? null,
      toStatus,
      ...(deviceType === 'miner'
        ? {
            fromContainer: part.info?.container ?? null,
            fromPos: part.info?.pos ?? null,
            toContainer: placement.container ?? null,
            toPos: placement.pos ?? null
          }
        : _seatTrail(tank)),
      role: 'move',
      ts,
      user: voter
    }]
    // Move WOs auto-close, so the relocation has to happen here or it never will.
    // The part rack rejects a location change that omits workOrderId (ERR_PART_MOVE_REQUIRES_WO).
    if (info.location != null) {
      const partResults = await submitWorkOrderAction(ctx, req, 'updateThing', {
        id: part.id,
        info: {
          location: info.location,
          workOrderId: woId,
          ...(toStatus ? { status: toStatus } : {}),
          ...placement,
          ...tank?.info
        }
      }, part.rack, { elevateRackWrite: part.type })
      assertActionApplied(partResults, 'ERR_PART_MOVE_PUSH_FAILED')
      info.partsMoves.push(...await _moveAttachedParts(ctx, req, {
        miner: part, deviceType, toLocation: info.location, woId, voter, ts
      }))
    }
    if (replacement) {
      info.partsMoves.push(_buildReplacementMove(replacement, part, voter, ts))
      const replacementResults = await submitWorkOrderAction(ctx, req, 'updateThing', {
        id: replacement.thing.id,
        info: _replacementInfo(replacement, woId)
      }, replacement.thing.rack, { elevateRackWrite: replacement.thing.type })
      assertActionApplied(replacementResults, 'ERR_WO_REPLACEMENT_PUSH_FAILED')
    }
  }

  await assertActionsExecuted(ctx, req, 'ERR_WO_DEVICE_UPDATE_FAILED')

  // The destination socket is recorded in partsMoves (toContainer/toPos) and
  // applied to the miner above. Keeping pos/container on the WO's own info
  // would make the thing base tag the WO onto the destination socket, where
  // container views would list it as a second device.
  delete info.pos
  delete info.container
  delete info.subnet

  return submitWorkOrderAction(ctx, req, 'registerThing', { id: woId, info })
}

function _buildPartsMove (type, part, device, info, voter, ts, placement = {}, tank = null) {
  const base = {
    partId: part.id,
    partCode: part.code,
    deviceType: device.deviceType,
    deviceModel: device.deviceModel,
    deviceIdentifier: device.deviceIdentifier,
    ts,
    user: voter
  }
  if (WORK_ORDER_REPAIR_TYPES.includes(type)) {
    return { ...base, role: 'diagnosis' }
  }
  if (type === WORK_ORDER_TYPES.REGISTER) {
    return { ...base, role: 'register', ..._registerMove(part) }
  }
  if (type === WORK_ORDER_TYPES.MOVE) {
    return {
      ...base,
      role: 'move',
      fromLocation: part.info?.location ?? null,
      toLocation: info.location ?? null,
      fromStatus: part.info?.status ?? null,
      toStatus: tank ? tank.status : (info.deviceStatus ?? null),
      ...(device.deviceType === 'miner'
        ? {
            fromContainer: part.info?.container ?? null,
            fromPos: part.info?.pos ?? null,
            toContainer: placement.container ?? null,
            toPos: placement.pos ?? null
          }
        : _seatTrail(tank))
    }
  }
  return null
}

// Batch sibling of createWorkOrder: one work order whose partsMoves carries every device.
async function createWorkOrdersBatch (ctx, req) {
  const { type, devices, info: extraInfo, ...rest } = req.body

  for (const device of devices) {
    if (!WORK_ORDER_VALID_DEVICE_TYPES.includes(device.deviceType)) {
      const err = new Error('ERR_INVALID_DEVICE_TYPE')
      err.statusCode = 400
      throw err
    }
  }

  if (type === WORK_ORDER_TYPES.HBM) {
    if (devices.length !== 1) throw _badRequest('ERR_WO_HBM_SINGLE_PART_ONLY')
    _assertHbmDeviceType(type, devices[0].deviceType)
  }

  const voter = req._info.user.metadata.email
  const woId = randomUUID()
  const ts = Date.now()

  // A MicroBT repair is about the miner, and `devices` carries the spare parts
  // swapped into it — so devices[0] is a part, not the subject. The rack still
  // demands root device* fields, so they come from info.minerIdentifier here and
  // the parts stay confined to partsMoves.
  const isMinerRepair = type === WORK_ORDER_TYPES.MICROBT_MINER
  const hasRepairMinerIdentifier = isMinerRepair && Boolean(extraInfo?.minerIdentifier)
  const minerToRepair = hasRepairMinerIdentifier
    ? await resolveThingByIdentifier(ctx, extraInfo.minerIdentifier)
    : null
  if (hasRepairMinerIdentifier && !minerToRepair) throw _badRequest('ERR_PART_NOT_FOUND')

  // Everywhere else a batch is homogeneous, so the first device is the summary
  // used by the thing-side validator, RMA export, and single-device views.
  const summary = minerToRepair
    ? {
        deviceType: 'miner',
        deviceModel: minerToRepair.type ?? devices[0].deviceModel,
        deviceIdentifier: minerToRepair.info?.serialNum ?? minerToRepair.code ?? extraInfo.minerIdentifier
      }
    : devices[0]

  const info = {
    type,
    ...rest,
    ...extraInfo,
    deviceType: summary.deviceType,
    deviceModel: summary.deviceModel,
    deviceIdentifier: summary.deviceIdentifier,
    deviceCount: devices.length,
    createdBy: voter,
    createdAt: ts
  }

  const resolved = []
  for (const device of devices) {
    const part = await resolveThingByIdentifier(ctx, device.deviceIdentifier)
    if (!part) {
      const err = new Error('ERR_PART_NOT_FOUND')
      err.statusCode = 400
      throw err
    }
    resolved.push({ device, part })
  }

  const deviceCode = minerToRepair?.code ?? resolved[0]?.part.code
  if (deviceCode) info.deviceCode = deviceCode

  if (type === WORK_ORDER_TYPES.HBM) {
    const devicePos = await _hbmWorkOrderSeat(ctx, devices[0].deviceType, resolved[0].part)
    if (devicePos !== null) info.devicePos = devicePos
  }

  const movingIds = new Set(resolved.map(r => r.part.id))
  const usedIds = new Set()
  for (const entry of resolved) {
    if (!entry.device.replacementIdentifier) continue
    entry.replacement = await _resolveReplacement(ctx, {
      type,
      deviceType: entry.device.deviceType,
      part: entry.part,
      toLocation: info.location,
      identifier: entry.device.replacementIdentifier,
      movingIds,
      usedIds
    })
  }

  const isMove = type === WORK_ORDER_TYPES.MOVE && info.location != null
  if (isMove) {
    const hbm = await getHbmConfig(ctx)
    for (const entry of resolved) {
      entry.tank = resolveTankMove(hbm, entry.part, info.location, entry.device.pos, info.deviceStatus)
      entry.placement = _minerPlacementInfo(entry.device.deviceType, info.location, entry.device)
    }
    const placements = resolved
      .filter(entry => entry.tank?.entersTank)
      .map(entry => ({ part: entry.part, pos: entry.tank.toPos }))
    if (placements.length) await assertPlacementsFree(ctx, hbm, placements)
  }

  const partsMoves = []
  for (const { device, part, replacement, tank = null, placement = {} } of resolved) {
    const toStatus = tank ? tank.status : info.deviceStatus
    const move = _buildPartsMove(type, part, device, info, voter, ts, placement, tank)
    if (move) partsMoves.push(move)
    // Move WOs auto-close, so relocate each part here or it never happens.
    // The part rack rejects a location change that omits workOrderId (ERR_PART_MOVE_REQUIRES_WO).
    if (type === WORK_ORDER_TYPES.MOVE && info.location != null) {
      const partResults = await submitWorkOrderAction(ctx, req, 'updateThing', {
        id: part.id,
        info: {
          location: info.location,
          workOrderId: woId,
          ...(toStatus ? { status: toStatus } : {}),
          ...placement,
          ...tank?.info
        }
      }, part.rack, { elevateRackWrite: part.type })
      assertActionApplied(partResults, 'ERR_PART_MOVE_PUSH_FAILED')
      partsMoves.push(...await _moveAttachedParts(ctx, req, {
        miner: part, deviceType: device.deviceType, toLocation: info.location, woId, voter, ts
      }))
    }
    if (replacement) {
      partsMoves.push(_buildReplacementMove(replacement, part, voter, ts))
      const replacementResults = await submitWorkOrderAction(ctx, req, 'updateThing', {
        id: replacement.thing.id,
        info: _replacementInfo(replacement, woId)
      }, replacement.thing.rack, { elevateRackWrite: replacement.thing.type })
      assertActionApplied(replacementResults, 'ERR_WO_REPLACEMENT_PUSH_FAILED')
    }
  }

  // MicroBT repair WOs list only the repaired parts as devices; the miner
  // itself rides in info.minerIdentifier, so its status change lands here.
  if (minerToRepair && info.deviceStatus) {
    partsMoves.push({
      partId: minerToRepair.id,
      partCode: minerToRepair.code,
      role: 'status_change',
      fromStatus: minerToRepair.info?.status ?? null,
      toStatus: info.deviceStatus,
      ts,
      user: voter
    })
    const minerResults = await submitWorkOrderAction(ctx, req, 'updateThing', { id: minerToRepair.id, info: { status: info.deviceStatus, workOrderId: woId } }, minerToRepair.rack, { elevateRackWrite: minerToRepair.type })
    assertActionApplied(minerResults, 'ERR_PART_MOVE_PUSH_FAILED')
  }

  info.partsMoves = partsMoves

  await assertActionsExecuted(ctx, req, 'ERR_WO_DEVICE_UPDATE_FAILED')

  return submitWorkOrderAction(ctx, req, 'registerThing', { id: woId, info })
}

function _formatMacAddress (mac) {
  if (!mac) return null
  const raw = String(mac).trim().toUpperCase()
  const hex = raw.replace(/[:-]/g, '')
  if (/^[0-9A-F]{12}$/.test(hex)) return hex.match(/.{2}/g).join(':')
  return raw
}

async function _appendWorkOrderNote (ctx, req, woId, text) {
  const rackId = await getWorkOrderRackId(ctx)
  await ctx.dataProxy.requestData('saveThingComment', {
    rackId,
    thingId: woId,
    comment: text,
    user: req._info.user.metadata.email,
    kind: WORK_ORDER_NOTE_KIND
  }, (res, arr) => { arr.push(res) })
}

async function _pushMinerMacAddress (ctx, req, miner, macAddress, woId) {
  const results = await submitWorkOrderAction(ctx, req, 'updateThing', {
    id: miner.id,
    info: { macAddress, workOrderId: woId }
  }, miner.rack, { elevateRackWrite: miner.type })
  assertActionApplied(results, 'ERR_WO_MINER_MAC_SYNC_FAILED')
  const ids = results.map(r => r?.id).filter(Boolean)
  await assertActionsExecuted(ctx, req, 'ERR_WO_MINER_MAC_SYNC_FAILED', ids)
}

const STRICT_MAC_RX = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/

// A MAC exists on exactly one physical board, so once the board is verified
// attached to this WO's miner, any other miner on the same rack still
// recording that MAC is a leftover from the board's previous life. Clear those
// records so the rack's uniqueness check lets the reassignment through. Only
// same-rack holders matter: the rack validates uniqueness against its own
// things alone, so a match elsewhere never caused the refusal.
async function _reclaimMinerMacAddress (ctx, req, wo, miner, macAddress) {
  if (!STRICT_MAC_RX.test(macAddress)) return false

  const pattern = `^${macAddress.split(':').map(escapeRegex).join('[:-]')}$`
  const results = await ctx.dataProxy.requestData('listThings', {
    query: {
      tags: 't-miner',
      'info.macAddress': { $regex: pattern, $options: 'i' }
    }
  })
  const holders = flattenRpcResults(results).filter(t =>
    t?.rack === miner.rack && t.id !== miner.id &&
    _formatMacAddress(t.info?.macAddress) === macAddress)
  if (!holders.length) return false

  const clearIds = []
  for (const holder of holders) {
    const cleared = await submitWorkOrderAction(ctx, req, 'updateThing', {
      id: holder.id,
      info: { macAddress: null, workOrderId: wo.id }
    }, holder.rack, { elevateRackWrite: holder.type })
    assertActionApplied(cleared, 'ERR_WO_MINER_MAC_SYNC_FAILED')
    clearIds.push(...cleared.map(r => r?.id).filter(Boolean))
  }
  await assertActionsExecuted(ctx, req, 'ERR_WO_MINER_MAC_SYNC_FAILED', clearIds)

  await _pushMinerMacAddress(ctx, req, miner, macAddress, wo.id)
  await _appendWorkOrderNote(ctx, req, wo.id,
    `MAC ${macAddress} moved to ${miner.code || miner.id}; cleared the stale record on ${holders.map(h => h.code || h.id).join(', ')}`)
  return true
}

// A miner's MAC address belongs to its control board, so a WO that records a
// controller replacement must carry the new board's MAC onto the miner record —
// otherwise Inventory keeps reporting the removed board's MAC.
async function _syncMinerMacAddress (ctx, req, woId, partsMoves) {
  if (!Array.isArray(partsMoves)) return
  const replacement = partsMoves
    .filter(m => m?.role === 'replacement' && m.deviceType === 'controller' && m.partId)
    .pop()
  if (!replacement) return

  const wo = await _loadWorkOrderByIdOrCode(ctx, woId)
  if (!wo?.info?.minerIdentifier) return

  const miner = await resolveThingByIdentifier(ctx, wo.info.minerIdentifier)
  if (!miner || !isMiner(miner)) return

  const part = await resolveThingByIdentifier(ctx, replacement.partId)
  if (!part || !isPartAttachedToMiner(part, miner)) return

  const macAddress = _formatMacAddress(part.info?.macAddress)
  if (!macAddress || macAddress === _formatMacAddress(miner.info?.macAddress)) return

  // The rack can legitimately refuse the write and that must not block the WO
  // from saving. A duplicate-MAC refusal means the board's previous miner
  // still records this MAC — reclaim it; anything else becomes a note.
  try {
    await _pushMinerMacAddress(ctx, req, miner, macAddress, wo.id)
  } catch (err) {
    let failure = err
    if (err.message.includes('ERR_THING_MACADDRESS_EXISTS')) {
      try {
        if (await _reclaimMinerMacAddress(ctx, req, wo, miner, macAddress)) return
      } catch (retryErr) {
        failure = retryErr
      }
    }
    await _appendWorkOrderNote(ctx, req, wo.id,
      `Miner ${miner.code || miner.id} MAC address was not updated to ${macAddress}: ${failure.message}`)
  }
}

// A missing WO is left to the rack, which reports ERR_THING_NOTFOUND as before.
async function _assertUnlocked (ctx, id) {
  assertWorkOrderUnlocked(await loadWorkOrder(ctx, id))
}

// WO writes are queued actions. Waiting for the outcome lets a rack refusal,
// such as a failed close check, reach the caller as a 400.
async function _submitWorkOrderUpdateConfirmed (ctx, req, info, errCode) {
  const results = await submitWorkOrderAction(ctx, req, 'updateThing', { id: req.params.id, info })
  assertActionApplied(results, errCode)
  const ids = results.map(r => r?.id).filter(id => id !== null && id !== undefined)
  await assertActionsExecuted(ctx, req, errCode, ids, { strict: true })
  return results
}

async function updateWorkOrder (ctx, req) {
  await _assertUnlocked(ctx, req.params.id)
  const { info: extraInfo, ...body } = req.body
  const info = { ...body, ...extraInfo }
  const changed = await changeWorkOrderPart(ctx, req, info)
  if (changed) return changed
  // confirmedIssues may be set on a closed WO, where the rack can refuse it.
  const confirmed = info.confirmedIssues !== undefined
  const results = confirmed
    ? await _submitWorkOrderUpdateConfirmed(ctx, req, info, 'ERR_WO_UPDATE_FAILED')
    : await submitWorkOrderAction(ctx, req, 'updateThing', { id: req.params.id, info })
  clearRepairDashboardCache(ctx)
  if (confirmed || !(results || []).some(r => r?.errors?.length)) {
    await _syncMinerMacAddress(ctx, req, req.params.id, info.partsMoves)
  }
  return results
}

// The rack stamps closedAt and runs the repair close checks.
async function closeWorkOrder (ctx, req) {
  await _assertUnlocked(ctx, req.params.id)
  const info = { status: 'closed' }
  if (req.body?.finalResult) info.finalResult = req.body.finalResult
  const results = await _submitWorkOrderUpdateConfirmed(ctx, req, info, 'ERR_WO_CLOSE_FAILED')
  clearRepairDashboardCache(ctx)
  return results
}

async function cancelWorkOrder (ctx, req) {
  await _assertUnlocked(ctx, req.params.id)
  const info = { status: 'cancelled' }
  if (req.body?.reason) info.cancelReason = req.body.reason
  return submitWorkOrderAction(ctx, req, 'updateThing', { id: req.params.id, info })
}

async function reopenWorkOrder (ctx, req) {
  await _assertUnlocked(ctx, req.params.id)
  // The rack clears closedAt.
  const info = { status: 'open' }
  if (req.body?.reason) info.reopenReason = req.body.reason
  const results = await submitWorkOrderAction(ctx, req, 'updateThing', { id: req.params.id, info })
  clearRepairDashboardCache(ctx)
  return results
}

async function assignWorkOrder (ctx, req) {
  await _assertUnlocked(ctx, req.params.id)
  return submitWorkOrderAction(ctx, req, 'updateThing', {
    id: req.params.id,
    info: { assignedTo: req.body.assignedTo }
  })
}

// The rack only accepts lock and unlock as an update carrying info.locked
// alone, and stamps lockedBy / lockedAt itself from the voter. Waiting for
// the outcome lets the loser of two concurrent locks see the rack's refusal.
async function _setWorkOrderLock (ctx, req, locked) {
  const wo = await loadWorkOrder(ctx, req.params.id)
  if (!wo) {
    const err = new Error('ERR_WORK_ORDER_NOT_FOUND')
    err.statusCode = 404
    throw err
  }
  if (locked) assertWorkOrderUnlocked(wo)
  return _submitWorkOrderUpdateConfirmed(ctx, req, { locked }, locked ? 'ERR_WO_LOCK_FAILED' : 'ERR_WO_UNLOCK_FAILED')
}

async function lockWorkOrder (ctx, req) {
  return _setWorkOrderLock(ctx, req, true)
}

async function unlockWorkOrder (ctx, req) {
  return _setWorkOrderLock(ctx, req, false)
}

function _buildWorkOrderQuery (qs) {
  const query = qs.query
    ? parseJsonQueryParam(qs.query, 'ERR_QUERY_INVALID_JSON')
    : {}
  query.type = WORK_ORDER_THING_TYPE
  if (qs.assignee) query['info.assignedTo'] = qs.assignee
  if (qs.creator) query['info.createdBy'] = qs.creator
  if (qs.partId) query['info.partsMoves.partCode'] = qs.partId
  if (qs.status) query['info.status'] = qs.status
  if (qs.type != null) query['info.type'] = qs.type
  if (qs.from || qs.to) {
    query['info.createdAt'] = {}
    if (qs.from) query['info.createdAt'].$gte = qs.from
    if (qs.to) query['info.createdAt'].$lte = qs.to
  }
  if (qs.q) {
    const escaped = escapeRegex(qs.q)
    query.$or = [
      { code: { $regex: escaped } },
      { 'info.issue': { $regex: escaped, $options: 'i' } },
      { 'info.createdBy': { $regex: escaped, $options: 'i' } },
      { 'info.assignedTo': { $regex: escaped, $options: 'i' } }
    ]
  }
  return query
}

async function _serialNumClause (ctx, serialNum) {
  const part = await resolveThingByIdentifier(ctx, serialNum)
  return {
    $or: [
      { 'info.deviceIdentifier': { $in: [...new Set([serialNum, part?.id, part?.code, part?.info?.serialNum, part?.info?.macAddress].filter(Boolean))] } },
      ...(part ? [{ 'info.partsMoves.partId': part.id }] : [])
    ]
  }
}

async function listWorkOrders (ctx, req) {
  const query = _buildWorkOrderQuery(req.query)
  if (req.query.serialNum) {
    query.$and = [...(query.$and ?? []), await _serialNumClause(ctx, req.query.serialNum)]
  }
  const fields = req.query.fields && parseJsonQueryParam(req.query.fields, 'ERR_FIELDS_INVALID_JSON')
  const page = await listThingsWithCount(ctx, query, {
    offset: req.query.offset ?? 0,
    limit: req.query.limit ?? 100,
    sort: req.query.sort && parseJsonQueryParam(req.query.sort, 'ERR_SORT_INVALID_JSON'),
    fields
  })
  // A projection may have left the lock fields out on purpose; defaulting
  // them would then report a locked WO as unlocked.
  if (!fields) page.data.forEach(withLockFields)
  return page
}

async function getWorkOrder (ctx, req) {
  const params = { query: { id: req.params.id, type: WORK_ORDER_THING_TYPE } }
  const results = await ctx.dataProxy.requestData('listThings', params)
  const flat = flattenRpcResults(results)
  if (!flat.length) {
    const err = new Error('ERR_WORK_ORDER_NOT_FOUND')
    err.statusCode = 404
    throw err
  }
  const wo = flat[0]
  // WOs created before deviceCode was stored only carry the identifier, so
  // resolve the code here to keep the detail response uniform for the UI.
  const identifier = wo.info?.minerIdentifier ?? wo.info?.deviceIdentifier
  if (!wo.info?.deviceCode && identifier) {
    const part = await resolveThingByIdentifier(ctx, identifier).catch(() => null)
    if (part?.code) wo.info.deviceCode = part.code
  }
  return withLockFields(wo)
}

async function appendWorkLogEntry (ctx, req) {
  const rackId = await getWorkOrderRackId(ctx)

  const wo = await ctx.dataProxy.requestData('listThings', {
    query: { id: req.params.id, type: WORK_ORDER_THING_TYPE }
  })
  const found = flattenRpcResults(wo)[0]
  if (!found) {
    const err = new Error('ERR_WORK_ORDER_NOT_FOUND')
    err.statusCode = 404
    throw err
  }
  assertWorkOrderUnlocked(found)
  if (WORK_ORDER_TERMINAL_STATUSES.includes(found.info?.status)) {
    const err = new Error('ERR_WO_INVALID_STATUS_TRANSITION')
    err.statusCode = 400
    throw err
  }

  return ctx.dataProxy.requestData('saveThingComment', {
    rackId,
    thingId: req.params.id,
    comment: req.body.text,
    user: req._info.user.metadata.email
  }, (res, arr) => {
    if (res?.error) arr.push({ error: res.error })
    else arr.push(res)
  })
}

async function appendWorkOrderNote (ctx, req) {
  const rackId = await getWorkOrderRackId(ctx)

  const wo = await ctx.dataProxy.requestData('listThings', {
    query: { id: req.params.id, type: WORK_ORDER_THING_TYPE }
  })
  const found = flattenRpcResults(wo)[0]
  if (!found) {
    const err = new Error('ERR_WORK_ORDER_NOT_FOUND')
    err.statusCode = 404
    throw err
  }
  assertWorkOrderUnlocked(found)

  return ctx.dataProxy.requestData('saveThingComment', {
    rackId,
    thingId: req.params.id,
    comment: req.body.text,
    user: req._info.user.metadata.email,
    kind: WORK_ORDER_NOTE_KIND
  }, (res, arr) => {
    if (res?.error) arr.push({ error: res.error })
    else arr.push(res)
  })
}

async function listWorkOrderNotes (ctx, req) {
  const results = await ctx.dataProxy.requestData('listThings', {
    query: { id: req.params.id, type: WORK_ORDER_THING_TYPE },
    commentsKind: WORK_ORDER_NOTE_KIND
  })
  const found = flattenRpcResults(results)[0]
  if (!found) {
    const err = new Error('ERR_WORK_ORDER_NOT_FOUND')
    err.statusCode = 404
    throw err
  }

  return (found.comments || [])
    .filter((c) => c?.kind === WORK_ORDER_NOTE_KIND)
    .sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0))
    .map(({ id, ts, comment, user }) => ({ id, ts, text: comment, user }))
}

async function _loadWorkOrderByIdOrCode (ctx, idOrCode) {
  const params = {
    query: {
      type: WORK_ORDER_THING_TYPE,
      $or: [{ id: idOrCode }, { code: idOrCode }]
    }
  }
  const results = await ctx.dataProxy.requestData('listThings', params)
  return flattenRpcResults(results)[0] || null
}

async function exportWorkOrder (ctx, req, rep) {
  const { format } = req.query
  if (format !== 'csv') {
    return rep.status(501).send({
      statusCode: 501,
      error: 'Not Implemented',
      message: `ERR_EXPORT_FORMAT_NOT_IMPLEMENTED:${format}`
    })
  }

  const wo = await _loadWorkOrderByIdOrCode(ctx, req.params.id)
  if (!wo) {
    const err = new Error('ERR_WORK_ORDER_NOT_FOUND')
    err.statusCode = 404
    throw err
  }

  const filename = wo.code || wo.id
  rep.header('content-type', 'text/csv; charset=utf-8')
  rep.header('content-disposition', `attachment; filename="${filename}.csv"`)
  return rep.send(renderWorkOrderCsv(wo))
}

async function _loadWorkOrdersByIdsOrCodes (ctx, idsParam) {
  const ids = idsParam.split(',').map(s => s.trim()).filter(Boolean)
  const params = {
    query: {
      type: WORK_ORDER_THING_TYPE,
      $or: [{ id: { $in: ids } }, { code: { $in: ids } }]
    }
  }
  const results = await ctx.dataProxy.requestData('listThings', params)
  return flattenRpcResults(results)
}

async function exportWorkOrdersRma (ctx, req, rep) {
  const wos = (await _loadWorkOrdersByIdsOrCodes(ctx, req.query.ids))
    .filter(wo => wo?.info?.type === WORK_ORDER_TYPES.MICROBT_MINER)
  const partIds = [...new Set(wos.flatMap(wo => (wo.info.partsMoves || []).map(m => m.partId)).filter(Boolean))]
  const parts = partIds.length
    ? flattenRpcResults(await ctx.dataProxy.requestData('listThings', { query: { id: { $in: partIds } }, limit: partIds.length }))
    : []

  rep.header('content-type', 'text/csv; charset=utf-8')
  rep.header('content-disposition', 'attachment; filename="rma.csv"')
  return rep.send(renderRmaCsv(wos, parts))
}

// Bulk sibling of exportWorkOrder: N ids, one combined CSV, so a large list-page
// selection downloads as a single file instead of one browser download per WO.
async function exportWorkOrdersBulk (ctx, req, rep) {
  const wos = await _loadWorkOrdersByIdsOrCodes(ctx, req.query.ids)
  if (!wos.length) {
    const err = new Error('ERR_WORK_ORDERS_NOT_FOUND')
    err.statusCode = 404
    throw err
  }

  rep.header('content-type', 'text/csv; charset=utf-8')
  rep.header('content-disposition', 'attachment; filename="work-orders.csv"')
  return rep.send(renderWorkOrdersBulkCsv(wos))
}

async function getWorkOrderAudit (ctx, req) {
  const payload = {
    logType: 'info',
    limit: req.query.limit ?? 100,
    offset: req.query.offset ?? 0,
    start: req.query.start,
    end: req.query.end,
    query: { 'thing.id': req.params.id }
  }
  const results = await ctx.dataProxy.requestData('getHistoricalLogs', payload)
  return flattenRpcResults(results)
}

function getConfirmedIssues () {
  return WORK_ORDER_CONFIRMED_ISSUES
}

module.exports = {
  createWorkOrder,
  createWorkOrdersBatch,
  listWorkOrders,
  getWorkOrder,
  updateWorkOrder,
  closeWorkOrder,
  cancelWorkOrder,
  reopenWorkOrder,
  assignWorkOrder,
  lockWorkOrder,
  unlockWorkOrder,
  appendWorkLogEntry,
  appendWorkOrderNote,
  listWorkOrderNotes,
  getWorkOrderAudit,
  exportWorkOrder,
  exportWorkOrdersRma,
  exportWorkOrdersBulk,
  getConfirmedIssues
}
