'use strict';

const { db, withTransaction } = require('../../db');
const { env } = require('../../config/env');
const ApiError = require('../../utils/ApiError');
const logger = require('../../utils/logger');
const { generatePublicId } = require('../../utils/ids');
const { paginated } = require('../../utils/pagination');
const { enqueueForIncident } = require('../notifications/notifications.service');
const { isMonitorSuppressed } = require('../operations/maintenanceWindows.service');
const { tryLinkToParent } = require('../intelligence/grouping.service');
const { ensureAnalysis } = require('../intelligence/ai.service');

/**
 * Deterministic dedupe key for a monitor's down-state incidents. The UNIQUE
 * (organization_id, dedupe_key, status) constraint on `incidents` prevents more
 * than one OPEN row for the same monitor at once. On resolution the key is
 * rotated (see rotatedDedupeKey) so historical resolved rows never collide with
 * a new open incident.
 */
function activeDedupeKey(monitorId) {
  return `monitor:${monitorId}:down`;
}

/**
 * A dedupe key with a per-resolution suffix. Applied when resolving so past
 * resolved rows do not collide with future incidents on the same monitor.
 */
function rotatedDedupeKey(monitorId) {
  return `monitor:${monitorId}:down:r${Date.now()}`;
}

function toPublicIncident(row) {
  return {
    id: row.public_id,
    monitorId: row.monitor_public_id ?? null,
    projectId: row.project_public_id ?? null,
    title: row.title,
    status: row.status,
    severity: row.severity,
    cause: row.cause ?? null,
    parentIncidentId: row.parent_incident_public_id ?? null,
    childCount: row.child_count ?? 0,
    startedAt: row.started_at,
    lastTriggeredAt: row.last_triggered_at,
    resolvedAt: row.resolved_at,
    occurrenceCount: row.occurrence_count,
    resolutionNote: row.resolution_note ?? null,
  };
}

/**
 * Records a timeline event for an incident. Best-effort; failures are logged
 * but not thrown so evaluation still succeeds.
 */
