/**
 * One-off: turn Trazi Group's branch "Trazi EduWorld" into its own organisation under the
 * admin's multi-organisation account, and move the branch's user (Vinaya, BDE) into it.
 * Dry run by default; pass --apply to write.
 */
import prisma from '../config/prisma';
import { MultiOrgService, FEATURE_KEY } from '../services/multiOrgService';
import { logAudit } from '../utils/auditLogger';

const ORG_ID = '8bf826c2-c20f-4305-b1f0-ecbd5399ea05';
const BRANCH_ID = '32a43f79-f86d-4b45-a571-5d7583da91ec';
const VINAYA_ID = 'fa8a6c6e-396b-48ab-8150-05d2169b80ee';
const apply = process.argv.includes('--apply');

(async () => {
  const org = await prisma.organisation.findUnique({ where: { id: ORG_ID }, select: { id: true, name: true, enabledFeatures: true } });
  const branch = await prisma.branch.findUnique({ where: { id: BRANCH_ID }, select: { name: true, organisationId: true, isDeleted: true } });
  const admin: any = await prisma.user.findFirst({ where: { organisationId: ORG_ID, email: 'trazi.accts@gmail.com', role: 'admin' }, select: { id: true, role: true, organisationId: true, email: true, accountGroupId: true } });
  const vin: any = await prisma.user.findUnique({ where: { id: VINAYA_ID }, select: { id: true, email: true, organisationId: true, branchId: true, role: true } });
  if (!org || !branch || branch.organisationId !== ORG_ID || branch.isDeleted || !admin || !vin || vin.organisationId !== ORG_ID || vin.branchId !== BRANCH_ID) throw new Error('State does not match expectations - aborting');
  if (admin.accountGroupId) throw new Error('Admin already has an account group - aborting (already migrated?)');
  const leadCount = await prisma.lead.count({ where: { organisationId: ORG_ID } });
  console.log({ org: org.name, newOrgName: branch.name, admin: admin.email, moveUser: vin.email, role: vin.role, orgLeads: leadCount, apply });
  if (leadCount > 0) throw new Error('Org has leads - this script is only for the empty case');
  if (!apply) { console.log('DRY RUN - nothing written'); return; }

  if (!org.enabledFeatures.includes(FEATURE_KEY)) {
    await prisma.organisation.update({ where: { id: ORG_ID }, data: { enabledFeatures: { set: [...org.enabledFeatures, FEATURE_KEY] } } });
    console.log('feature enabled on', org.name);
  }
  const created = await MultiOrgService.create(admin, { name: branch.name });
  console.log('created org', created);

  const newAdmin: any = await prisma.user.findFirst({ where: { organisationId: created.id, role: 'admin' }, select: { id: true } });
  await prisma.user.update({ where: { id: VINAYA_ID }, data: { organisationId: created.id, branchId: null, reportsToId: newAdmin.id } });
  logAudit({ action: 'MOVE_USER_TO_ORGANISATION', entity: 'User', entityId: VINAYA_ID, actorId: admin.id, organisationId: created.id, details: { fromOrganisationId: ORG_ID, fromBranchId: BRANCH_ID, toOrganisationId: created.id, note: 'Branch converted to its own organisation' } });
  logAudit({ action: 'MOVE_USER_TO_ORGANISATION', entity: 'User', entityId: VINAYA_ID, actorId: admin.id, organisationId: ORG_ID, details: { toOrganisationId: created.id, userEmail: vin.email } });
  console.log('moved', vin.email, '-> org', created.id, 'reports to', newAdmin.id);
  await new Promise(r => setTimeout(r, 1500)); // let audit writes flush
  await prisma.$disconnect();
})().catch(async e => { console.error('FAILED:', e.message); await prisma.$disconnect(); process.exit(1); });
