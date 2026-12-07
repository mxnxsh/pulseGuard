'use strict';

const logger = require('../../utils/logger');

/**
 * Related-incident grouping.
 *
 * When `tryLinkToParent(newIncident)` runs for a freshly opened incident,
 * it looks for a sibling incident in the same project that was opened in
 * the last RELATED_WINDOW_MINUTES minutes. If one exists:
 *
 *   - If the sibling itself has no parent: promote the sibling to parent and
 *     link the new incident as its child.
 *   - If the sibling is already a child of some parent: link the new
 *     incident to that same parent.
 *
 * This produces a tree exactly one level deep (parent → N children). We
 * intentionally don't try to promote children to grandparents — a two-level
 * flat tree matches how on-call teams actually think about correlated
 * outages ("these N monitors all went down in the same event").
 *
 * The function MUST be called inside the same transaction that created the
 * new incident, so the parent/child linking is atomic with the open.
 */

const RELATED_WINDOW_MINUTES = 2;

async function tryLinkToParent(conn, newIncident) {
  if (!newIncident?.id || !newIncident?.project_id) return null;

  // Find the most recent OPEN incident in the same project that:
  //   - isn't the new one,
  //   - opened within the related window,
  //   - is not itself this incident.
  const [siblings] = await conn.query(
    `SELECT id, parent_incident_id
     FROM incidents
     WHERE organization_id = ?
       AND project_id = ?
       AND id <> ?
       AND status = 'open'
       AND started_at >= DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? MINUTE)
     ORDER BY id DESC
     LIMIT 1`,
    [newIncident.organization_id, newIncident.project_id, newIncident.id, RELATED_WINDOW_MINUTES]
  );
  const sibling = siblings[0];
  if (!sibling) return null;

  // Determine the effective parent id. If the sibling is already a child,
  // reuse its parent so we don't create a 3-level chain.
  let parentId = sibling.parent_incident_id;
  if (!parentId) {
    // Promote the sibling to a standalone parent (no self-link; just leave
    // its parent_incident_id NULL and attach the new one as its child).
    parentId = sibling.id;
  }

  await conn.query(
    `UPDATE incidents SET parent_incident_id = ? WHERE id = ?`,
    [parentId, newIncident.id]
  );

  logger.info('Incident grouped under parent', {
    incidentId: newIncident.id,
    parentId,
  });
  return parentId;
}

module.exports = { tryLinkToParent, RELATED_WINDOW_MINUTES };
