import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('getAshrae241SpaceTypes', () => {
  beforeEach(() => { vi.resetModules(); vi.restoreAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('fetches once and shares the promise', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ space_types: [], categories: [] }));
    const { getAshrae241SpaceTypes } = await import('./client');
    const [a, b] = await Promise.all([getAshrae241SpaceTypes(), getAshrae241SpaceTypes()]);
    await getAshrae241SpaceTypes();
    expect(a).toBe(b);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/ashrae241\/space-types$/);
  });

  it('forgets a failed fetch so a retry is possible', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => json({ detail: 'down' }, 500))
      .mockImplementation(async () => json({ space_types: [], categories: [] }));
    const { getAshrae241SpaceTypes } = await import('./client');
    await expect(getAshrae241SpaceTypes()).rejects.toThrow();
    await expect(getAshrae241SpaceTypes()).resolves.toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
