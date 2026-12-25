import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(import.meta.dirname, '../.env') });

const { prisma } = await import('../src/config/prisma.js');
const { getDailyEventCounts } = await import('../src/controllers/alert.controller.js');

const snapshotRowCounts = async () => {
  const tables = await prisma.$queryRaw`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename
  `;
  const counts = {};
  for (const { tablename } of tables) {
    const rows = await prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS cnt FROM "${tablename}"`);
    counts[tablename] = rows[0].cnt;
  }
  return counts;
};

const callHandler = async (user, query = {}) => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  await getDailyEventCounts({ user, query }, res, (err) => {
    throw err;
  });
  return res;
};

test('getDailyEventCounts aggregates events vs alerts, includes 0-event devices, sorts, paginates, and scopes by role', async () => {
  const beforeCounts = await snapshotRowCounts();
  const suffix = `${Date.now()}_${Math.random().toString(16).slice(2, 7)}`;
  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  const created = { orgIds: [], placeIds: [], deviceIds: [], userIds: [] };

  try {
    const org1 = await prisma.organization.create({ data: { name: `__test_dec_o1_${suffix}`, isActive: true } });
    const org2 = await prisma.organization.create({ data: { name: `__test_dec_o2_${suffix}`, isActive: true } });
    created.orgIds.push(org1.id, org2.id);

    const p1 = await prisma.place.create({ data: { orgId: org1.id, name: `__test_dec_p1_${suffix}`, type: 'ESCALATOR', isActive: true } });
    const p2 = await prisma.place.create({ data: { orgId: org2.id, name: `__test_dec_p2_${suffix}`, type: 'LIFT', isActive: true } });
    created.placeIds.push(p1.id, p2.id);

    const dActive = await prisma.device.create({ data: { serialNo: `__test_DEC_A_${suffix}`, name: 'Active Dev', status: 'ASSIGNED' } });
    const dZero = await prisma.device.create({ data: { serialNo: `__test_DEC_Z_${suffix}`, name: 'Zero Dev', status: 'ASSIGNED' } });
    const dOther = await prisma.device.create({ data: { serialNo: `__test_DEC_O_${suffix}`, name: 'Other Dev', status: 'ASSIGNED' } });
    created.deviceIds.push(dActive.id, dZero.id, dOther.id);

    await prisma.deviceAssignment.create({ data: { deviceId: dActive.id, placeId: p1.id, orgId: org1.id } });
    await prisma.deviceAssignment.create({ data: { deviceId: dZero.id, placeId: p1.id, orgId: org1.id } });
    await prisma.deviceAssignment.create({ data: { deviceId: dOther.id, placeId: p2.id, orgId: org2.id } });

    const sa = await prisma.user.create({ data: { name: 'sa', username: `__test_dec_sa_${suffix}`, password: 'x', role: 'SUPER_ADMIN', isActive: true } });
    const adm1 = await prisma.user.create({ data: { name: 'adm1', username: `__test_dec_a1_${suffix}`, password: 'x', role: 'ADMIN', isActive: true } });
    const u1All = await prisma.user.create({ data: { name: 'u1a', username: `__test_dec_u1a_${suffix}`, password: 'x', role: 'USER', orgId: org1.id, accessType: 'ALL', isActive: true } });
    const u1Sel = await prisma.user.create({ data: { name: 'u1s', username: `__test_dec_u1s_${suffix}`, password: 'x', role: 'USER', orgId: org1.id, accessType: 'SELECTED', isActive: true } });
    created.userIds.push(sa.id, adm1.id, u1All.id, u1Sel.id);
    await prisma.adminOrg.create({ data: { userId: adm1.id, orgId: org1.id } });
    await prisma.deviceAccess.create({ data: { userId: u1Sel.id, deviceId: dActive.id } });

    const mkAlert = (evt, devId, orgId, placeId, severity, occurredAt) =>
      prisma.alert.create({
        data: {
          eventId: `__test_dec_${evt}_${suffix}`,
          orgId,
          placeId,
          deviceId: devId,
          scenario: severity === 'INFO' ? 1 : severity === 'WARNING' ? 2 : 4,
          type: severity === 'INFO' ? 'RUNNING_EMPTY' : severity === 'WARNING' ? 'PERSON_WAITING_IDLE' : 'LIFT_EMERGENCY',
          severity,
          occurredAt,
        },
      });

    // dActive: 1 INFO, 1 WARNING, 1 CRITICAL today + 1 CRITICAL yesterday
    await mkAlert('1', dActive.id, org1.id, p1.id, 'INFO', now);
    await mkAlert('2', dActive.id, org1.id, p1.id, 'WARNING', now);
    await mkAlert('3', dActive.id, org1.id, p1.id, 'CRITICAL', now);
    await mkAlert('4', dActive.id, org1.id, p1.id, 'CRITICAL', yesterday);
    // dOther: 1 WARNING today
    await mkAlert('5', dOther.id, org2.id, p2.id, 'WARNING', now);

    const fromToday = new Date(now.getTime() - 60_000).toISOString();
    const toToday = new Date(now.getTime() + 60_000).toISOString();

    // ADMIN org1: sees dActive (3 events, 2 alerts) and dZero (0, 0)
    const admRes = await callHandler(adm1, { from: fromToday, to: toToday });
    assert.equal(admRes.statusCode, 200);
    assert.deepEqual(admRes.body.data.summary, { totalDevices: 2, totalEvents: 3, totalAlerts: 2 });
    assert.equal(admRes.body.data.items[0].deviceId, dActive.id);
    assert.equal(admRes.body.data.items[1].deviceId, dZero.id);
    assert.equal(admRes.body.data.items[1].eventsCount, 0);

    // Out-of-scope ADMIN orgId / placeId -> 404
    assert.equal((await callHandler(adm1, { orgId: String(org2.id) })).statusCode, 404);
    assert.equal((await callHandler(adm1, { placeId: String(p2.id) })).statusCode, 404);

    // USER ALL vs USER SELECTED
    assert.equal((await callHandler(u1All, { from: fromToday, to: toToday })).body.data.summary.totalDevices, 2);
    const selRes = await callHandler(u1Sel, { from: fromToday, to: toToday });
    assert.deepEqual(selRes.body.data.items.map((r) => r.deviceId), [dActive.id]);

    // SUPER_ADMIN with orgId filter + full range includes yesterday's alert
    const saAll = await callHandler(sa, { orgId: String(org1.id) });
    assert.deepEqual(saAll.body.data.summary, { totalDevices: 2, totalEvents: 4, totalAlerts: 3 });

    // Validation errors -> 400
    assert.equal((await callHandler(sa, { sortBy: 'bad' })).statusCode, 400);
    assert.equal((await callHandler(sa, { from: toToday, to: fromToday })).statusCode, 400);
  } finally {
    if (created.deviceIds.length > 0) {
      await prisma.alert.deleteMany({ where: { deviceId: { in: created.deviceIds } } });
      await prisma.deviceAssignment.deleteMany({ where: { deviceId: { in: created.deviceIds } } });
      await prisma.device.deleteMany({ where: { id: { in: created.deviceIds } } });
    }
    if (created.userIds.length > 0) {
      await prisma.deviceAccess.deleteMany({ where: { userId: { in: created.userIds } } });
      await prisma.adminOrg.deleteMany({ where: { userId: { in: created.userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: created.userIds } } });
    }
    if (created.placeIds.length > 0) {
      await prisma.place.deleteMany({ where: { id: { in: created.placeIds } } });
    }
    if (created.orgIds.length > 0) {
      await prisma.organization.deleteMany({ where: { id: { in: created.orgIds } } });
    }
  }

  const afterCounts = await snapshotRowCounts();
  assert.deepEqual(afterCounts, beforeCounts, 'Database row counts changed after daily counts test!');
});
