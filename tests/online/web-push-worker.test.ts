import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';

const endpoint = 'https://push.example.invalid/send';
const payload = JSON.stringify({ title: 'Daily reminder' });

const workerSource = `
import { sendNotification, WebPushError } from 'web-push';

export default {
  async fetch(request) {
    const { subscription, payload, options } = await request.json();
    try {
      const result = await sendNotification(subscription, payload, options);
      return Response.json({ statusCode: result.statusCode });
    } catch (error) {
      if (!(error instanceof WebPushError)) throw error;
      return Response.json({
        statusCode: error.statusCode,
        name: error.name,
        endpoint: error.endpoint,
      });
    }
  },
};
`;

test('web-push encrypts and classifies real HTTP responses in workerd', async () => {
  const root = resolve(import.meta.dirname, '../..');
  const dir = await mkdtemp(join(root, '.web-push-worker-'));
  let mf: Miniflare | undefined;

  try {
    const { compatibility_date, compatibility_flags } = JSON.parse(
      await readFile(join(root, 'deploy/wrangler.json'), 'utf8'),
    );
    const config = join(dir, 'wrangler.json');
    await writeFile(join(dir, 'worker.js'), workerSource);
    await writeFile(
      config,
      JSON.stringify({
        name: 'quizmon-web-push-test',
        main: 'worker.js',
        compatibility_date,
        compatibility_flags,
      }),
    );

    execFileSync(
      process.execPath,
      [
        join(root, 'node_modules/wrangler/bin/wrangler.js'),
        'deploy',
        '--config',
        config,
        '--dry-run',
        '--outdir',
        join(dir, 'bundle'),
      ],
      { cwd: root, stdio: 'inherit' },
    );

    const receiver = createECDH('prime256v1');
    const receiverPublic = receiver.generateKeys();
    const auth = randomBytes(16);
    const vapid = createECDH('prime256v1');
    const vapidPublic = vapid.generateKeys();
    const privateKey = Buffer.concat([
      Buffer.alloc(32 - vapid.getPrivateKey().length),
      vapid.getPrivateKey(),
    ]).toString('base64url');

    let statusCode = 201;
    let requests = 0;
    mf = new Miniflare({
      modules: true,
      scriptPath: join(dir, 'bundle/worker.js'),
      compatibilityDate: compatibility_date,
      compatibilityFlags: compatibility_flags,
      outboundService: async (request) => {
        assert.equal(request.url, endpoint);
        assert.equal(request.method, 'POST');
        assert.equal(request.headers.get('TTL'), '43200');
        assert.equal(request.headers.get('Topic'), 'quizmon-daily');
        assert.equal(request.headers.get('Urgency'), 'normal');
        assert.equal(request.headers.get('Content-Encoding'), 'aes128gcm');
        const authorization = request.headers.get('Authorization');
        assert.ok(authorization?.startsWith('vapid '));
        assert.ok(authorization.includes(vapidPublic.toString('base64url')));

        // Independently decrypt the single RFC 8188 record (RFC 8291).
        const body = Buffer.from(await request.arrayBuffer());
        const salt = body.subarray(0, 16);
        const keyLength = body.readUInt8(20);
        assert.equal(keyLength, 65);
        const senderPublic = body.subarray(21, 21 + keyLength);
        const shared = receiver.computeSecret(senderPublic);
        const info = Buffer.concat([
          Buffer.from('WebPush: info\\0'),
          receiverPublic,
          senderPublic,
        ]);
        const ikm = hkdfSync('sha256', shared, auth, info, 32);
        const cek = hkdfSync(
          'sha256',
          ikm,
          salt,
          'Content-Encoding: aes128gcm\\0',
          16,
        );
        const nonce = hkdfSync(
          'sha256',
          ikm,
          salt,
          'Content-Encoding: nonce\\0',
          12,
        );
        const ciphertext = body.subarray(21 + keyLength);
        const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
        decipher.setAuthTag(ciphertext.subarray(-16));
        const clear = Buffer.concat([
          decipher.update(ciphertext.subarray(0, -16)),
          decipher.final(),
        ]);
        assert.deepEqual(
          clear,
          Buffer.concat([Buffer.from(payload), Buffer.from([2])]),
        );

        requests += 1;
        return new Response('push response', { status: statusCode });
      },
    });

    const body = JSON.stringify({
      subscription: {
        endpoint,
        keys: {
          p256dh: receiverPublic.toString('base64url'),
          auth: auth.toString('base64url'),
        },
      },
      payload,
      options: {
        TTL: 43_200,
        topic: 'quizmon-daily',
        urgency: 'normal',
        vapidDetails: {
          subject: 'mailto:test@example.invalid',
          publicKey: vapidPublic.toString('base64url'),
          privateKey,
        },
      },
    });

    for (const status of [201, 404, 410, 429, 503]) {
      statusCode = status;
      const response = await mf.dispatchFetch('http://localhost/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(
        await response.json(),
        status === 201
          ? { statusCode: status }
          : { statusCode: status, name: 'WebPushError', endpoint },
      );
    }
    assert.equal(requests, 5);
  } finally {
    try {
      await mf?.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
