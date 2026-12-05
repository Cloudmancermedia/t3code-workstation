import { createHandler, PowerControllerDeps } from '../lambda/power-controller/handler';

const TOKEN = 'a'.repeat(64);
const NOW = new Date('2026-12-03T08:00:00.000Z');

function makeDeps(overrides: Partial<PowerControllerDeps> = {}) {
  const calls: string[] = [];
  const deps: PowerControllerDeps = {
    instanceId: 'i-0123456789abcdef0',
    maxHoldHours: 72,
    getToken: async () => TOKEN,
    now: () => NOW,
    describe: async () => ({ state: 'running', holdUntil: null }),
    start: async () => {
      calls.push('start');
      return 'pending';
    },
    stop: async () => {
      calls.push('stop');
      return 'stopping';
    },
    setHold: async (until) => {
      calls.push(`setHold:${until.toISOString()}`);
    },
    clearHold: async () => {
      calls.push('clearHold');
    },
    ...overrides,
  };
  return { deps, calls };
}

function urlEvent(method: string, query: Record<string, string>, token: string | null = TOKEN) {
  return {
    rawPath: '/',
    queryStringParameters: query,
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    requestContext: { http: { method } },
  };
}

describe('power controller: HTTP path', () => {
  test('rejects a missing token with 401 and does nothing', async () => {
    const { deps, calls } = makeDeps();
    const res = await createHandler(deps)(urlEvent('POST', { action: 'start' }, null));
    expect(res.statusCode).toBe(401);
    expect(calls).toEqual([]);
  });

  test('rejects a wrong token with 401', async () => {
    const { deps, calls } = makeDeps();
    const res = await createHandler(deps)(urlEvent('POST', { action: 'start' }, 'b'.repeat(64)));
    expect(res.statusCode).toBe(401);
    expect(calls).toEqual([]);
  });

  test('checks auth before validating the action', async () => {
    const { deps } = makeDeps();
    const res = await createHandler(deps)(urlEvent('POST', { action: 'nope' }, null));
    expect(res.statusCode).toBe(401);
  });

  test('rejects an unknown action with 400', async () => {
    const { deps } = makeDeps();
    const res = await createHandler(deps)(urlEvent('POST', { action: 'reboot' }));
    expect(res.statusCode).toBe(400);
  });

  test.each([
    ['GET', 'start'],
    ['GET', 'stop'],
    ['GET', 'hold'],
    ['POST', 'status'],
  ])('rejects %s for %s with 405', async (method, action) => {
    const { deps, calls } = makeDeps();
    const res = await createHandler(deps)(urlEvent(method, { action, hours: '2' }));
    expect(res.statusCode).toBe(405);
    expect(calls).toEqual([]);
  });

  test('POST start starts the instance', async () => {
    const { deps, calls } = makeDeps({ describe: async () => ({ state: 'stopped', holdUntil: null }) });
    const res = await createHandler(deps)(urlEvent('POST', { action: 'start' }));
    expect(res.statusCode).toBe(200);
    expect(calls).toEqual(['start']);
    expect(JSON.parse(res.body)).toMatchObject({ state: 'pending' });
  });

  test('POST stop stops the instance even with an active hold', async () => {
    const { deps, calls } = makeDeps({
      describe: async () => ({ state: 'running', holdUntil: new Date('2026-12-03T20:00:00Z') }),
    });
    const res = await createHandler(deps)(urlEvent('POST', { action: 'stop' }));
    expect(res.statusCode).toBe(200);
    expect(calls).toEqual(['stop']);
  });

  test.each([
    ['start', 'stopping'],
    ['stop', 'pending'],
  ])('POST %s while the instance is %s returns 409 with the current state', async (action, state) => {
    const transitioning = Object.assign(new Error(`The instance is in a state from which it cannot be ${action}ed`), {
      name: 'IncorrectInstanceState',
    });
    const fail = async (): Promise<string> => {
      throw transitioning;
    };
    const { deps } = makeDeps({ start: fail, stop: fail, describe: async () => ({ state, holdUntil: null }) });
    const res = await createHandler(deps)(urlEvent('POST', { action }));
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({ instanceId: 'i-0123456789abcdef0', state });
  });

  test('other start errors still throw', async () => {
    const { deps } = makeDeps({
      start: async () => {
        throw Object.assign(new Error('nope'), { name: 'UnauthorizedOperation' });
      },
    });
    await expect(createHandler(deps)(urlEvent('POST', { action: 'start' }))).rejects.toThrow('nope');
  });

  test('GET status reports state and an active hold', async () => {
    const hold = new Date('2026-12-03T20:00:00.000Z');
    const { deps } = makeDeps({ describe: async () => ({ state: 'running', holdUntil: hold }) });
    const res = await createHandler(deps)(urlEvent('GET', { action: 'status' }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      instanceId: 'i-0123456789abcdef0',
      state: 'running',
      holdUntil: hold.toISOString(),
    });
  });

  test('GET status hides an expired hold', async () => {
    const { deps } = makeDeps({
      describe: async () => ({ state: 'running', holdUntil: new Date('2026-12-02T00:00:00Z') }),
    });
    const res = await createHandler(deps)(urlEvent('GET', { action: 'status' }));
    expect(JSON.parse(res.body).holdUntil).toBeNull();
  });

  test('POST hold sets the hold tag N hours from now', async () => {
    const { deps, calls } = makeDeps();
    const res = await createHandler(deps)(urlEvent('POST', { action: 'hold', hours: '6' }));
    expect(res.statusCode).toBe(200);
    expect(calls).toEqual(['setHold:2026-12-03T14:00:00.000Z']);
    expect(JSON.parse(res.body)).toMatchObject({ holdUntil: '2026-12-03T14:00:00.000Z' });
  });

  test('POST hold with hours=0 clears the hold', async () => {
    const { deps, calls } = makeDeps();
    const res = await createHandler(deps)(urlEvent('POST', { action: 'hold', hours: '0' }));
    expect(res.statusCode).toBe(200);
    expect(calls).toEqual(['clearHold']);
  });

  test.each([[undefined], ['abc'], ['-1'], ['1.5'], ['73']])('POST hold rejects hours=%s with 400', async (hours) => {
    const { deps, calls } = makeDeps();
    const query: Record<string, string> = { action: 'hold' };
    if (hours !== undefined) query.hours = hours;
    const res = await createHandler(deps)(urlEvent('POST', query));
    expect(res.statusCode).toBe(400);
    expect(calls).toEqual([]);
  });

  test('accepts a case-insensitive Bearer scheme', async () => {
    const { deps } = makeDeps();
    const event = urlEvent('GET', { action: 'status' });
    event.headers = { authorization: `bearer ${TOKEN}` };
    const res = await createHandler(deps)(event);
    expect(res.statusCode).toBe(200);
  });
});

