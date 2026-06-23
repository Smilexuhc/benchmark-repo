import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL = 'postgresql://user:pass@host/db';
  process.env.OPENROUTER_API_KEY = 'test-key';
  process.env.OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
  process.env.TEXT_MODEL = 'openai/gpt-4o-mini';
  process.env.IMAGE_MODEL = 'openai/dall-e-3';
  process.env.TOS_BUCKET = 'test-bucket';
  process.env.TOS_REGION = 'us-east-1';
  process.env.TOS_ENDPOINT = 'https://tos.example.com';
  process.env.TOS_ACCESS_KEY_ID = 'test-key-id';
  process.env.TOS_SECRET_ACCESS_KEY = 'test-secret';
  process.env.SESSION_SECRET = '0'.repeat(64);
  process.env.ADMIN_EMAIL = 'admin@example.com';
  process.env.ADMIN_PASSWORD = 'password';
});

vi.mock('../../db/index.js', async () => {
  const { getTestDb } = await import('../../db/__tests__/pglite.js');
  const db = await getTestDb();
  return { db };
});

// Magic-byte tables keyed by object-key prefix. BEN-27's verifier sniffs the
// first 16 bytes via `getRange` and probes ContentType via `headObject`; defaults
// here mirror what TOS would return for a well-formed upload so existing tests
// keep flowing through `create` / `createStandalone` / `attachImage` unchanged.
// Per-test failure paths override these with `mockResolvedValueOnce`.
const FAMILY_BYTES: Record<'images' | 'audios' | 'videos', Buffer> = {
  images: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), // PNG
  audios: Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00]), // MP3 ID3
  videos: Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]), // MP4 ftyp
};
const FAMILY_CONTENT_TYPE: Record<'images' | 'audios' | 'videos', string> = {
  images: 'image/png',
  audios: 'audio/mpeg',
  videos: 'video/mp4',
};
const familyOf = (key: string): 'images' | 'audios' | 'videos' =>
  key.startsWith('audios/') ? 'audios' : key.startsWith('videos/') ? 'videos' : 'images';

vi.mock('../../services/storage/index.js', () => ({
  getPresignedUrl: vi.fn(async (key: string) => `https://cdn.example.com/${key}`),
  getPresignedPutUrl: vi.fn(async (key: string) => `https://cdn.example.com/put/${key}`),
  getBytes: vi.fn(async () => Buffer.from('fake-bytes')),
  putObject: vi.fn(async () => undefined),
  newObjectKey: vi.fn(
    (ext: string, prefix: 'images' | 'audios' | 'videos') => `${prefix}/test${ext}`,
  ),
  deleteObject: vi.fn(async () => undefined),
  healthCheck: vi.fn(async () => true),
  headObject: vi.fn(async (key: string) => ({
    contentType: FAMILY_CONTENT_TYPE[familyOf(key)],
    contentLength: 1024,
  })),
  getRange: vi.fn(async (key: string) => FAMILY_BYTES[familyOf(key)]),
}));

const MOCK_SESSION = { email: 'admin@example.com' };
const CTX = {
  req: { headers: { 'x-trpc-source': 'test' } } as never,
  res: {} as never,
  info: {} as never,
  session: MOCK_SESSION,
};

