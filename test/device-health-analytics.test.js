import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(import.meta.dirname, '../.env') });

const { prisma } = await import('../src/config/prisma.js');
const { getDeviceHealthAnalytics } = await import('../src/controllers/device.controller.js');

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
  await getDeviceHealthAnalytics({ user, query }, res, (err) => {
    throw err;
  });
  return res;
};

test('getDeviceHealthAnalytics computes OHLC, range filtering, lastHealth fallback, and enforces role scope', async () => {
  const beforeCounts = await snapshotRowCounts();
  const suffix = `${Date.now()}_${Math.random().toString(16).slice(2, 7)}`;
  const now = Date.now();

  const created = { orgIds: [], placeIds: [], deviceIds: [], userIds: [] };

  try {
    const org1 = await prisma.organization.create({ data: { name: `__test_ha_org1_${suffix}`, isActive: true } });
    const org2 = await prisma.organization.create({ data: { name: `__test_ha_org2_${suffix}`, isActive: true } });
    created.orgIds.push(org1.id, org2.id);

    const place1 = await prisma.place.create({ data: { orgId: org1.id, name: `__test_ha_p1_${suffix}`, type: 'ESCALATOR', isActive: true } });
    const place2 = await prisma.place.create({ data: { orgId: org2.id, name: `__test_ha_p2_${suffix}`, type: 'LIFT', isActive: true } });
    created.placeIds.push(place1.id, place2.id);

    const devHist = await prisma.device.create({
      data: {
        serialNo: `__test_HA_HIST_${suffix}`,
        name: `__test_HA_Hist_${suffix}`,
        status: 'ASSIGNED',
        lastHealth: { cpu_temp_c: 99, cpu_percent: 99, ram_percent: 99 },
        lastHealthAt: new Date(now - 60_000),
      },
    });
    const devFallback = await prisma.device.create({
      data: {
        serialNo: `__test_HA_FB_${suffix}`,
        name: `__test_HA_Fb_${suffix}`,
        status: 'ASSIGNED',
        lastHealth: { cpu_temp_c: 62.5, cpu_percent: 41.2, ram_percent: 55.8 },
        lastHealthAt: new Date(now - 120_000),
      },
    });
    created.deviceIds.push(devHist.id, devFallback.id);

    await prisma.deviceAssignment.create({ data: { deviceId: devHist.id, placeId: place1.id, orgId: org1.id } });
    await prisma.deviceAssignment.create({ data: { deviceId: devFallback.id, placeId: place2.id, orgId: org2.id } });

    const sa = await prisma.user.create({
      data: { name: 'sa', username: `__test_ha_sa_${suffix}`, password: 'x', role: 'SUPER_ADMIN', isActive: true },
    });
    const adm1 = await prisma.user.create({
      data: { name: 'adm1', username: `__test_ha_adm1_${suffix}`, password: 'x', role: 'ADMIN', isActive: true },
    });
    const usr1All = await prisma.user.create({
      data: { name: 'u1', username: `__test_ha_u1_${suffix}`, password: 'x', role: 'USER', orgId: org1.id, accessType: 'ALL', isActive: true },
    });
    const usr1Sel = await prisma.user.create({
      data: { name: 'u1s', username: `__test_ha_u1s_${suffix}`, password: 'x', role: 'USER', orgId: org1.id, accessType: 'SELECTED', isActive: true },
    });
    created.userIds.push(sa.id, adm1.id, usr1All.id, usr1Sel.id);
    await prisma.adminOrg.create({ data: { userId: adm1.id, orgId: org1.id } });

    // Create 3 historical DEVICE_STATUS SUCCESS commands for devHist (1 older than 24h, 2 inside 24h)
    const mkCmd = (reqSuffix, completedAt, result) =>
      prisma.deviceCommand.create({
        data: {
          requestId: `__test_ha_${reqSuffix}_${suffix}`,
          deviceId: devHist.id,
          requestedById: sa.id,
          command: 'DEVICE_STATUS',
          status: 'SUCCESS',
          completedAt,
          deadlineAt: new Date(completedAt.getTime() + 60_000),
          result,
        },
      });

    await mkCmd('old', new Date(now - 3 * 24 * 60 * 60 * 1000), { cpu_temp_c: 40, cpu_percent: 20, ram_percent: 30 });
    await mkCmd('mid', new Date(now - 5 * 60 * 60 * 1000), { cpu_temp_c: 80, cpu_percent: 60, ram_percent: 70 });
    await mkCmd('new', new Date(now - 1 * 60 * 60 * 1000), { cpu_temp_c: 65, cpu_percent: 50, ram_percent: 60 });

    // 7d range returns all 3 samples for devHist and lastHealth fallback for devFallback
    const res7d = await callHandler(sa, { range: '7d', search: suffix });
    assert.equal(res7d.statusCode, 200);
    const histItem = res7d.body.data.items.find((d) => d.id === devHist.id);
    assert.deepEqual(histItem.metrics.temp, { open: 40, close: 65, min: 40, max: 80, sampleCount: 3 });
    assert.deepEqual(histItem.metrics.cpu, { open: 20, close: 50, min: 20, max: 60, sampleCount: 3 });
    assert.deepEqual(histItem.metrics.ram, { open: 30, close: 60, min: 30, max: 70, sampleCount: 3 });

    const fbItem = res7d.body.data.items.find((d) => d.id === devFallback.id);
    assert.deepEqual(fbItem.metrics.temp, { open: 62.5, close: 62.5, min: 62.5, max: 62.5, sampleCount: 1 });

    // 24h range excludes the 3-day-old sample
    const res24h = await callHandler(sa, { range: '24h', search: suffix });
    const hist24h = res24h.body.data.items.find((d) => d.id === devHist.id);
    assert.deepEqual(hist24h.metrics.temp, { open: 80, close: 65, min: 65, max: 80, sampleCount: 2 });

    // Invalid range -> 400
    assert.equal((await callHandler(sa, { range: '99d' })).statusCode, 400);

    // Role scoping
    const admRes = await callHandler(adm1);
    assert.deepEqual(admRes.body.data.items.map((d) => d.id), [devHist.id]);
    assert.equal((await callHandler(adm1, { orgId: String(org2.id) })).statusCode, 404);
    assert.equal((await callHandler(adm1, { placeId: String(place2.id) })).statusCode, 404);
    assert.deepEqual((await callHandler(usr1All)).body.data.items.map((d) => d.id), [devHist.id]);
    assert.deepEqual((await callHandler(usr1Sel)).body.data.items, []);
  } finally {
    if (created.deviceIds.length > 0) {
      await prisma.deviceCommand.deleteMany({ where: { deviceId: { in: created.deviceIds } } });
      await prisma.deviceAssignment.deleteMany({ where: { deviceId: { in: created.deviceIds } } });
      await prisma.device.deleteMany({ where: { id: { in: created.deviceIds } } });
    }
    if (created.userIds.length > 0) {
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
  assert.deepEqual(afterCounts, beforeCounts, 'Database row counts changed after analytics test!');
});