describe('power controller: scheduled path', () => {
  test('stops a running instance with no hold', async () => {
    const { deps, calls } = makeDeps();
    const res = await createHandler(deps)({ action: 'stop' });
    expect(calls).toEqual(['stop']);
    expect(res).toMatchObject({ result: 'stopped' });
  });

  test('skips the stop while a hold is active', async () => {
    const { deps, calls } = makeDeps({
      describe: async () => ({ state: 'running', holdUntil: new Date('2026-12-03T09:00:00Z') }),
    });
    const res = await createHandler(deps)({ action: 'stop' });
    expect(calls).toEqual([]);
    expect(res).toMatchObject({ result: 'held' });
  });

  test('stops once the hold has expired', async () => {
    const { deps, calls } = makeDeps({
      describe: async () => ({ state: 'running', holdUntil: new Date('2026-12-03T07:59:59Z') }),
    });
    await createHandler(deps)({ action: 'stop' });
    expect(calls).toEqual(['stop']);
  });

  test('does nothing when the instance is not running', async () => {
    const { deps, calls } = makeDeps({ describe: async () => ({ state: 'stopped', holdUntil: null }) });
    const res = await createHandler(deps)({ action: 'stop' });
    expect(calls).toEqual([]);
    expect(res).toMatchObject({ result: 'not-running' });
  });

  test('rejects any other scheduled action', async () => {
    const { deps, calls } = makeDeps();
    await expect(createHandler(deps)({ action: 'start' })).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});
