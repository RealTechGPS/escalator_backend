import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import path from 'node:path';
import test from 'node:test';
import dotenv from 'dotenv';
import ssh2 from 'ssh2';

dotenv.config({ path: path.resolve(import.meta.dirname, '../.env') });

const { Server } = ssh2;
const { env } = await import('../src/config/env.js');
const { prisma } = await import('../src/config/prisma.js');
const {
  getMediaCutoff,
  listMediaDevices,
  listMediaFiles,
  pairVideoPosters,
  streamMediaFile,
} = await import('../src/controllers/media.controller.js');
const {
  buildContentDisposition,
  clearMediaListCache,
  closeSftpPool,
  getActiveSftpConnections,
  getSftpPoolStats,
  isValidMediaFileName,
  listDeviceMediaFiles,
  streamAlertMedia,
  streamSftpFile,
} = await import('../src/utils/sftp.js');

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
  res.headers = {};
  res.headersSent = false;
  res.writableEnded = false;
  res.chunks = [];
  res.jsonBody = null;

  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.setHeader = (k, v) => {
    res.headers[k.toLowerCase()] = v;
  };
  res.json = (body) => {
    res.headersSent = true;
    res.writableEnded = true;
    res.jsonBody = body;
    res.emit('finish');
    return res;
  };
  res.write = (chunk) => {
    res.headersSent = true;
    res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  };
  res.end = (chunk) => {
    if (chunk !== undefined) {
      res.write(chunk);
    }
    res.headersSent = true;
    res.writableEnded = true;
    res.emit('finish');
  };
  res.getBodyBuffer = () => Buffer.concat(res.chunks);
  return res;
};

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

function startInProcessSftpServer(filesByPath) {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });

  const stats = {
    connections: 0,
    readdirCalls: 0,
    statCalls: 0,
    openCalls: 0,
  };

  let authDelayMs = 0;
  let forceAuthFail = false;

  const server = new Server({ hostKeys: [privateKey] }, (client) => {
    stats.connections += 1;
    client.on('authentication', (ctx) => {
      const finish = () => {
        if (forceAuthFail) {
          ctx.reject(['password']);
          return;
        }
        if (ctx.method === 'password' && ctx.username === 'testuser' && ctx.password === 'testpass') {
          ctx.accept();
        } else {
          ctx.reject(['password']);
        }
      };
      if (authDelayMs > 0) setTimeout(finish, authDelayMs);
      else finish();
    });

    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          const handles = new Map();
          let nextHandle = 1;

          const makeHandle = (data) => {
            const buf = Buffer.alloc(4);
            buf.writeUInt32BE(nextHandle++, 0);
            handles.set(buf.toString('hex'), data);
            return buf;
          };

          sftp.on('OPENDIR', (reqid, dirPath) => {
            stats.readdirCalls += 1;
            const norm = path.posix.normalize(dirPath).replace(/\/+$/, '');
            const entries = [];
            for (const [fullPath, meta] of filesByPath.entries()) {
              if (path.posix.dirname(fullPath) === norm) {
                entries.push({
                  filename: path.posix.basename(fullPath),
                  longname: `-rw-r--r-- 1 u g ${meta.content.length} Jan 01 00:00 ${path.posix.basename(fullPath)}`,
                  attrs: {
                    mode: 0o100644,
                    size: meta.content.length,
                    mtime: meta.mtimeSec,
                    atime: meta.mtimeSec,
                    uid: 0,
                    gid: 0,
                  },
                });
              }
            }
            if (entries.length === 0 && !filesByPath.has(`${norm}/.exists`)) {
              sftp.status(reqid, 2);
              return;
            }
            const handle = makeHandle({ type: 'dir', entries, sent: false });
            sftp.handle(reqid, handle);
          });

          sftp.on('READDIR', (reqid, handle) => {
            const state = handles.get(handle.toString('hex'));
            if (!state || state.type !== 'dir' || state.sent) {
              sftp.status(reqid, 1);
              return;
            }
            state.sent = true;
            sftp.name(reqid, state.entries);
          });

          sftp.on('STAT', (reqid, filePath) => {
            stats.statCalls += 1;
            const norm = path.posix.normalize(filePath);
            const meta = filesByPath.get(norm);
            if (!meta) {
              sftp.status(reqid, 2);
              return;
            }
            sftp.attrs(reqid, {
              mode: 0o100644,
              size: meta.content.length,
              mtime: meta.mtimeSec,
              atime: meta.mtimeSec,
              uid: 0,
              gid: 0,
            });
          });

          sftp.on('OPEN', (reqid, filePath) => {
            stats.openCalls += 1;
            const norm = path.posix.normalize(filePath);
            const meta = filesByPath.get(norm);
            if (!meta) {
              sftp.status(reqid, 2);
              return;
            }
            const handle = makeHandle({ type: 'file', content: meta.content, delayMs: meta.delayMs || 0 });
            sftp.handle(reqid, handle);
          });

          sftp.on('READ', (reqid, handle, offset, length) => {
            const handleKey = handle.toString('hex');
            const state = handles.get(handleKey);
            if (!state || state.type !== 'file') {
              sftp.status(reqid, 1);
              return;
            }
            if (offset >= state.content.length) {
              sftp.status(reqid, 1);
              return;
            }
            const slice = state.content.subarray(offset, Math.min(state.content.length, offset + length));
            if (state.delayMs > 0) {
              setTimeout(() => {
                if (handles.has(handleKey)) {
                  sftp.data(reqid, slice);
                }
              }, state.delayMs);
            } else {
              sftp.data(reqid, slice);
            }
          });

          sftp.on('CLOSE', (reqid, handle) => {
            handles.delete(handle.toString('hex'));
            sftp.status(reqid, 0);
          });
        });
      });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        stats,
        setAuthFail: (val) => {
          forceAuthFail = val;
        },
        setAuthDelayMs: (ms) => {
          authDelayMs = ms;
        },
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('pairVideoPosters pairs by stem first, then nearest time within 60s, 1-to-1', () => {
  const baseMs = 1_700_000_000_000;
  const videos = [
    { name: 'evt_1.mp4', mtimeMs: baseMs },
    { name: 'vid_time_a.mp4', mtimeMs: baseMs + 10_000 },
    { name: 'vid_time_b.mp4', mtimeMs: baseMs + 20_000 },
    { name: 'vid_far.mp4', mtimeMs: baseMs + 500_000 },
  ];
  const images = [
    { name: 'evt_1.jpg', mtimeMs: baseMs - 200_000 },
    { name: 'snap_near.jpg', mtimeMs: baseMs + 12_000 },
  ];

  const paired = pairVideoPosters(videos, images);
  assert.equal(paired.get('evt_1.mp4'), 'evt_1.jpg'); // stem match even if > 60s apart
  assert.equal(paired.get('vid_time_a.mp4'), 'snap_near.jpg'); // nearest within 60s
  assert.equal(paired.get('vid_time_b.mp4'), null); // snap_near.jpg already used
  assert.equal(paired.get('vid_far.mp4'), null); // no image within 60s
});

