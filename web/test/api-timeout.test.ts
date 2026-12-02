import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, TIMED_OUT } from '../src/api';
import { messages } from '../src/i18n';

// A create the user waits on gives up after CREATE_TIMEOUT_MS (Plan 6 Task 13, P6-R71 N2): before
// the answer came, or while its body was being read, it is a clean timeout that says the page or
// row may exist anyway (the caller reads the tree or rows again), never a raw TypeError from an
// empty "success".

afterEach(() => vi.restoreAllMocks());

function giveUpWith(respond: (signal: AbortSignal, ctrl: AbortController) => Promise<unknown>) {
  const ctrl = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(ctrl.signal);
  vi.stubGlobal('fetch', vi.fn((_path: string, init: RequestInit) => respond(init.signal!, ctrl)));
}

describe('create timeouts', () => {
  it('no answer in time: a timed_out error saying the page may exist', async () => {
    giveUpWith((_s, ctrl) => {
      ctrl.abort(new DOMException('timed out', 'TimeoutError'));
      return Promise.reject(new DOMException('timed out', 'TimeoutError'));
    });
    const e = await api.createPage({ kind: 'private', id: 'u' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe(TIMED_OUT);
    expect((e as ApiError).message).toBe(messages().pageMayExist);
  });

  it('given up while the body was read: the same timeout, not an empty success', async () => {
    giveUpWith(async (_s, ctrl) => ({
      ok: true,
      status: 201,
      headers: new Headers(),
      json: () => {
        ctrl.abort(new DOMException('timed out', 'TimeoutError'));
        return Promise.reject(new DOMException('timed out', 'AbortError'));
      },
    }));
    const e = await api.createRows('db', [{ title: 'x' }]).catch((x: unknown) => x);
    expect((e as ApiError).code).toBe(TIMED_OUT);
    expect((e as ApiError).message).toBe(messages().rowMayExist);
  });

  it('an offline failure stays an offline error', async () => {
    giveUpWith(() => Promise.reject(new TypeError('Failed to fetch')));
    const e = await api.createPage({ kind: 'private', id: 'u' }).catch((x: unknown) => x);
    expect((e as ApiError).code).toBeNull();
    expect((e as ApiError).message).toBe(messages().offline);
  });
});