async function recordEvent(conn, { incidentId, organizationId, eventType, fromStatus, toStatus, message, metadata }) {
  try {
    await conn.query(
      `INSERT INTO incident_events
         (incident_id, organization_id, event_type, from_status, to_status, message, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        incidentId,
        organizationId,
        eventType,
        fromStatus ?? null,
        toStatus ?? null,
        message ?? null,
        metadata ? JSON.stringify(metadata) : null,
      ]
    );
  } catch (error) {
    logger.warn('Failed to record incident event', { message: error.message, eventType });
  }
}

/**
 * Evaluates incident state for a monitor after a check result has been
 * persisted. Opens a new incident (or increments an existing one) once
 * INCIDENT_FAILURE_THRESHOLD consecutive failures have occurred, and resolves
 * an open incident once INCIDENT_RECOVERY_THRESHOLD consecutive successes have
 * occurred. Idempotent: safe to call from a retried check job.
 *
 * @param {object} params
 * @param {number} params.monitorId internal monitor id
 * @param {number} params.organizationId
 * @returns {Promise<{ action: 'none'|'opened'|'incremented'|'resolved', incidentId?: number }>}
 */
async function evaluateAfterCheck({ monitorId, organizationId }) {
  const failureN = env.INCIDENT_FAILURE_THRESHOLD;
  const successM = env.INCIDENT_RECOVERY_THRESHOLD;
  const windowSize = Math.max(failureN, successM);

  const result = await withTransaction(async (conn) => {
    // Serialize concurrent evaluations for this monitor.
    const [monitorRows] = await conn.query(
      `SELECT id, organization_id, project_id, name, regions FROM monitors WHERE id = ? FOR UPDATE`,
      [monitorId]
    );
    const monitor = monitorRows[0];
    if (!monitor) return { action: 'none' };

    // Phase 19 — quorum evaluation for multi-region monitors.
    const configuredRegions = parseRegionsJson(monitor.regions);
    if (configuredRegions && configuredRegions.length > 1) {
      return evaluateQuorum({
        conn,
        monitor,
        monitorId,
        organizationId,
        configuredRegions,
        failureN,
        successM,
      });
    }

    // Load the last window results in reverse-chronological order.
    const [resultRows] = await conn.query(
      `SELECT status FROM monitor_check_results
       WHERE monitor_id = ?
       ORDER BY id DESC
       LIMIT ?`,
      [monitorId, windowSize]
    );
    const latestStatus = resultRows[0]?.status;
    if (!latestStatus) return { action: 'none' };

    // Look up an existing open incident for this monitor.
    const [openRows] = await conn.query(
      `SELECT * FROM incidents
       WHERE organization_id = ? AND dedupe_key = ? AND status <> 'resolved'
       LIMIT 1`,
      [organizationId, activeDedupeKey(monitorId)]
    );
    const openIncident = openRows[0];

    // --- Failure path ---
    if (latestStatus !== 'success') {
      // Only open if the last N results are all non-success and we have at least N.
      const lastN = resultRows.slice(0, failureN).map((r) => r.status);
      const allFailing = lastN.length >= failureN && lastN.every((s) => s !== 'success');

      if (openIncident) {
        // Increment occurrence count and refresh last_triggered_at.
        await conn.query(
          `UPDATE incidents
           SET occurrence_count = occurrence_count + 1,
               last_triggered_at = UTC_TIMESTAMP(3)
           WHERE id = ?`,
          [openIncident.id]
        );
        await recordEvent(conn, {
          incidentId: openIncident.id,
          organizationId,
          eventType: 'failure_recorded',
          message: `Failure (${latestStatus}) recorded`,
        });
        return { action: 'incremented', incidentId: openIncident.id };
      }

      if (!allFailing) {
        return { action: 'none' };
      }

      // Phase 16: honor active maintenance windows. Do not open a new
      // incident for a monitor that is explicitly down for maintenance.
      // Recovery still works normally (an already-open incident resolves
      // once the monitor recovers, regardless of windows).
      // Reuse the transaction connection to avoid pool starvation under
      // concurrent incident evaluations.
      const suppressed = await isMonitorSuppressed(
        { organizationId, projectId: monitor.project_id, monitorId },
        conn
      );
      if (suppressed) {
        logger.info('Incident open suppressed by maintenance window', {
          organizationId,
          monitorId,
        });
        return { action: 'none' };
      }

      // Open a new incident. UNIQUE (org, dedupe_key, status) prevents
      // concurrent duplicates; the FOR UPDATE above already serialized us.
      // Phase 20: try to link into a parent group if a sibling incident
      // opened in the same project within RELATED_WINDOW_MINUTES.
      const publicId = generatePublicId();
      const title = `${monitor.name} is failing`;
      const [insert] = await conn.query(
        `INSERT INTO incidents
           (public_id, organization_id, project_id, monitor_id, dedupe_key, title,
            severity, status, started_at, last_triggered_at, occurrence_count)
         VALUES (?, ?, ?, ?, ?, ?, 'high', 'open', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), ?)`,
        [
          publicId,
          organizationId,
          monitor.project_id,
          monitorId,
          activeDedupeKey(monitorId),
          title,
          failureN,
        ]
      );
      // Phase 20 — attempt to group this incident under a recent sibling.
      const parentId = await tryLinkToParent(conn, {
        id: insert.insertId,
        organization_id: organizationId,
        project_id: monitor.project_id,
      });
      await recordEvent(conn, {
        incidentId: insert.insertId,
        organizationId,
        eventType: 'incident_opened',
        toStatus: 'open',
        message: `Opened after ${failureN} consecutive failures`,
        metadata: parentId ? { parentIncidentId: parentId } : undefined,
      });
      logger.warn('Incident opened', { monitorId, incidentId: insert.insertId, publicId });
      return { action: 'opened', incidentId: insert.insertId };
    }

    // --- Success / recovery path ---
    if (!openIncident) {
      return { action: 'none' };
    }
    const lastM = resultRows.slice(0, successM).map((r) => r.status);
    const allRecovered = lastM.length >= successM && lastM.every((s) => s === 'success');
    if (!allRecovered) {
      return { action: 'none' };
    }

    // Rotate dedupe_key so historical resolved rows never collide with a future
    // open incident on this same monitor (the UNIQUE key includes status).
    await conn.query(
      `UPDATE incidents
       SET status = 'resolved',
           resolved_at = UTC_TIMESTAMP(3),
           dedupe_key = ?
       WHERE id = ?`,
      [rotatedDedupeKey(monitorId), openIncident.id]
    );
    await recordEvent(conn, {
      incidentId: openIncident.id,
      organizationId,
      eventType: 'incident_resolved',
      fromStatus: openIncident.status,
      toStatus: 'resolved',
      message: `Resolved after ${successM} consecutive successes`,
    });
    logger.info('Incident resolved', { monitorId, incidentId: openIncident.id });
    return { action: 'resolved', incidentId: openIncident.id };
  });

  // Notification enqueue happens AFTER commit so the delivery rows never
  // outlive a rolled-back incident change. Failures here must not break the
  // incident lifecycle -> caught and logged.
  if (result.action === 'opened' || result.action === 'resolved') {
    try {
      await enqueueForIncident({
        incidentId: result.incidentId,
        organizationId,
        eventType: result.action === 'opened' ? 'incident_opened' : 'incident_resolved',
      });
    } catch (error) {
      logger.error('Notification enqueue failed', {
        incidentId: result.incidentId,
        message: error.message,
      });
    }
    // Phase 20 — attach an AI root-cause suggestion when the incident
    // opens. Runs async relative to the incident commit; failures are
    // isolated so a bad provider can't block incident creation.
    if (result.action === 'opened') {
      ensureAnalysis(result.incidentId).catch((error) => {
        logger.warn('AI analysis failed', {
          incidentId: result.incidentId,
          message: error.message,
        });
      });
    }
  }

  return result;
}

// -----------------------------------------------------------------------------
// Read API used by the controller.
// -----------------------------------------------------------------------------

/**
 * Lists incidents in an organization, paginated. Optional filters: status,
 * monitorId (public id), projectId (public id).
 */
async function listInOrg(organizationId, pagination, filters = {}) {
  const where = ['i.organization_id = ?'];
  const params = [organizationId];

  if (filters.status) {
    where.push('i.status = ?');
    params.push(filters.status);
  }
  if (filters.monitorId) {
    where.push('m.public_id = ?');
    params.push(filters.monitorId);
  }
  if (filters.projectId) {
    where.push('p.public_id = ?');
    params.push(filters.projectId);
  }
  const whereSql = where.join(' AND ');

  const [countRows] = await db.query(
    `SELECT COUNT(*) AS total
     FROM incidents i
     LEFT JOIN monitors m ON m.id = i.monitor_id
     LEFT JOIN projects p ON p.id = i.project_id
     WHERE ${whereSql}`,
    params
  );
  const total = countRows[0].total;

  const [rows] = await db.query(
    `SELECT i.*, m.public_id AS monitor_public_id, p.public_id AS project_public_id,
            parent.public_id AS parent_incident_public_id,
            (SELECT COUNT(*) FROM incidents c WHERE c.parent_incident_id = i.id) AS child_count
     FROM incidents i
     LEFT JOIN monitors m ON m.id = i.monitor_id
     LEFT JOIN projects p ON p.id = i.project_id
     LEFT JOIN incidents parent ON parent.id = i.parent_incident_id
     WHERE ${whereSql}
     ORDER BY i.last_triggered_at DESC, i.id DESC
     LIMIT ? OFFSET ?`,
    [...params, pagination.limit, pagination.offset]
  );
  return paginated(rows.map(toPublicIncident), pagination, total);
}

/**
 * Loads a single incident constrained to the caller's organization. Includes
 * the incident's timeline events.
 */
async function getInOrg(organizationId, incidentPublicId) {
  const [rows] = await db.query(
    `SELECT i.*, m.public_id AS monitor_public_id, p.public_id AS project_public_id,
            parent.public_id AS parent_incident_public_id,
            (SELECT COUNT(*) FROM incidents c WHERE c.parent_incident_id = i.id) AS child_count
     FROM incidents i
     LEFT JOIN monitors m ON m.id = i.monitor_id
     LEFT JOIN projects p ON p.id = i.project_id
     LEFT JOIN incidents parent ON parent.id = i.parent_incident_id
     WHERE i.public_id = ? AND i.organization_id = ?
     LIMIT 1`,
    [incidentPublicId, organizationId]
  );
  if (rows.length === 0) {
    throw ApiError.notFound('Incident not found');
  }
  const incident = rows[0];
  const [events] = await db.query(
    `SELECT event_type, from_status, to_status, message, metadata, created_at
     FROM incident_events
     WHERE incident_id = ?
     ORDER BY id ASC`,
    [incident.id]
  );

  // Phase 20 — attach children (one level deep) and the latest AI analysis.
  const [children] = await db.query(
    `SELECT i.public_id, i.title, i.status, i.started_at, i.resolved_at,
            m.public_id AS monitor_public_id
     FROM incidents i
     LEFT JOIN monitors m ON m.id = i.monitor_id
     WHERE i.parent_incident_id = ?
     ORDER BY i.id ASC`,
    [incident.id]
  );
  const { getLatestForIncident } = require('../intelligence/ai.service');
  const aiAnalysis = await getLatestForIncident(incident.id);

  return {
    ...toPublicIncident(incident),
    events: events.map((e) => ({
      eventType: e.event_type,
      fromStatus: e.from_status,
      toStatus: e.to_status,
      message: e.message,
      metadata: e.metadata,
      createdAt: e.created_at,
    })),
    children: children.map((c) => ({
      id: c.public_id,
      title: c.title,
      status: c.status,
      startedAt: c.started_at,
      resolvedAt: c.resolved_at,
      monitorId: c.monitor_public_id,
    })),
    aiAnalysis,
  };
}

/**
 * Phase 17 — incident lifecycle for flows.
 *
 * Flow incidents follow the same threshold model as monitors: open after
 * INCIDENT_FAILURE_THRESHOLD consecutive failing runs, resolve after
 * INCIDENT_RECOVERY_THRESHOLD consecutive successes. Dedupe key is
 * `flow:{id}:down` (vs `monitor:{id}:down`) so monitor-level and flow-level
 * incidents are independent.
 *
 * Maintenance window suppression also applies: an org- or project-scope
 * window suppresses flow-level incidents in that scope.
 */
async function evaluateAfterFlowCheck({ flowId, organizationId }) {
  const failureN = env.INCIDENT_FAILURE_THRESHOLD;
  const successM = env.INCIDENT_RECOVERY_THRESHOLD;
  const windowSize = Math.max(failureN, successM);

  const result = await withTransaction(async (conn) => {
    const [flowRows] = await conn.query(
      `SELECT id, organization_id, project_id, name FROM flows WHERE id = ? FOR UPDATE`,
      [flowId]
    );
    const flow = flowRows[0];
    if (!flow) return { action: 'none' };

    const [resultRows] = await conn.query(
      `SELECT status FROM flow_check_results
       WHERE flow_id = ? ORDER BY id DESC LIMIT ?`,
      [flowId, windowSize]
    );
    const latestStatus = resultRows[0]?.status;
    if (!latestStatus) return { action: 'none' };

    const [openRows] = await conn.query(
      `SELECT * FROM incidents
       WHERE organization_id = ? AND dedupe_key = ? AND status <> 'resolved' LIMIT 1`,
      [organizationId, `flow:${flowId}:down`]
    );
    const openIncident = openRows[0];

    if (latestStatus !== 'success') {
      const lastN = resultRows.slice(0, failureN).map((r) => r.status);
      const allFailing = lastN.length >= failureN && lastN.every((s) => s !== 'success');

      if (openIncident) {
        await conn.query(
          `UPDATE incidents
           SET occurrence_count = occurrence_count + 1,
               last_triggered_at = UTC_TIMESTAMP(3)
           WHERE id = ?`,
          [openIncident.id]
        );
        return { action: 'incremented', incidentId: openIncident.id };
      }
      if (!allFailing) return { action: 'none' };

      // Maintenance window check (same as monitors).
      const suppressed = await isMonitorSuppressed(
        { organizationId, projectId: flow.project_id, monitorId: null },
        conn
      );
      if (suppressed) {
        logger.info('Flow incident open suppressed by maintenance window', {
          organizationId,
          flowId,
        });
        return { action: 'none' };
      }

      const publicId = generatePublicId();
      const title = `${flow.name} flow is failing`;
      const [insert] = await conn.query(
        `INSERT INTO incidents
           (public_id, organization_id, project_id, monitor_id, flow_id, dedupe_key,
            title, severity, status, started_at, last_triggered_at, occurrence_count)
         VALUES (?, ?, ?, NULL, ?, ?, ?, 'high', 'open', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), ?)`,
        [publicId, organizationId, flow.project_id, flowId, `flow:${flowId}:down`, title, failureN]
      );
      await recordEvent(conn, {
        incidentId: insert.insertId,
        organizationId,
        eventType: 'incident_opened',
        toStatus: 'open',
        message: `Flow failed ${failureN} consecutive runs`,
      });
      logger.warn('Flow incident opened', { flowId, incidentId: insert.insertId, publicId });
      return { action: 'opened', incidentId: insert.insertId };
    }

    // Recovery path.
    if (!openIncident) return { action: 'none' };
    const lastM = resultRows.slice(0, successM).map((r) => r.status);
    const allRecovered = lastM.length >= successM && lastM.every((s) => s === 'success');
    if (!allRecovered) return { action: 'none' };

    await conn.query(
      `UPDATE incidents
       SET status = 'resolved', resolved_at = UTC_TIMESTAMP(3),
           dedupe_key = ?
       WHERE id = ?`,
      [`flow:${flowId}:down:r${Date.now()}`, openIncident.id]
    );
    await recordEvent(conn, {
      incidentId: openIncident.id,
      organizationId,
      eventType: 'incident_resolved',
      fromStatus: openIncident.status,
      toStatus: 'resolved',
      message: `Flow recovered after ${successM} consecutive successes`,
    });
    logger.info('Flow incident resolved', { flowId, incidentId: openIncident.id });
    return { action: 'resolved', incidentId: openIncident.id };
  });

  if (result.action === 'opened' || result.action === 'resolved') {
    try {
      await enqueueForIncident({
        incidentId: result.incidentId,
        organizationId,
        eventType: result.action === 'opened' ? 'incident_opened' : 'incident_resolved',
      });
    } catch (error) {
      logger.error('Flow notification enqueue failed', {
        incidentId: result.incidentId,
        message: error.message,
      });
    }
  }
  return result;
}

// -----------------------------------------------------------------------------
// Phase 19 — Multi-region quorum evaluation.
// -----------------------------------------------------------------------------

/**
 * Evaluates incident state for a monitor configured with multiple regions.
 *
 * For each configured region we take its last N results. A region is "failing"
 * when its most recent N results were all non-success. A region is
 * "recovering" when its most recent M results were all success.
 *
 * Quorum = floor(regionCount / 2) + 1. A majority of regions failing opens an
 * incident; a majority recovering resolves. This matches the roadmap acceptance
 * criterion: "incidents open only when a majority of regions fail by default".
 *
 * Partial-outage visibility is captured in incident metadata so operators can
 * see which specific regions are down.
 */
async function evaluateQuorum({
  conn,
  monitor,
  monitorId,
  organizationId,
  configuredRegions,
  failureN,
  successM,
}) {
  const regionCount = configuredRegions.length;
  const quorum = Math.floor(regionCount / 2) + 1;
  const perRegionWindow = Math.max(failureN, successM);
  // Pull enough rows to cover every region's window with headroom.
  const fetchLimit = perRegionWindow * regionCount * 2;

  const [rows] = await conn.query(
    `SELECT region, status, id FROM monitor_check_results
     WHERE monitor_id = ? ORDER BY id DESC LIMIT ?`,
    [monitorId, fetchLimit]
  );
  if (rows.length === 0) return { action: 'none' };

  const perRegion = new Map(configuredRegions.map((r) => [r, []]));
  for (const row of rows) {
    const bucket = perRegion.get(row.region);
    if (!bucket) continue; // result for an un-configured region; ignore
    if (bucket.length < perRegionWindow) bucket.push(row.status);
  }

  const failingRegions = [];
  const recoveringRegions = [];
  for (const region of configuredRegions) {
    const history = perRegion.get(region) || [];
    if (history.length >= failureN && history.slice(0, failureN).every((s) => s !== 'success')) {
      failingRegions.push(region);
    }
    if (history.length >= successM && history.slice(0, successM).every((s) => s === 'success')) {
      recoveringRegions.push(region);
    }
  }

  const [openRows] = await conn.query(
    `SELECT * FROM incidents
     WHERE organization_id = ? AND dedupe_key = ? AND status <> 'resolved' LIMIT 1`,
    [organizationId, activeDedupeKey(monitorId)]
  );
  const openIncident = openRows[0];

  if (failingRegions.length >= quorum) {
    if (openIncident) {
      await conn.query(
        `UPDATE incidents
         SET occurrence_count = occurrence_count + 1,
             last_triggered_at = UTC_TIMESTAMP(3)
         WHERE id = ?`,
        [openIncident.id]
      );
      await recordEvent(conn, {
        incidentId: openIncident.id,
        organizationId,
        eventType: 'failure_recorded',
        message: `Failing regions: ${failingRegions.join(', ')}`,
        metadata: { failingRegions, quorum },
      });
      return { action: 'incremented', incidentId: openIncident.id };
    }

    // Maintenance-window suppression.
    const suppressed = await isMonitorSuppressed(
      { organizationId, projectId: monitor.project_id, monitorId },
      conn
    );
    if (suppressed) return { action: 'none' };

    const publicId = generatePublicId();
    const title =
      failingRegions.length === regionCount
        ? `${monitor.name} is failing in all regions`
        : `${monitor.name} is failing in ${failingRegions.length}/${regionCount} regions`;
    const [insert] = await conn.query(
      `INSERT INTO incidents
         (public_id, organization_id, project_id, monitor_id, dedupe_key, title,
          severity, status, started_at, last_triggered_at, occurrence_count)
       VALUES (?, ?, ?, ?, ?, ?, 'high', 'open', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), ?)`,
      [
        publicId,
        organizationId,
        monitor.project_id,
        monitorId,
        activeDedupeKey(monitorId),
        title,
        failureN,
      ]
    );
    await recordEvent(conn, {
      incidentId: insert.insertId,
      organizationId,
      eventType: 'incident_opened',
      toStatus: 'open',
      message: `Quorum failed: ${failingRegions.length}/${regionCount} regions (needed ${quorum})`,
      metadata: { failingRegions, configuredRegions, quorum },
    });
    logger.warn('Quorum incident opened', {
      monitorId,
      failingRegions,
      quorum,
      regionCount,
    });
    return { action: 'opened', incidentId: insert.insertId };
  }

  // Resolution path: majority of regions are recovering AND no region is
  // currently failing (prevents a flapping "half up / half down" state from
  // bouncing the incident).
  if (!openIncident) return { action: 'none' };
  if (recoveringRegions.length >= quorum && failingRegions.length === 0) {
    await conn.query(
      `UPDATE incidents
       SET status = 'resolved', resolved_at = UTC_TIMESTAMP(3), dedupe_key = ?
       WHERE id = ?`,
      [rotatedDedupeKey(monitorId), openIncident.id]
    );
    await recordEvent(conn, {
      incidentId: openIncident.id,
      organizationId,
      eventType: 'incident_resolved',
      fromStatus: openIncident.status,
      toStatus: 'resolved',
      message: `Quorum recovered: ${recoveringRegions.length}/${regionCount} regions`,
      metadata: { recoveringRegions, configuredRegions, quorum },
    });
    return { action: 'resolved', incidentId: openIncident.id };
  }

  return { action: 'none' };
}

function parseRegionsJson(v) {
  if (v == null) return null;
  if (Array.isArray(v)) return v;
  if (typeof v === 'object') return v;
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : null;
  } catch (_e) {
    return null;
  }
}

module.exports = { evaluateAfterCheck, evaluateAfterFlowCheck, listInOrg, getInOrg };