test('isValidMediaFileName and buildContentDisposition validate strictly', () => {
  assert.deepEqual(isValidMediaFileName('RTGAIESC001_20261221 (1).jpg', 'image'), {
    valid: true,
    kind: 'image',
    contentType: 'image/jpeg',
  });
  assert.equal(isValidMediaFileName('clip-01.mp4', 'video').valid, true);
  assert.equal(isValidMediaFileName('clip-01.mp4', 'image').valid, false);
  for (const bad of [
    '../secret.jpg',
    'a/b.jpg',
    'a\\b.jpg',
    '.hidden.jpg',
    'bad\0name.jpg',
    'bad\nname.jpg',
    'script.exe',
    'doc.pdf',
    '',
  ]) {
    assert.equal(isValidMediaFileName(bad).valid, false, `Expected invalid: ${JSON.stringify(bad)}`);
  }

  const cd = buildContentDisposition('attachment', 'my clip (1).mp4');
  assert.equal(
    cd,
    'attachment; filename="my clip (1).mp4"; filename*=UTF-8\'\'my%20clip%20%281%29.mp4'
  );
  assert.equal(buildContentDisposition('inline', 'x.jpg'), 'inline');
});

test('SFTP pool reuses connections, queues requests, returns 503 after wait, releases on abort, and idle closes', async () => {
  closeSftpPool();
  clearMediaListCache();

  const nowSec = Math.floor(Date.now() / 1000);
  const files = new Map([
    ['/ftp/TEST/__pool/Images/slow.jpg', { content: Buffer.from('0123456789'), mtimeSec: nowSec, delayMs: 200 }],
    ['/ftp/TEST/__pool/Images/fast.jpg', { content: Buffer.from('abcdefghij'), mtimeSec: nowSec }],
  ]);

  const srv = await startInProcessSftpServer(files);
  const cfg = {
    enabled: true,
    host: '127.0.0.1',
    port: srv.port,
    username: 'testuser',
    password: 'testpass',
    basePath: '/ftp/TEST',
    imageDir: 'Images',
    videoDir: 'Videos',
    timeoutMs: 5000,
    maxConnections: 1,
    maxStreamsPerConnection: 2,
    queueWaitMs: 60,
    idleTimeoutMs: 120,
    hostKeySha256: '',
  };

  try {
    // Two concurrent requests share a single SSH connection.
    const r1 = createMockRes();
    const r2 = createMockRes();
    await Promise.all([
      streamSftpFile({
        req: createMockReq({ user: null }),
        res: r1,
        logTag: 'MediaGallery',
        idLabel: 'deviceId',
        resourceId: 1,
        remotePath: '/ftp/TEST/__pool/Images/fast.jpg',
        cacheControl: 'private, max-age=3600',
        sftpConfig: cfg,
      }),
      streamSftpFile({
        req: createMockReq({ user: null }),
        res: r2,
        logTag: 'MediaGallery',
        idLabel: 'deviceId',
        resourceId: 1,
        remotePath: '/ftp/TEST/__pool/Images/fast.jpg',
        cacheControl: 'private, max-age=3600',
        sftpConfig: cfg,
      }),
    ]);
    assert.equal(srv.stats.connections, 1);
    assert.equal(r1.statusCode, 200);
    assert.equal(r2.statusCode, 200);
    assert.equal(r1.headers['cache-control'], 'private, max-age=3600');

    // Fill both slots with slow streams; 3rd waits > queueWaitMs and receives 503.
    const slowReq1 = createMockReq({ user: null });
    const slowReq2 = createMockReq({ user: null });
    const slowRes1 = createMockRes();
    const slowRes2 = createMockRes();
    const busyRes3 = createMockRes();

    const p1 = streamSftpFile({
      req: slowReq1,
      res: slowRes1,
      logTag: 'MediaGallery',
      idLabel: 'deviceId',
      resourceId: 1,
      remotePath: '/ftp/TEST/__pool/Images/slow.jpg',
      sftpConfig: cfg,
    });
    const p2 = streamSftpFile({
      req: slowReq2,
      res: slowRes2,
      logTag: 'MediaGallery',
      idLabel: 'deviceId',
      resourceId: 1,
      remotePath: '/ftp/TEST/__pool/Images/slow.jpg',
      sftpConfig: cfg,
    });
    await new Promise((r) => setTimeout(r, 15));
    const p3 = streamSftpFile({
      req: createMockReq({ user: null }),
      res: busyRes3,
      logTag: 'MediaGallery',
      idLabel: 'deviceId',
      resourceId: 1,
      remotePath: '/ftp/TEST/__pool/Images/fast.jpg',
      sftpConfig: cfg,
    });

    await Promise.all([p1, p2, p3]);
    assert.equal(busyRes3.statusCode, 503);
    assert.equal(getSftpPoolStats().activeSlots, 0);

    // Abort releases slot immediately.
    const abortReq = createMockReq({ user: null });
    const abortRes = createMockRes();
    const pAbort = streamSftpFile({
      req: abortReq,
      res: abortRes,
      logTag: 'MediaGallery',
      idLabel: 'deviceId',
      resourceId: 1,
      remotePath: '/ftp/TEST/__pool/Images/slow.jpg',
      sftpConfig: cfg,
    });
    setTimeout(() => abortReq.emit('aborted'), 15);
    await pAbort;
    assert.equal(getSftpPoolStats().activeSlots, 0);

    // Idle timeout closes pooled connection (wait past slow stream delayMs too).
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(getActiveSftpConnections(), 0);
  } finally {
    closeSftpPool();
    clearMediaListCache();
    await srv.close();
  }
});

