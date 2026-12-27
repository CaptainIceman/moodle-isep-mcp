import { describe, expect, it } from 'vitest';
import {
  type ManifestEntry,
  decide,
  emptyManifest,
  manifestKey,
  markRemoved,
} from '../../src/sync/manifest.js';
const entry = (over: Partial<ManifestEntry> = {}): ManifestEntry => ({
  courseid: 101,
  filename: 'a.pdf',
  timemodified: 1000,
  filesize: 10,
  localPath: 'ARQCP/01 - X/a.pdf',
  syncedAt: '2026-11-17T10:00:00.000Z',
  ...over,
});

describe('manifestKey', () => {
  it('is built from course, context, filepath and filename', () => {
    expect(manifestKey(101, 500, '/slides/', 'a.pdf')).toBe('101:500:/slides/:a.pdf');
  });
});

describe('decide', () => {
  it('downloads files that are new or missing locally', () => {
    expect(decide(undefined, 1000, false)).toBe('novo');
    expect(decide(entry(), 1000, false)).toBe('novo');
  });

  it('downloads files whose timemodified changed', () => {
    expect(decide(entry(), 2000, true)).toBe('atualizado');
  });

  it('skips unchanged files', () => {
    expect(decide(entry(), 1000, true)).toBeNull();
  });
});

describe('markRemoved', () => {
  it('marks only unseen entries of the synced course and never deletes', () => {
    const m = emptyManifest();
    const kept = manifestKey(101, 500, '/', 'a.pdf');
    const gone = manifestKey(101, 500, '/', 'b.pdf');
    const other = manifestKey(102, 600, '/', 'c.pdf');
    m.files[kept] = entry();
    m.files[gone] = entry({ filename: 'b.pdf', localPath: 'ARQCP/01 - X/b.pdf' });
    m.files[other] = entry({ courseid: 102, localPath: 'ESINF/c.pdf' });

    expect(markRemoved(m, 101, new Set([kept]))).toEqual(['ARQCP/01 - X/b.pdf']);
    expect(m.files[gone]!.status).toBe('removido_no_moodle');
    expect(m.files[kept]!.status).toBeUndefined();
    expect(m.files[other]!.status).toBeUndefined();
    expect(Object.keys(m.files)).toHaveLength(3);
  });
});
