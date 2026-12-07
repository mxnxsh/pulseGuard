'use strict';

const service = require('./members.service');
const audit = require('../audit/audit.service');
const { parsePagination } = require('../../utils/pagination');

async function list(req, res) {
  const pagination = parsePagination(req.query);
  const result = await service.list(req.membership.organizationId, pagination);
  res.status(200).json(result);
}

async function invite(req, res) {
  const result = await service.invite(
    req.membership.organizationId,
    req.auth?.userId || null,
    req.membership.role,
    req.body
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'member.invite',
    resourceType: 'member',
    resourceId: null,
    metadata: { email: redact(result.invite.email), role: result.invite.role },
    req,
  });
  res.status(201).json(result);
}

async function updateRole(req, res) {
  const result = await service.updateRole(
    req.membership.organizationId,
    req.membership.role,
    req.params.userId,
    req.body
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'member.role_change',
    resourceType: 'member',
    resourceId: req.params.userId,
    metadata: { newRole: result.role },
    req,
  });
  res.status(200).json({ member: result });
}

async function remove(req, res) {
  await service.remove(
    req.membership.organizationId,
    req.membership.role,
    req.params.userId
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'member.remove',
    resourceType: 'member',
    resourceId: req.params.userId,
    req,
  });
  res.status(204).send();
}

async function cancelInvite(req, res) {
  await service.cancelInvite(
    req.membership.organizationId,
    req.membership.role,
    Number(req.params.inviteId)
  );
  await audit.record({
    organizationId: req.membership.organizationId,
    actorUserId: req.auth?.userId,
    action: 'member.invite_cancel',
    resourceType: 'member',
    resourceId: req.params.inviteId,
    req,
  });
  res.status(204).send();
}

async function acceptInvite(req, res) {
  const result = await service.acceptInvite(req.body);
  res.status(200).json(result);
}

function redact(email) {
  if (!email) return '(unknown)';
  const at = email.indexOf('@');
  if (at <= 1) return '***';
  return `${email[0]}***@${email.slice(at + 1)}`;
}

module.exports = { list, invite, updateRole, remove, cancelInvite, acceptInvite };
