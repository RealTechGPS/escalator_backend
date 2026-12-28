import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import path from 'node:path';
import test from 'node:test';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(import.meta.dirname, '../.env') });

const { prisma } = await import('../src/config/prisma.js');
const {
  getMediaCutoff,
  listMediaDevices,
  listMediaFiles,
} = await import('../src/controllers/media.controller.js');

const createMockReq = ({ user, query = {}, params = {}, headers = {} }) => {
  const req = new EventEmitter();
  req.user = user;
  req.query = query;
  req.params = params;
  req.headers = headers;
  return req;
};

const createMockRes = () => {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.jsonBody = null;
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.jsonBody = body;
    return res;
  };
  return res;
};

const invoke = async (handler, req) => {
  const res = createMockRes();
  let forwardedErr = null;
  await handler(req, res, (err) => {
    forwardedErr = err;
  });
  if (forwardedErr) throw forwardedErr;
  return res;
};

test('listMediaFiles validates query parameters without touching DB', async () => {
  const superAdmin = { id: 1, role: 'SUPER_ADMIN', orgId: null, accessType: 'ALL' };

  const badId = await invoke(
    listMediaFiles,
    createMockReq({ user: superAdmin, params: { deviceId: 'abc' }, query: { kind: 'image' } })
  );
  assert.equal(badId.statusCode, 400);

  const badKind = await invoke(
    listMediaFiles,
    createMockReq({ user: superAdmin, params: { deviceId: '1' }, query: { kind: 'pdf' } })
  );
  assert.equal(badKind.statusCode, 400);

  const badRange = await invoke(
    listMediaFiles,
    createMockReq({
      user: superAdmin,
      params: { deviceId: '1' },
      query: {
        kind: 'image',
        from: '2026-12-28T00:00:00.000Z',
        to: '2026-12-27T00:00:00.000Z',
      },
    })
  );
  assert.equal(badRange.statusCode, 400);
});

test('listMediaDevices and listMediaFiles read DB rows with handover cutoff and posterName pairing', async (t) => {
  let connected = true;
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    connected = false;
  }
  if (!connected) {
    t.skip('PostgreSQL is not reachable in this environment');
    return;
  }

  const stamp = Date.now();
  const orgA = await prisma.organization.create({ data: { name: `__media_test_orgA_${stamp}` } });
  const orgB = await prisma.organization.create({ data: { name: `__media_test_orgB_${stamp}` } });
  const placeA = await prisma.place.create({
    data: { orgId: orgA.id, name: `PlaceA_${stamp}`, type: 'ESCALATOR' },
  });
  const placeB = await prisma.place.create({
    data: { orgId: orgB.id, name: `PlaceB_${stamp}`, type: 'ESCALATOR' },
  });
  const device = await prisma.device.create({
    data: { serialNo: `TESTMEDIA${stamp}`, name: 'Test Cam', status: 'ASSIGNED' },
  });

  const t1 = new Date('2026-12-01T10:00:00.000Z');
  const t2 = new Date('2026-12-10T10:00:00.000Z');
  const t3 = new Date('2026-12-15T10:00:00.000Z');

  try {
    await prisma.deviceAssignment.create({
      data: { deviceId: device.id, placeId: placeA.id, orgId: orgA.id, assignedAt: t1, returnedAt: t2 },
    });
    await prisma.deviceAssignment.create({
      data: { deviceId: device.id, placeId: placeB.id, orgId: orgB.id, assignedAt: t2, returnedAt: null },
    });

    await prisma.alert.create({
      data: {
        eventId: `evt_old_${stamp}`,
        orgId: orgA.id,
        placeId: placeA.id,
        deviceId: device.id,
        scenario: 1,
        type: 'RUNNING_EMPTY',
        severity: 'INFO',
        imagePath: `${device.serialNo}/Images/old_shot.jpg`,
        videoPath: `${device.serialNo}/Videos/old_clip.mp4`,
        occurredAt: new Date('2026-12-05T10:00:00.000Z'),
      },
    });
    await prisma.alert.create({
      data: {
        eventId: `evt_new_${stamp}`,
        orgId: orgB.id,
        placeId: placeB.id,
        deviceId: device.id,
        scenario: 4,
        operatingMode: 'lift',
        type: 'LIFT_EMERGENCY',
        severity: 'CRITICAL',
        title: 'Lift Emergency Detected',
        description: 'Test emergency description',
        imagePath: `Images/new_shot.jpg`,
        videoPath: `Videos/new_clip.mp4`,
        occurredAt: t3,
      },
    });

    const cutoff = await getMediaCutoff(device.id, orgB.id);
    assert.equal(cutoff?.toISOString(), t2.toISOString());

    const superAdmin = { id: 1, role: 'SUPER_ADMIN', orgId: null, accessType: 'ALL' };
    const orgBUser = { id: 2, role: 'USER', orgId: orgB.id, accessType: 'ALL' };

    const devList = await invoke(
      listMediaDevices,
      createMockReq({ user: orgBUser, query: { search: device.serialNo } })
    );
    assert.equal(devList.statusCode, 200);
    assert.equal(devList.jsonBody.data.items.length, 1);

    const saImages = await invoke(
      listMediaFiles,
      createMockReq({ user: superAdmin, params: { deviceId: String(device.id) }, query: { kind: 'image' } })
    );
    assert.equal(saImages.statusCode, 200);
    assert.equal(saImages.jsonBody.data.serialNo, device.serialNo);
    assert.deepEqual(
      saImages.jsonBody.data.items.map((i) => i.name),
      ['new_shot.jpg', 'old_shot.jpg']
    );
    assert.equal(saImages.jsonBody.data.truncated, false);

    const userVideos = await invoke(
      listMediaFiles,
      createMockReq({ user: orgBUser, params: { deviceId: String(device.id) }, query: { kind: 'video' } })
    );
    assert.equal(userVideos.statusCode, 200);
    assert.equal(userVideos.jsonBody.data.items.length, 1);
    assert.equal(userVideos.jsonBody.data.items[0].name, 'new_clip.mp4');
    assert.equal(userVideos.jsonBody.data.items[0].posterName, 'new_shot.jpg');
    assert.equal(userVideos.jsonBody.data.items[0].eventId, `evt_new_${stamp}`);
    assert.equal(userVideos.jsonBody.data.items[0].scenario, 4);
    assert.equal(userVideos.jsonBody.data.items[0].operatingMode, 'lift');
    assert.equal(userVideos.jsonBody.data.items[0].type, 'LIFT_EMERGENCY');
    assert.equal(userVideos.jsonBody.data.items[0].severity, 'CRITICAL');
    assert.equal(userVideos.jsonBody.data.items[0].title, 'Lift Emergency Detected');
    assert.equal(userVideos.jsonBody.data.items[0].description, 'Test emergency description');
    assert.equal(userVideos.jsonBody.data.items[0].occurredAt, t3.toISOString());
    assert.ok(userVideos.jsonBody.data.items[0].receivedAt);
  } finally {
    await prisma.alert.deleteMany({ where: { deviceId: device.id } });
    await prisma.deviceAssignment.deleteMany({ where: { deviceId: device.id } });
    await prisma.device.delete({ where: { id: device.id } });
    await prisma.place.deleteMany({ where: { id: { in: [placeA.id, placeB.id] } } });
    await prisma.organization.deleteMany({ where: { id: { in: [orgA.id, orgB.id] } } });
    await prisma.$disconnect();
  }
});
