'use strict';

const { db } = require('../../db');
const ApiError = require('../../utils/ApiError');

/**
 * Public status page data assembler.
 *
 * Looks up the org + project by slug (projects currently key off `name` +
 * `environment`; we treat the request's `projectSlug` as the project `name`
 * lowercased + hyphenated for the public URL). Returns a minimal shape:
 *
 *   {
 *     organization: { name },
 *     project: { name, environment },
 *     overall: 'operational' | 'degraded' | 'major_outage',
 *     monitors: [{ name, status, lastCheckedAt }],
 *     incidents: [{ title, startedAt, resolvedAt }],   // last 5, newest first
 *     maintenanceWindows: [{ reason, startAt, endAt }], // active + upcoming 7d
 *   }
 *
 * The response is intentionally sparse — no URLs, HTTP statuses, or latency
 * numbers — so posting a status link doesn't leak internal endpoint shape to
 * a wider audience than the operator intended.
 */

async function getPublicStatus(orgSlug, projectSlugInput) {
  const orgSlugNormalized = String(orgSlug).trim().toLowerCase();
  const projectSlug = String(projectSlugInput).trim().toLowerCase();

  // Look up org.
  const [orgRows] = await db.query(
    `SELECT id, name FROM organizations
     WHERE slug = ? AND status <> 'deleted' LIMIT 1`,
    [orgSlugNormalized]
  );
  if (orgRows.length === 0) throw ApiError.notFound('Status page not found');
  const org = orgRows[0];

  // Projects don't have an explicit slug column; we match on a slug-of-name
  // for a compact public URL. If two projects share a slug (different
  // environment), the request must disambiguate via `env` query param in a
  // future iteration — for now the first match wins deterministically
  // (ORDER BY id).
  const [projectRows] = await db.query(
    `SELECT id, name, environment FROM projects
     WHERE organization_id = ? AND status = 'active'
       AND LOWER(REPLACE(name, ' ', '-')) = ?
     ORDER BY id LIMIT 1`,
    [org.id, projectSlug]
  );
  if (projectRows.length === 0) throw ApiError.notFound('Status page not found');
  const project = projectRows[0];

  // Current status per monitor — "operational" when the last successful
  // check is the most recent, "degraded" when the latest result is
  // non-success. We join against the most recent result per monitor via a
  // subquery so the query stays O(monitors).
  const [monitorRows] = await db.query(
    `SELECT m.name AS monitor_name,
            r.status AS last_status,
            r.checked_at AS last_checked_at
     FROM monitors m
     LEFT JOIN monitor_check_results r
       ON r.id = (
         SELECT id FROM monitor_check_results
         WHERE monitor_id = m.id
         ORDER BY id DESC
         LIMIT 1
       )
     WHERE m.project_id = ? AND m.status = 'active'
     ORDER BY m.name`,
    [project.id]
  );

  const monitors = monitorRows.map((r) => ({
    name: r.monitor_name,
    status: statusFor(r.last_status),
    lastCheckedAt: r.last_checked_at,
  }));

  const overall = overallFor(monitors);

  // Recent incidents (last 10, newest first).
  const [incidentRows] = await db.query(
    `SELECT title, status, started_at, resolved_at
     FROM incidents
     WHERE project_id = ?
     ORDER BY id DESC LIMIT 10`,
    [project.id]
  );

  // Active + upcoming-7d maintenance windows. Scope: org-wide, this project,
  // or any monitor in this project.
  const [windowRows] = await db.query(
    `SELECT mw.reason, mw.start_at, mw.end_at
     FROM maintenance_windows mw
     WHERE mw.organization_id = ?
       AND mw.end_at >= UTC_TIMESTAMP(3)
       AND mw.start_at <= DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 7 DAY)
       AND (
         (mw.monitor_id IS NULL AND mw.project_id IS NULL)
         OR mw.project_id = ?
         OR mw.monitor_id IN (SELECT id FROM monitors WHERE project_id = ?)
       )
     ORDER BY mw.start_at ASC`,
    [org.id, project.id, project.id]
  );

  return {
    organization: { name: org.name },
    project: { name: project.name, environment: project.environment },
    overall,
    monitors,
    incidents: incidentRows.map((i) => ({
      title: i.title,
      status: i.status,
      startedAt: i.started_at,
      resolvedAt: i.resolved_at,
    })),
    maintenanceWindows: windowRows.map((w) => ({
      reason: w.reason,
      startAt: w.start_at,
      endAt: w.end_at,
    })),
  };
}

function statusFor(rawStatus) {
  if (!rawStatus) return 'unknown';
  if (rawStatus === 'success') return 'operational';
  return 'degraded';
}

function overallFor(monitors) {
  if (monitors.length === 0) return 'operational';
  const degraded = monitors.filter((m) => m.status === 'degraded').length;
  if (degraded === 0) return 'operational';
  if (degraded === monitors.length) return 'major_outage';
  return 'degraded';
}

module.exports = { getPublicStatus };