describe('mediaAssetsRouter', () => {
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  let caller: any;

  beforeAll(async () => {
    const { appRouter } = await import('../../trpc/index.js');
    caller = appRouter.createCaller(CTX);
  });

  beforeEach(async () => {
    const { resetTestDb } = await import('../../db/__tests__/pglite.js');
    await resetTestDb();
  });

  it('lists all images without dedup', async () => {
    const asset = await caller.assets.create({ kind: 'character', name: 'Dedup Test', data: {} });
    await caller.assets.attachImage({
      id: asset.id,
      objectKey: 'images/shared-key.png',
      source: 'test',
    });
    await caller.assets.attachImage({
      id: asset.id,
      objectKey: 'images/shared-key.png',
      source: 'test',
    });

    const { items } = await caller.mediaAssets.list({ dedup: false });
    const shared = items.filter(
      (r: { objectKey: string }) => r.objectKey === 'images/shared-key.png',
    );
    expect(shared.length).toBe(2);
  });

  it('deduplicates by object_key when dedup=true', async () => {
    const asset = await caller.assets.create({ kind: 'character', name: 'Dedup Test 2', data: {} });
    await caller.assets.attachImage({
      id: asset.id,
      objectKey: 'images/dup-key.png',
      source: 'test',
    });
    await caller.assets.attachImage({
      id: asset.id,
      objectKey: 'images/dup-key.png',
      source: 'test',
    });

    const { items: dedupItems } = await caller.mediaAssets.list({ dedup: true });
    const { items: allItems } = await caller.mediaAssets.list({ dedup: false });

    expect(dedupItems.length).toBeLessThanOrEqual(allItems.length);

    // No duplicate object keys in dedup result
    const keys = dedupItems.map((r: { objectKey: string }) => r.objectKey);
    const uniqueKeys = new Set(keys);
    expect(keys.length).toBe(uniqueKeys.size);
  });

  it('filters by kind', async () => {
    const sceneAsset = await caller.assets.create({ kind: 'scene', name: 'Scene2', data: {} });
    await caller.assets.attachImage({
      id: sceneAsset.id,
      objectKey: 'images/scene-img.png',
      source: 'test',
    });

    const { items } = await caller.mediaAssets.list({ kind: 'scene', dedup: false });
    expect(items.every((r: { assetKind: string | null }) => r.assetKind === 'scene')).toBe(true);
  });

  it('surfaces standalone media (asset_id NULL) in the unfiltered list', async () => {
    const { getTestDb } = await import('../../db/__tests__/pglite.js');
    const testDb = await getTestDb();
    const { media } = await import('@benchmark-admin/shared/db/schema');
    await testDb.insert(media).values({
      assetId: null,
      objectKey: 'audios/standalone.mp3',
      source: 'uploaded',
      mediaType: 'audio',
    });

    const { items } = await caller.mediaAssets.list({ dedup: false });
    const standalone = items.find(
      (r: { objectKey: string }) => r.objectKey === 'audios/standalone.mp3',
    );
    expect(standalone).toBeDefined();
    expect(standalone.assetId).toBeNull();
    expect(standalone.assetKind).toBeNull();
  });

  it('hides media whose parent asset was soft-deleted (Gap B, both branches)', async () => {
    const asset = await caller.assets.create({ kind: 'character', name: 'HiddenParent', data: {} });
    await caller.assets.attachImage({
      id: asset.id,
      objectKey: 'images/hidden-parent-123456789012345678901234.png',
      source: 'uploaded',
    });

    // Visible before the parent is deleted.
    const before = await caller.mediaAssets.list({ dedup: false });
    expect(
      before.items.some(
        (r: { objectKey: string }) => r.objectKey === 'images/hidden-parent-123456789012345678901234.png',
      ),
    ).toBe(true);

    await caller.assets.delete({ id: asset.id });

    const plain = await caller.mediaAssets.list({ dedup: false });
    expect(
      plain.items.some(
        (r: { objectKey: string }) => r.objectKey === 'images/hidden-parent-123456789012345678901234.png',
      ),
    ).toBe(false);

    const dedup = await caller.mediaAssets.list({ dedup: true });
    expect(
      dedup.items.some(
        (r: { objectKey: string }) => r.objectKey === 'images/hidden-parent-123456789012345678901234.png',
      ),
    ).toBe(false);
  });

  it('keeps standalone media visible even though it has no parent asset (Gap B guard)', async () => {
    const { getTestDb } = await import('../../db/__tests__/pglite.js');
    const testDb = await getTestDb();
    const { media } = await import('@benchmark-admin/shared/db/schema');
    await testDb.insert(media).values({
      assetId: null,
      objectKey: 'videos/standalone-vis-123456789012345678901234.mp4',
      source: 'uploaded',
      mediaType: 'video',
    });

    // The parent clause is `asset_id IS NULL OR parent alive` — a NULL parent
    // must NOT be filtered out by the EXISTS subquery.
    const plain = await caller.mediaAssets.list({ dedup: false });
    expect(
      plain.items.some(
        (r: { objectKey: string }) => r.objectKey === 'videos/standalone-vis-123456789012345678901234.mp4',
      ),
    ).toBe(true);

    const dedup = await caller.mediaAssets.list({ dedup: true });
    expect(
      dedup.items.some(
        (r: { objectKey: string }) => r.objectKey === 'videos/standalone-vis-123456789012345678901234.mp4',
      ),
    ).toBe(true);
  });

  it('each row includes a presigned url', async () => {
    const asset = await caller.assets.create({ kind: 'character', name: 'URL Test', data: {} });
    await caller.assets.attachImage({
      id: asset.id,
      objectKey: 'images/url-test.png',
      source: 'test',
    });

    const { items } = await caller.mediaAssets.list({ dedup: false });
    for (const row of items) {
      expect(row.url).toMatch(/^https:\/\//);
    }
  });

  describe('createStandalone', () => {
    it('inserts a media row with assetId=NULL and source=uploaded', async () => {
      const result = await caller.mediaAssets.createStandalone({
        objectKey: 'images/standalone-ref.png',
      });

      expect(typeof result.id).toBe('number');
      expect(result.assetId).toBeNull();
      expect(result.source).toBe('uploaded');
      expect(result.mediaType).toBe('image');
      expect(result.objectKey).toBe('images/standalone-ref.png');
      // Return shape matches sibling `create` so the frontend does not have
      // to discriminate between the two procedures.
      expect(result.assetKind).toBeNull();
    });

    it('does not create any asset row', async () => {
      const { getTestDb } = await import('../../db/__tests__/pglite.js');
      const testDb = await getTestDb();
      const { assets } = await import('@benchmark-admin/shared/db/schema');

      const beforeRows = await testDb.select().from(assets);
      await caller.mediaAssets.createStandalone({
        objectKey: 'images/no-asset-side-effect.png',
      });
      const afterRows = await testDb.select().from(assets);

      expect(afterRows.length).toBe(beforeRows.length);
    });

    it('defaults mediaType to image when omitted', async () => {
      const result = await caller.mediaAssets.createStandalone({
        objectKey: 'images/default-type.png',
      });
      expect(result.mediaType).toBe('image');
    });

    it('persists filename into media.title', async () => {
      const result = await caller.mediaAssets.createStandalone({
        objectKey: 'images/named.png',
        filename: 'my-winter-forest.png',
      });
      expect(result.title).toBe('my-winter-forest.png');
    });

    it('falls back to empty title when filename is omitted', async () => {
      const result = await caller.mediaAssets.createStandalone({
        objectKey: 'images/no-filename.png',
      });
      expect(result.title).toBe('');
    });

    it('rejects mediaType audio at the zod boundary', async () => {
      await expect(
        caller.mediaAssets.createStandalone({
          objectKey: 'images/should-fail.png',
          mediaType: 'audio' as unknown as 'image',
        }),
      ).rejects.toThrow();
    });

    it('rejects mediaType video at the zod boundary', async () => {
      await expect(
        caller.mediaAssets.createStandalone({
          objectKey: 'images/should-fail.png',
          mediaType: 'video' as unknown as 'image',
        }),
      ).rejects.toThrow();
    });

    it('rejects an empty objectKey at the zod boundary', async () => {
      await expect(
        caller.mediaAssets.createStandalone({ objectKey: '' }),
      ).rejects.toThrow();
    });

    it('returns the presigned URL from storage', async () => {
      const result = await caller.mediaAssets.createStandalone({
        objectKey: 'images/with-url.png',
      });
      expect(result.url).toBe('https://cdn.example.com/images/with-url.png');
    });
  });

  describe('create — BEN-27 verify gate', () => {
    it('rejects when HEAD ContentType family disagrees; deletes object; no DB row written', async () => {
      const { resetTestDb } = await import('../../db/__tests__/pglite.js');
      await resetTestDb();
      const storage = await import('../../services/storage/index.js');
      const { assets, media } = await import('@benchmark-admin/shared/db/schema');
      const { getTestDb } = await import('../../db/__tests__/pglite.js');
      const testDb = await getTestDb();
      const headSpy = vi.mocked(storage.headObject);
      const deleteSpy = vi.mocked(storage.deleteObject);
      deleteSpy.mockClear();

      headSpy.mockResolvedValueOnce({ contentType: 'audio/mpeg', contentLength: 1024 });

      await expect(
        caller.mediaAssets.create({
          objectKey: 'images/wrong-header.png',
          mediaType: 'image',
        }),
      ).rejects.toThrow(/content type mismatch/i);

      expect(deleteSpy).toHaveBeenCalledWith('images/wrong-header.png');

      // Neither the placeholder asset row nor the media row landed.
      const assetRows = await testDb.select().from(assets);
      expect(assetRows.every((a: { name: string }) => a.name !== 'images/wrong-header.png')).toBe(
        true,
      );
      const mediaRows = await testDb.select().from(media);
      expect(
        mediaRows.every((m: { objectKey: string }) => m.objectKey !== 'images/wrong-header.png'),
      ).toBe(true);
    });

    it('rejects when magic bytes are a wrong family; deletes object; no DB row written', async () => {
      const { resetTestDb, getTestDb } = await import('../../db/__tests__/pglite.js');
      await resetTestDb();
      const testDb = await getTestDb();
      const storage = await import('../../services/storage/index.js');
      const { assets, media } = await import('@benchmark-admin/shared/db/schema');
      const rangeSpy = vi.mocked(storage.getRange);
      const deleteSpy = vi.mocked(storage.deleteObject);
      deleteSpy.mockClear();

      rangeSpy.mockResolvedValueOnce(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01])); // WebM ebml

      await expect(
        caller.mediaAssets.create({
          objectKey: 'images/wrong-bytes.png',
          mediaType: 'image',
        }),
      ).rejects.toThrow(/content does not match/i);

      expect(deleteSpy).toHaveBeenCalledWith('images/wrong-bytes.png');
      const assetRows = await testDb.select().from(assets);
      expect(assetRows.every((a: { name: string }) => a.name !== 'images/wrong-bytes.png')).toBe(
        true,
      );
      const mediaRows = await testDb.select().from(media);
      expect(
        mediaRows.every((m: { objectKey: string }) => m.objectKey !== 'images/wrong-bytes.png'),
      ).toBe(true);
    });
  });

  describe('createStandalone — BEN-27 verify gate', () => {
    it('rejects when HEAD ContentType is wrong family; deletes object; no media row written', async () => {
      const { resetTestDb, getTestDb } = await import('../../db/__tests__/pglite.js');
      await resetTestDb();
      const testDb = await getTestDb();
      const storage = await import('../../services/storage/index.js');
      const { media } = await import('@benchmark-admin/shared/db/schema');
      const headSpy = vi.mocked(storage.headObject);
      const deleteSpy = vi.mocked(storage.deleteObject);
      deleteSpy.mockClear();

      headSpy.mockResolvedValueOnce({ contentType: 'video/mp4', contentLength: 1024 });

      await expect(
        caller.mediaAssets.createStandalone({
          objectKey: 'images/standalone-bad-head.png',
        }),
      ).rejects.toThrow(/content type mismatch/i);

      expect(deleteSpy).toHaveBeenCalledWith('images/standalone-bad-head.png');
      const rows = await testDb.select().from(media);
      expect(
        rows.every((m: { objectKey: string }) => m.objectKey !== 'images/standalone-bad-head.png'),
      ).toBe(true);
    });
  });

  describe('getUploadUrl', () => {
    it('rejects extensions outside the allowlist', async () => {
      await expect(
        caller.mediaAssets.getUploadUrl({ mediaType: 'image', filename: 'malware.exe' }),
      ).rejects.toThrow(/Unsupported file type/);
    });

    it('rejects when mediaType does not match the extension family', async () => {
      await expect(
        caller.mediaAssets.getUploadUrl({ mediaType: 'image', filename: 'foo.mp3' }),
      ).rejects.toThrow(/Unsupported file type/);
    });

    it('signs with the server-authoritative contentType from the allowlist', async () => {
      const storage = await import('../../services/storage/index.js');
      const putUrlMock = vi.mocked(storage.getPresignedPutUrl);
      putUrlMock.mockClear();

      const result = await caller.mediaAssets.getUploadUrl({
        mediaType: 'image',
        filename: 'photo.PNG',
      });

      expect(result).toEqual({
        uploadUrl: expect.stringMatching(/^https:\/\//),
        objectKey: expect.stringMatching(/^images\//),
      });
      // The contentType the server signs with is `image/png` from
      // EXT_TO_CONTENT_TYPE, not anything the client could have sent.
      expect(putUrlMock).toHaveBeenCalledWith(expect.any(String), 'image/png');
    });
  });

  describe('asset tag filters (legacy MediaPicker parity)', () => {
    async function seedCharacterImages() {
      const ancient = await caller.assets.create({
        kind: 'character',
        name: 'AncientHero',
        era: '古代',
        genre: '历史',
        data: { type: '人类', gender: '男', age: '青年' },
      });
      await caller.assets.attachImage({
        id: ancient.id,
        objectKey: 'images/ancient.png',
        source: 'uploaded',
      });
      const modern = await caller.assets.create({
        kind: 'character',
        name: 'ModernAnimal',
        era: '现代',
        genre: '动画',
        data: { type: '动物', gender: '其他', age: '少年' },
      });
      await caller.assets.attachImage({
        id: modern.id,
        objectKey: 'images/modern.png',
        source: 'uploaded',
      });
      return { ancient, modern };
    }

    it('filters character media by era column', async () => {
      await seedCharacterImages();
      const { items } = await caller.mediaAssets.list({
        kind: 'character',
        dedup: false,
        filters: { era: ['古代'] },
      });
      const keys = items.map((r: { objectKey: string }) => r.objectKey);
      expect(keys).toContain('images/ancient.png');
      expect(keys).not.toContain('images/modern.png');
    });

    it('filters character media by JSONB type field', async () => {
      await seedCharacterImages();
      const { items } = await caller.mediaAssets.list({
        kind: 'character',
        dedup: false,
        filters: { type: ['动物'] },
      });
      const keys = items.map((r: { objectKey: string }) => r.objectKey);
      expect(keys).toContain('images/modern.png');
      expect(keys).not.toContain('images/ancient.png');
    });

    it('combines multiple filters with AND', async () => {
      await seedCharacterImages();
      const { items } = await caller.mediaAssets.list({
        kind: 'character',
        dedup: false,
        filters: { era: ['古代'], gender: ['女'] },
      });
      expect(items).toHaveLength(0);
    });

    it('filters scene media by JSONB scene_type field', async () => {
      const indoor = await caller.assets.create({
        kind: 'scene',
        name: 'IndoorScene',
        era: '现代',
        data: { scene_type: '室内', mood: '白天' },
      });
      await caller.assets.attachImage({
        id: indoor.id,
        objectKey: 'images/indoor-scene.png',
        source: 'uploaded',
      });
      const outdoor = await caller.assets.create({
        kind: 'scene',
        name: 'OutdoorScene',
        era: '现代',
        data: { scene_type: '室外', mood: '夜晚' },
      });
      await caller.assets.attachImage({
        id: outdoor.id,
        objectKey: 'images/outdoor-scene.png',
        source: 'uploaded',
      });

      const { items } = await caller.mediaAssets.list({
        kind: 'scene',
        dedup: false,
        filters: { scene_type: ['室外'] },
      });
      const keys = items.map((r: { objectKey: string }) => r.objectKey);
      expect(keys).toContain('images/outdoor-scene.png');
      expect(keys).not.toContain('images/indoor-scene.png');
    });

    it('applies filters in the dedup branch', async () => {
      const ancient = await caller.assets.create({
        kind: 'character',
        name: 'AncientForDedup',
        era: '古代',
        data: {},
      });
      // Two images sharing one object_key — dedup should collapse to one row.
      await caller.assets.attachImage({
        id: ancient.id,
        objectKey: 'images/ancient-dedup.png',
        source: 'uploaded',
      });
      await caller.assets.attachImage({
        id: ancient.id,
        objectKey: 'images/ancient-dedup.png',
        source: 'uploaded',
      });
      const modern = await caller.assets.create({
        kind: 'character',
        name: 'ModernForDedup',
        era: '现代',
        data: {},
      });
      await caller.assets.attachImage({
        id: modern.id,
        objectKey: 'images/modern-dedup.png',
        source: 'uploaded',
      });

      const { items } = await caller.mediaAssets.list({
        kind: 'character',
        dedup: true,
        filters: { era: ['古代'] },
      });
      const keys = items.map((r: { objectKey: string }) => r.objectKey);
      expect(keys).toContain('images/ancient-dedup.png');
      expect(keys).not.toContain('images/modern-dedup.png');
      // dedup collapses the two attachments under one object key into one row.
      expect(keys.filter((k: string) => k === 'images/ancient-dedup.png')).toHaveLength(1);
    });

    it('returns everything when filters is omitted or empty', async () => {
      await seedCharacterImages();
      const withOmitted = await caller.mediaAssets.list({ kind: 'character', dedup: false });
      const withEmpty = await caller.mediaAssets.list({
        kind: 'character',
        dedup: false,
        filters: {},
      });
      expect(withOmitted.items.length).toBe(withEmpty.items.length);
      expect(withOmitted.items.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('paginates with cursor', async () => {
    const asset = await caller.assets.create({ kind: 'prop', name: 'Pagination Asset', data: {} });
    // Create 55 images to exceed the LIMIT of 50
    for (let i = 0; i < 55; i++) {
      await caller.assets.attachImage({
        id: asset.id,
        objectKey: `images/paginated-${String(i).padStart(3, '0')}.png`,
        source: 'test',
      });
    }

    const page1 = await caller.mediaAssets.list({ dedup: false });
    expect(page1.items.length).toBe(50);
    expect(page1.nextCursor).toBeTypeOf('number');

    // biome-ignore lint/style/noNonNullAssertion: asserted toBeTypeOf('number') above
    const page2 = await caller.mediaAssets.list({ dedup: false, cursor: page1.nextCursor! });
    expect(page2.items.length).toBe(5);
    expect(page2.nextCursor).toBeNull();
  });
});