test('Media Gallery endpoints enforce scope, cutoff, cache isolation, download 403, Range, and error hygiene', async () => {
  closeSftpPool();
  clearMediaListCache();

  const beforeCounts = await snapshotRowCounts();
  const suffix = `${Date.now()}_${Math.random().toString(16).slice(2, 7)}`;

  const serialA = `__test_MEDIA_A_${suffix}`;
  const serialB = `__test_MEDIA_B_${suffix}`;

  const nowSec = Math.floor(Date.now() / 1000);
  const oldSec = nowSec - 3600 * 5;
  const newSec = nowSec - 30;
  const cutoffDate = new Date((nowSec - 600) * 1000);

  const files = new Map([
    [`/ftp/__test/${serialA}/Images/old_file.jpg`, { content: Buffer.from('OLD-IMAGE'), mtimeSec: oldSec }],
    [`/ftp/__test/${serialA}/Images/new_file.jpg`, { content: Buffer.from('NEW-IMAGE-DATA'), mtimeSec: newSec }],
    [`/ftp/__test/${serialA}/Videos/clip.mp4`, { content: Buffer.from('0123456789ABCDEF'), mtimeSec: newSec }],
  ]);

  const srv = await startInProcessSftpServer(files);
  const origSftp = { ...env.sftp };

  Object.assign(env.sftp, {
    enabled: true,
    host: '127.0.0.1',
    port: srv.port,
    username: 'testuser',
    password: 'testpass',
    basePath: '/ftp/__test',
    imageDir: 'Images',
    videoDir: 'Videos',
    timeoutMs: 5000,
    maxConnections: 2,
    queueWaitMs: 500,
    hostKeySha256: '',
  });

  const created = {
    orgIds: [],
    placeIds: [],
    deviceIds: [],
    userIds: [],
  };

  try {
    const org1 = await prisma.organization.create({
      data: { name: `__test_MediaOrg1_${suffix}`, isActive: true },
    });
    const org2 = await prisma.organization.create({
      data: { name: `__test_MediaOrg2_${suffix}`, isActive: true },
    });
    created.orgIds.push(org1.id, org2.id);

    const place1 = await prisma.place.create({
      data: { orgId: org1.id, name: `__test_Place1_${suffix}`, type: 'ESCALATOR', isActive: true },
    });
    const place2 = await prisma.place.create({
      data: { orgId: org2.id, name: `__test_Place2_${suffix}`, type: 'LIFT', isActive: true },
    });
    created.placeIds.push(place1.id, place2.id);

    const devA = await prisma.device.create({
      data: { serialNo: serialA, name: `__test_DevA_${suffix}`, status: 'ASSIGNED' },
    });
    const devB = await prisma.device.create({
      data: { serialNo: serialB, name: `__test_DevB_${suffix}`, status: 'IN_STOCK' },
    });
    created.deviceIds.push(devA.id, devB.id);

    // Closed historical assignment in org1, active assignment in org2 with cutoff.
    await prisma.deviceAssignment.create({
      data: {
        deviceId: devA.id,
        placeId: place1.id,
        orgId: org1.id,
        assignedAt: new Date((oldSec - 600) * 1000),
        returnedAt: new Date((cutoffDate.getTime()) - 1000),
      },
    });
    await prisma.deviceAssignment.create({
      data: {
        deviceId: devA.id,
        placeId: place2.id,
        orgId: org2.id,
        assignedAt: cutoffDate,
      },
    });

    const mkUser = (role, username, orgId = null, accessType = 'SELECTED') =>
      prisma.user.create({
        data: { name: username, username: `__test_${username}_${suffix}`, password: 'x', role, orgId, accessType, isActive: true },
      });

    const sa = await mkUser('SUPER_ADMIN', 'sa', null, 'ALL');
    const admIn = await mkUser('ADMIN', 'adm_in', null, 'SELECTED');
    const admBoth = await mkUser('ADMIN', 'adm_both', null, 'SELECTED');
    const admOut = await mkUser('ADMIN', 'adm_out', null, 'SELECTED');
    const usrAll = await mkUser('USER', 'usr_all', org2.id, 'ALL');
    const usrSelPlace = await mkUser('USER', 'usr_sp', org2.id, 'SELECTED');
    const usrSelDev = await mkUser('USER', 'usr_sd', org2.id, 'SELECTED');
    const usrNone = await mkUser('USER', 'usr_none', org2.id, 'SELECTED');
    created.userIds.push(sa.id, admIn.id, admBoth.id, admOut.id, usrAll.id, usrSelPlace.id, usrSelDev.id, usrNone.id);

    await prisma.adminOrg.create({ data: { userId: admIn.id, orgId: org2.id } });
    await prisma.adminOrg.create({ data: { userId: admBoth.id, orgId: org1.id } });
    await prisma.adminOrg.create({ data: { userId: admBoth.id, orgId: org2.id } });
    await prisma.adminOrg.create({ data: { userId: admOut.id, orgId: org1.id } });
    await prisma.placeAccess.create({ data: { userId: usrSelPlace.id, placeId: place2.id } });
    await prisma.deviceAccess.create({ data: { userId: usrSelDev.id, deviceId: devA.id } });

    // Scope matrix on GET /api/media/devices
    const listDevsFor = async (u, query = {}) => {
      const res = createMockRes();
      await listMediaDevices(createMockReq({ user: u, query }), res, (e) => { throw e; });
      return res;
    };

    const saDevs = await listDevsFor(sa, { search: suffix });
    assert.deepEqual(saDevs.jsonBody.data.items.map((d) => d.id).sort(), [devA.id, devB.id].sort());
    // Current assignment org (org2), never the historical closed org (org1)
    const devARow = saDevs.jsonBody.data.items.find((d) => d.id === devA.id);
    assert.equal(devARow.org.id, org2.id);
    assert.equal(devARow.place.id, place2.id);

    assert.deepEqual((await listDevsFor(admIn)).jsonBody.data.items.map((d) => d.id), [devA.id]);
    assert.deepEqual((await listDevsFor(admOut)).jsonBody.data.items.map((d) => d.id), []);
    assert.deepEqual((await listDevsFor(usrAll)).jsonBody.data.items.map((d) => d.id), [devA.id]);
    assert.deepEqual((await listDevsFor(usrSelPlace)).jsonBody.data.items.map((d) => d.id), [devA.id]);
    assert.deepEqual((await listDevsFor(usrSelDev)).jsonBody.data.items.map((d) => d.id), [devA.id]);
    assert.deepEqual((await listDevsFor(usrNone)).jsonBody.data.items.map((d) => d.id), []);

    // Multi-org ADMIN orgId filter
    assert.deepEqual((await listDevsFor(admBoth, { orgId: String(org1.id) })).jsonBody.data.items, []);
    assert.deepEqual((await listDevsFor(admBoth, { orgId: String(org2.id) })).jsonBody.data.items.map((d) => d.id), [devA.id]);
    assert.equal((await listDevsFor(admIn, { orgId: String(org1.id) })).statusCode, 404);
    assert.equal((await listDevsFor(admIn, { orgId: 'invalid' })).statusCode, 400);
    assert.deepEqual((await listDevsFor(sa, { orgId: String(org2.id) })).jsonBody.data.items.map((d) => d.id), [devA.id]);
    assert.deepEqual((await listDevsFor(sa, { orgId: String(org1.id) })).jsonBody.data.items, []);

    // SUPER_ADMIN populates listing cache (sees both old and new).
    const saFilesRes = createMockRes();
    await listMediaFiles(
      createMockReq({ user: sa, params: { deviceId: String(devA.id) }, query: { kind: 'image' } }),
      saFilesRes,
      (e) => { throw e; }
    );
    assert.equal(saFilesRes.statusCode, 200);
    assert.deepEqual(saFilesRes.jsonBody.data.items.map((f) => f.name), ['new_file.jpg', 'old_file.jpg']);
    assert.equal(JSON.stringify(saFilesRes.jsonBody).includes('/ftp/'), false);
    assert.equal(srv.stats.readdirCalls, 1);

    // ADMIN reads SAME cache entry (readdirCalls stays 1) but cutoff hides old_file.jpg.
    const admFilesRes = createMockRes();
    await listMediaFiles(
      createMockReq({ user: admIn, params: { deviceId: String(devA.id) }, query: { kind: 'image' } }),
      admFilesRes,
      (e) => { throw e; }
    );
    assert.equal(admFilesRes.statusCode, 200);
    assert.deepEqual(admFilesRes.jsonBody.data.items.map((f) => f.name), ['new_file.jpg']);
    assert.equal(srv.stats.readdirCalls, 1);

    // Old org ADMIN loses access -> 404.
    const outFilesRes = createMockRes();
    await listMediaFiles(
      createMockReq({ user: admOut, params: { deviceId: String(devA.id) }, query: { kind: 'image' } }),
      outFilesRes,
      (e) => { throw e; }
    );
    assert.equal(outFilesRes.statusCode, 404);

    // Direct stream of pre-assignment file by ADMIN -> 404.
    const oldStreamRes = createMockRes();
    await streamMediaFile(
      createMockReq({ user: admIn, params: { deviceId: String(devA.id), kind: 'image', name: 'old_file.jpg' } }),
      oldStreamRes,
      (e) => { throw e; }
    );
    assert.equal(oldStreamRes.statusCode, 404);

    // USER download=1 -> 403.
    const usrDlRes = createMockRes();
    await streamMediaFile(
      createMockReq({
        user: usrAll,
        params: { deviceId: String(devA.id), kind: 'image', name: 'new_file.jpg' },
        query: { download: '1' },
      }),
      usrDlRes,
      (e) => { throw e; }
    );
    assert.equal(usrDlRes.statusCode, 403);

    // ADMIN download=1 -> 200 attachment.
    const admDlRes = createMockRes();
    await streamMediaFile(
      createMockReq({
        user: admIn,
        params: { deviceId: String(devA.id), kind: 'image', name: 'new_file.jpg' },
        query: { download: '1' },
      }),
      admDlRes,
      (e) => { throw e; }
    );
    assert.equal(admDlRes.statusCode, 200);
    assert.ok(admDlRes.headers['content-disposition'].startsWith('attachment; filename="new_file.jpg"'));
    assert.equal(admDlRes.headers['cache-control'], 'private, max-age=86400');
    assert.ok(admDlRes.headers.etag?.startsWith('W/"'));
    assert.ok(admDlRes.headers['last-modified']);
    assert.equal(admDlRes.getBodyBuffer().toString(), 'NEW-IMAGE-DATA');

    const etag = admDlRes.headers.etag;
    const lastModified = admDlRes.headers['last-modified'];
    const openBefore304 = srv.stats.openCalls;

    // 304 with matching ETag (no read stream opened).
    const res304Etag = createMockRes();
    await streamMediaFile(
      createMockReq({
        user: admIn,
        params: { deviceId: String(devA.id), kind: 'image', name: 'new_file.jpg' },
        headers: { 'if-none-match': etag },
      }),
      res304Etag,
      (e) => { throw e; }
    );
    assert.equal(res304Etag.statusCode, 304);
    assert.equal(srv.stats.openCalls, openBefore304);
    assert.equal(getSftpPoolStats().activeSlots, 0);

    // 304 with valid If-Modified-Since (no read stream opened).
    const res304Ims = createMockRes();
    await streamMediaFile(
      createMockReq({
        user: admIn,
        params: { deviceId: String(devA.id), kind: 'image', name: 'new_file.jpg' },
        headers: { 'if-modified-since': lastModified },
      }),
      res304Ims,
      (e) => { throw e; }
    );
    assert.equal(res304Ims.statusCode, 304);
    assert.equal(srv.stats.openCalls, openBefore304);

    // 200 when ETag does not match (file changed).
    const res200Stale = createMockRes();
    await streamMediaFile(
      createMockReq({
        user: admIn,
        params: { deviceId: String(devA.id), kind: 'image', name: 'new_file.jpg' },
        headers: { 'if-none-match': 'W/"0-0"' },
      }),
      res200Stale,
      (e) => { throw e; }
    );
    assert.equal(res200Stale.statusCode, 200);
    assert.equal(srv.stats.openCalls, openBefore304 + 1);

    // 404 wins over 304 for out-of-scope ADMIN and pre-cutoff file.
    const oldMeta = files.get(`/ftp/__test/${serialA}/Images/old_file.jpg`);
    const oldEtag = `W/"${oldMeta.content.length.toString(16)}-${oldMeta.mtimeSec.toString(16)}"`;
    const oldCutoff304Res = createMockRes();
    await streamMediaFile(
      createMockReq({
        user: admIn,
        params: { deviceId: String(devA.id), kind: 'image', name: 'old_file.jpg' },
        headers: { 'if-none-match': oldEtag, 'if-modified-since': new Date((nowSec + 60) * 1000).toUTCString() },
      }),
      oldCutoff304Res,
      (e) => { throw e; }
    );
    assert.equal(oldCutoff304Res.statusCode, 404);

    const outOrg304Res = createMockRes();
    await streamMediaFile(
      createMockReq({
        user: admOut,
        params: { deviceId: String(devA.id), kind: 'image', name: 'new_file.jpg' },
        headers: { 'if-none-match': etag },
      }),
      outOrg304Res,
      (e) => { throw e; }
    );
    assert.equal(outOrg304Res.statusCode, 404);

    // If-Range mismatch ignores Range and returns full 200.
    const ifRangeMismatchRes = createMockRes();
    await streamMediaFile(
      createMockReq({
        user: usrAll,
        params: { deviceId: String(devA.id), kind: 'video', name: 'clip.mp4' },
        headers: { range: 'bytes=2-5', 'if-range': 'W/"stale-etag"' },
      }),
      ifRangeMismatchRes,
      (e) => { throw e; }
    );
    assert.equal(ifRangeMismatchRes.statusCode, 200);
    assert.equal(ifRangeMismatchRes.getBodyBuffer().toString(), '0123456789ABCDEF');

    // Alert media headers remain unchanged (no ETag/Last-Modified, max-age=60).
    const alertRes = createMockRes();
    await streamAlertMedia({
      req: createMockReq({ user: null, headers: { 'if-none-match': etag } }),
      res: alertRes,
      alertId: 999,
      remotePath: `/ftp/__test/${serialA}/Images/new_file.jpg`,
      sftpConfig: env.sftp,
    });
    assert.equal(alertRes.statusCode, 200);
    assert.equal(alertRes.headers['cache-control'], 'private, max-age=60');
    assert.equal(alertRes.headers.etag, undefined);
    assert.equal(alertRes.headers['last-modified'], undefined);

    // Video Range 206 & invalid 416.
    const rangeRes = createMockRes();
    await streamMediaFile(
      createMockReq({
        user: usrAll,
        params: { deviceId: String(devA.id), kind: 'video', name: 'clip.mp4' },
        headers: { range: 'bytes=2-5' },
      }),
      rangeRes,
      (e) => { throw e; }
    );
    assert.equal(rangeRes.statusCode, 206);
    assert.equal(rangeRes.headers['content-range'], 'bytes 2-5/16');
    assert.equal(rangeRes.getBodyBuffer().toString(), '2345');

    const badRangeRes = createMockRes();
    await streamMediaFile(
      createMockReq({
        user: usrAll,
        params: { deviceId: String(devA.id), kind: 'video', name: 'clip.mp4' },
        headers: { range: 'bytes=99-100' },
      }),
      badRangeRes,
      (e) => { throw e; }
    );
    assert.equal(badRangeRes.statusCode, 416);

    // Bad names -> 400.
    const badNameRes = createMockRes();
    await streamMediaFile(
      createMockReq({
        user: sa,
        params: { deviceId: String(devA.id), kind: 'image', name: '../secret.jpg' },
      }),
      badNameRes,
      (e) => { throw e; }
    );
    assert.equal(badNameRes.statusCode, 400);

    // Missing folder -> empty list (200).
    const emptyFolderRes = createMockRes();
    await listMediaFiles(
      createMockReq({ user: sa, params: { deviceId: String(devB.id) }, query: { kind: 'image' } }),
      emptyFolderRes,
      (e) => { throw e; }
    );
    assert.equal(emptyFolderRes.statusCode, 200);
    assert.deepEqual(emptyFolderRes.jsonBody.data.items, []);

    // SFTP disabled -> 503.
    env.sftp.enabled = false;
    const disabledRes = createMockRes();
    await listMediaFiles(
      createMockReq({ user: sa, params: { deviceId: String(devA.id) }, query: { kind: 'image' } }),
      disabledRes,
      (e) => { throw e; }
    );
    assert.equal(disabledRes.statusCode, 503);

    // Auth failure -> 502 with generic message (no credentials or path leaked).
    closeSftpPool();
    clearMediaListCache();
    env.sftp.enabled = true;
    srv.setAuthFail(true);
    const authFailRes = createMockRes();
    await listMediaFiles(
      createMockReq({ user: sa, params: { deviceId: String(devA.id) }, query: { kind: 'image' } }),
      authFailRes,
      (e) => { throw e; }
    );
    assert.equal(authFailRes.statusCode, 502);
    const authBody = JSON.stringify(authFailRes.jsonBody);
    assert.equal(authBody.includes('testpass'), false);
    assert.equal(authBody.includes('testuser'), false);
    assert.equal(authBody.includes('/ftp/'), false);

    // Direct cache test helper sanity.
    assert.equal(typeof listDeviceMediaFiles, 'function');

    // Restore server auth for handover test cases below.
    srv.setAuthFail(false);
    closeSftpPool();
    clearMediaListCache();

    // Boundary file check: mtime === cutoff is visible.
    files.set(`/ftp/__test/${serialA}/Images/boundary_file.jpg`, {
      content: Buffer.from('BOUNDARY'),
      mtimeSec: Math.floor(cutoffDate.getTime() / 1000),
    });
    clearMediaListCache();
    const boundaryRes = createMockRes();
    await listMediaFiles(
      createMockReq({ user: admIn, params: { deviceId: String(devA.id) }, query: { kind: 'image' } }),
      boundaryRes,
      (e) => { throw e; }
    );
    assert.deepEqual(boundaryRes.jsonBody.data.items.map((f) => f.name), ['new_file.jpg', 'boundary_file.jpg']);

    // Handover case 1: single org with 3 assign/return cycles -> NO cutoff (all files visible).
    const serialSingle = `__test_MEDIA_SINGLE_${suffix}`;
    const devSingle = await prisma.device.create({
      data: { serialNo: serialSingle, name: `__test_DevSingle_${suffix}`, status: 'ASSIGNED' },
    });
    created.deviceIds.push(devSingle.id);
    const t1 = new Date((nowSec - 10000) * 1000);
    const t2 = new Date((nowSec - 8000) * 1000);
    const t3 = new Date((nowSec - 5000) * 1000);
    const t4 = new Date((nowSec - 4000) * 1000);
    const t5 = new Date((nowSec - 1000) * 1000);
    await prisma.deviceAssignment.create({ data: { deviceId: devSingle.id, placeId: place1.id, orgId: org1.id, assignedAt: t1, returnedAt: t2 } });
    await prisma.deviceAssignment.create({ data: { deviceId: devSingle.id, placeId: place1.id, orgId: org1.id, assignedAt: t3, returnedAt: t4 } });
    await prisma.deviceAssignment.create({ data: { deviceId: devSingle.id, placeId: place1.id, orgId: org1.id, assignedAt: t5 } });
    files.set(`/ftp/__test/${serialSingle}/Images/very_old.jpg`, { content: Buffer.from('VO'), mtimeSec: nowSec - 99999 });
    files.set(`/ftp/__test/${serialSingle}/Images/recent.jpg`, { content: Buffer.from('RC'), mtimeSec: nowSec - 50 });

    assert.equal(await getMediaCutoff(devSingle.id, org1.id), null);
    const singleAdmRes = createMockRes();
    await listMediaFiles(
      createMockReq({ user: admOut, params: { deviceId: String(devSingle.id) }, query: { kind: 'image' } }),
      singleAdmRes,
      (e) => { throw e; }
    );
    assert.deepEqual(singleAdmRes.jsonBody.data.items.map((f) => f.name), ['recent.jpg', 'very_old.jpg']);

    // Handover case 2: A -> B -> A -> cutoff is start of A's SECOND run (not A's first run).
    const serialABA = `__test_MEDIA_ABA_${suffix}`;
    const devABA = await prisma.device.create({
      data: { serialNo: serialABA, name: `__test_DevABA_${suffix}`, status: 'ASSIGNED' },
    });
    created.deviceIds.push(devABA.id);
    const a1Start = new Date((nowSec - 20000) * 1000);
    const a1End = new Date((nowSec - 15000) * 1000);
    const bStart = new Date((nowSec - 12000) * 1000);
    const bEnd = new Date((nowSec - 9000) * 1000);
    const a2RunStart = new Date((nowSec - 6000) * 1000);
    const a2RunMid = new Date((nowSec - 4000) * 1000);
    const a2RunLatest = new Date((nowSec - 1000) * 1000);
    await prisma.deviceAssignment.create({ data: { deviceId: devABA.id, placeId: place1.id, orgId: org1.id, assignedAt: a1Start, returnedAt: a1End } });
    await prisma.deviceAssignment.create({ data: { deviceId: devABA.id, placeId: place2.id, orgId: org2.id, assignedAt: bStart, returnedAt: bEnd } });
    await prisma.deviceAssignment.create({ data: { deviceId: devABA.id, placeId: place1.id, orgId: org1.id, assignedAt: a2RunStart, returnedAt: a2RunMid } });
    await prisma.deviceAssignment.create({ data: { deviceId: devABA.id, placeId: place1.id, orgId: org1.id, assignedAt: a2RunLatest } });

    const abaCutoff = await getMediaCutoff(devABA.id, org1.id);
    assert.equal(abaCutoff.getTime(), a2RunStart.getTime());

    files.set(`/ftp/__test/${serialABA}/Images/a1_file.jpg`, { content: Buffer.from('A1'), mtimeSec: nowSec - 18000 });
    files.set(`/ftp/__test/${serialABA}/Images/b_file.jpg`, { content: Buffer.from('B1'), mtimeSec: nowSec - 10000 });
    files.set(`/ftp/__test/${serialABA}/Images/a2_file.jpg`, { content: Buffer.from('A2'), mtimeSec: nowSec - 5000 });

    const abaAdmRes = createMockRes();
    await listMediaFiles(
      createMockReq({ user: admOut, params: { deviceId: String(devABA.id) }, query: { kind: 'image' } }),
      abaAdmRes,
      (e) => { throw e; }
    );
    assert.deepEqual(abaAdmRes.jsonBody.data.items.map((f) => f.name), ['a2_file.jpg']);

    const abaSaRes = createMockRes();
    await listMediaFiles(
      createMockReq({ user: sa, params: { deviceId: String(devABA.id) }, query: { kind: 'image' } }),
      abaSaRes,
      (e) => { throw e; }
    );
    assert.deepEqual(abaSaRes.jsonBody.data.items.map((f) => f.name), ['a2_file.jpg', 'b_file.jpg', 'a1_file.jpg']);

    // Poster cutoff test: video after handover cutoff must NOT pair with pre-cutoff image for ADMIN,
    // while SUPER_ADMIN still sees the paired poster.
    files.set(`/ftp/__test/${serialABA}/Videos/a2_vid.mp4`, { content: Buffer.from('V'), mtimeSec: nowSec - 5000 });
    files.set(`/ftp/__test/${serialABA}/Images/pre_cutoff_for_vid.jpg`, { content: Buffer.from('I'), mtimeSec: nowSec - 6010 });
    files.set(`/ftp/__test/${serialABA}/Videos/a2_vid_only_pre.mp4`, { content: Buffer.from('V2'), mtimeSec: nowSec - 5990 });
    clearMediaListCache();

    const vidAdmRes = createMockRes();
    await listMediaFiles(
      createMockReq({ user: admOut, params: { deviceId: String(devABA.id) }, query: { kind: 'video' } }),
      vidAdmRes,
      (e) => { throw e; }
    );
    assert.equal(vidAdmRes.statusCode, 200);
    assert.equal(JSON.stringify(vidAdmRes.jsonBody).includes('/ftp/'), false);
    const admOnlyPre = vidAdmRes.jsonBody.data.items.find((v) => v.name === 'a2_vid_only_pre.mp4');
    assert.equal(admOnlyPre.posterName, null);

    const vidSaRes = createMockRes();
    await listMediaFiles(
      createMockReq({ user: sa, params: { deviceId: String(devABA.id) }, query: { kind: 'video' } }),
      vidSaRes,
      (e) => { throw e; }
    );
    const saOnlyPre = vidSaRes.jsonBody.data.items.find((v) => v.name === 'a2_vid_only_pre.mp4');
    assert.equal(saOnlyPre.posterName, 'pre_cutoff_for_vid.jpg');
  } finally {
    Object.assign(env.sftp, origSftp);
    closeSftpPool();
    clearMediaListCache();
    await srv.close();

    if (created.deviceIds.length > 0) {
      await prisma.deviceAccess.deleteMany({ where: { deviceId: { in: created.deviceIds } } });
      await prisma.deviceAssignment.deleteMany({ where: { deviceId: { in: created.deviceIds } } });
      await prisma.device.deleteMany({ where: { id: { in: created.deviceIds } } });
    }
    if (created.userIds.length > 0) {
      await prisma.placeAccess.deleteMany({ where: { userId: { in: created.userIds } } });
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
  assert.deepEqual(afterCounts, beforeCounts, 'Database row counts changed after media tests!');
  assert.equal(getActiveSftpConnections(), 0);
});
