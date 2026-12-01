import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (message: unknown, sender: { id?: string }) => unknown;

const listeners: Listener[] = [];
const storage = new Map<string, unknown>();
const createdTabs: string[] = [];
let hasNativePerm = false;

vi.mock('webextension-polyfill', () => ({
  default: {
    runtime: {
      id: 'openspec-reader@local.markdown',
      getURL: (p: string) => `moz-extension://test/${p}`,
      onMessage: {
        addListener: (fn: Listener) => { listeners.push(fn); },
      },
    },
    permissions: {
      contains: async () => hasNativePerm,
    },
    storage: {
      local: {
        set: async (obj: Record<string, unknown>) => { for (const [k, v] of Object.entries(obj)) storage.set(k, v); },
        get: async (key: string | null) => {
          if (key === null) return Object.fromEntries(storage.entries());
          return { [key]: storage.get(key) };
        },
        remove: async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) storage.delete(k);
        },
      },
    },
    tabs: {
      create: async ({ url }: { url: string }) => { createdTabs.push(url); },
    },
  },
}));

/** Faithful Firefox / webextension-polyfill onMessage dispatch: first listener returning a Promise claims the reply. */
async function dispatchFirefoxMessage(message: unknown): Promise<unknown> {
  const sender = { id: 'openspec-reader@local.markdown' };
  for (const listener of listeners) {
    const ret = listener(message, sender);
    if (ret && typeof ret === 'object' && typeof (ret as PromiseLike<unknown>).then === 'function') {
      return await ret;
    }
    if (ret !== undefined && ret !== false) return ret;
  }
  return undefined;
}

describe('Background onMessage routing (Firefox first-Promise-wins regression)', () => {
  beforeEach(() => {
    listeners.length = 0;
    storage.clear();
    createdTabs.length = 0;
    hasNativePerm = false;
  });

  it('keeps non-matching listeners synchronous so review-file, review-open, and alloy-explore all reply cleanly', async () => {
    const { registerAlloyExplorer } = await import('../src/alloy-viz/background');
    const { registerReviewWorkspace } = await import('../src/review/background');

    // Registered in the exact same order as src/background.ts
    registerAlloyExplorer();
    registerReviewWorkspace();
    expect(listeners).toHaveLength(2);

    // 1. Alloy listener must return literal undefined (not a Promise) for review-file
    expect(listeners[0]({ type: 'review-file', url: 'file:///tmp/spec.md' }, { id: 'openspec-reader@local.markdown' })).toBeUndefined();
    // 2. Review listener must return literal undefined (not a Promise) for alloy-explore
    expect(listeners[1]({ type: 'alloy-explore', launch: {} }, { id: 'openspec-reader@local.markdown' })).toBeUndefined();
    // 3. Both return literal undefined for unknown messages
    expect(await dispatchFirefoxMessage({ type: 'unknown-msg' })).toBeUndefined();

    // 4. review-file resolves to { state: 'permission-required' } when nativeMessaging not granted
    const permRes = await dispatchFirefoxMessage({ type: 'review-file', url: 'file:///tmp/spec.md' });
    expect(permRes).toEqual({ state: 'permission-required' });

    // 5. review-file resolves to { state: 'not-local' } for http(s) URLs
    const webRes = await dispatchFirefoxMessage({ type: 'review-file', url: 'https://example.com/spec.md' });
    expect(webRes).toEqual({ state: 'not-local' });

    // 6. review-open resolves to { token } and opens review.html#<token>
    const openRes = (await dispatchFirefoxMessage({ type: 'review-open', launch: { path: 'file:///tmp/spec.md' } })) as { token: string };
    expect(typeof openRes?.token).toBe('string');
    expect(createdTabs.at(-1)).toBe(`moz-extension://test/review.html#${openRes.token}`);

    // 7. alloy-explore still works through the first listener
    const alloyRes = (await dispatchFirefoxMessage({
      type: 'alloy-explore',
      launch: { title: 'Test', parts: [{ id: 'p1', label: 'p1', source: 'sig A {}', sourceUrl: 'file:///a.als', line: 1 }], selected: ['p1'] },
    })) as { token: string };
    expect(typeof alloyRes?.token).toBe('string');
    expect(createdTabs.at(-1)).toBe(`moz-extension://test/alloy.html#${alloyRes.token}`);
  });
});
