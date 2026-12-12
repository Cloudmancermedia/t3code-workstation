import { createHash, timingSafeEqual } from 'node:crypto';
import {
  CreateTagsCommand,
  DeleteTagsCommand,
  DescribeInstancesCommand,
  EC2Client,
  StartInstancesCommand,
  StopInstancesCommand,
} from '@aws-sdk/client-ec2';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

export interface InstanceView {
  state: string;
  holdUntil: Date | null;
}

export interface PowerControllerDeps {
  instanceId: string;
  maxHoldHours: number;
  getToken: () => Promise<string>;
  now: () => Date;
  describe: () => Promise<InstanceView>;
  start: () => Promise<string>;
  stop: () => Promise<string>;
  setHold: (until: Date) => Promise<void>;
  clearHold: () => Promise<void>;
}

interface UrlEvent {
  headers?: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined>;
  requestContext: { http: { method: string } };
}

interface HttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

const METHODS: Record<string, string> = { start: 'POST', stop: 'POST', hold: 'POST', status: 'GET' };

function respond(statusCode: number, body: unknown): HttpResponse {
  return { statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

function isUrlEvent(event: unknown): event is UrlEvent {
  return typeof (event as UrlEvent)?.requestContext?.http?.method === 'string';
}

/** Compares digests so the comparison takes the same time whatever the input length. */
function tokenMatches(presented: string, expected: string): boolean {
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function bearerToken(headers: UrlEvent['headers']): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(headers?.authorization ?? '');
  return match ? match[1] : null;
}

/** EC2 rejects start and stop while the instance is between states (pending, stopping). */
function isTransitioning(err: unknown): boolean {
  return (err as { name?: string })?.name === 'IncorrectInstanceState';
}

function activeHold(view: InstanceView, now: Date): Date | null {
  return view.holdUntil && view.holdUntil > now ? view.holdUntil : null;
}

export function createHandler(deps: PowerControllerDeps) {
  async function handleHttp(event: UrlEvent): Promise<HttpResponse> {
    const token = bearerToken(event.headers);
    if (!token || !tokenMatches(token, await deps.getToken())) {
      return respond(401, { error: 'unauthorized' });
    }

    const action = event.queryStringParameters?.action ?? '';
    const method = METHODS[action];
    if (!method) return respond(400, { error: 'action must be start, stop, status, or hold' });
    if (event.requestContext.http.method !== method) {
      return respond(405, { error: `${action} requires ${method}` });
    }

    async function powerAction(run: () => Promise<string>): Promise<HttpResponse> {
      try {
        return respond(200, { instanceId: deps.instanceId, state: await run() });
      } catch (err) {
        if (!isTransitioning(err)) throw err;
        const view = await deps.describe();
        return respond(409, { instanceId: deps.instanceId, state: view.state, error: 'instance is changing state; try again shortly' });
      }
    }

    switch (action) {
      case 'start':
        return powerAction(deps.start);
      case 'stop':
        // A manual stop ignores any hold.
        return powerAction(deps.stop);
      case 'status': {
        const view = await deps.describe();
        const hold = activeHold(view, deps.now());
        return respond(200, { instanceId: deps.instanceId, state: view.state, holdUntil: hold?.toISOString() ?? null });
      }
      default: {
        const raw = event.queryStringParameters?.hours ?? '';
        if (!/^\d+$/.test(raw) || Number(raw) > deps.maxHoldHours) {
          return respond(400, { error: `hours must be a whole number from 0 to ${deps.maxHoldHours}` });
        }
        const hours = Number(raw);
        if (hours === 0) {
          await deps.clearHold();
          return respond(200, { instanceId: deps.instanceId, holdUntil: null });
        }
        const until = new Date(deps.now().getTime() + hours * 3_600_000);
        await deps.setHold(until);
        return respond(200, { instanceId: deps.instanceId, holdUntil: until.toISOString() });
      }
    }
  }

  /**
   * Direct invocation, which only the scheduler role can make: the public Function URL
   * permission is conditioned on invocation through the URL, and URL events always
   * carry requestContext.http.
   */
  async function handleScheduled(event: { action?: unknown }) {
    if (event.action !== 'stop') throw new Error('scheduled invocation supports only action "stop"');
    const view = await deps.describe();
    if (view.state !== 'running') {
      console.log(JSON.stringify({ scheduledStop: 'skipped', reason: 'not-running', state: view.state }));
      return { result: 'not-running', state: view.state };
    }
    const hold = activeHold(view, deps.now());
    if (hold) {
      console.log(JSON.stringify({ scheduledStop: 'skipped', reason: 'held', holdUntil: hold.toISOString() }));
      return { result: 'held', holdUntil: hold.toISOString() };
    }
    const state = await deps.stop();
    console.log(JSON.stringify({ scheduledStop: 'stopped', state }));
    return { result: 'stopped', state };
  }

  return async (event: unknown): Promise<any> =>
    isUrlEvent(event) ? handleHttp(event) : handleScheduled(event as { action?: unknown });
}

function awsDeps(): PowerControllerDeps {
  const instanceId = process.env.INSTANCE_ID ?? '';
  const secretArn = process.env.TOKEN_SECRET_ARN ?? '';
  const holdTagKey = process.env.HOLD_TAG_KEY ?? '';
  const ec2 = new EC2Client({});
  const secrets = new SecretsManagerClient({});
  let cachedToken: string | undefined;

  return {
    instanceId,
    maxHoldHours: Number(process.env.MAX_HOLD_HOURS ?? '72'),
    now: () => new Date(),
    async getToken() {
      if (!cachedToken) {
        const res = await secrets.send(new GetSecretValueCommand({ SecretId: secretArn }));
        if (!res.SecretString) throw new Error('token secret is empty');
        cachedToken = res.SecretString;
      }
      return cachedToken;
    },
    async describe() {
      const res = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [instanceId] }));
      const instance = res.Reservations?.[0]?.Instances?.[0];
      const tag = instance?.Tags?.find((t) => t.Key === holdTagKey)?.Value;
      const holdUntil = tag ? new Date(tag) : null;
      return {
        state: instance?.State?.Name ?? 'unknown',
        holdUntil: holdUntil && !Number.isNaN(holdUntil.getTime()) ? holdUntil : null,
      };
    },
    async start() {
      const res = await ec2.send(new StartInstancesCommand({ InstanceIds: [instanceId] }));
      return res.StartingInstances?.[0]?.CurrentState?.Name ?? 'unknown';
    },
    async stop() {
      const res = await ec2.send(new StopInstancesCommand({ InstanceIds: [instanceId] }));
      return res.StoppingInstances?.[0]?.CurrentState?.Name ?? 'unknown';
    },
    async setHold(until) {
      await ec2.send(
        new CreateTagsCommand({ Resources: [instanceId], Tags: [{ Key: holdTagKey, Value: until.toISOString() }] }),
      );
    },
    async clearHold() {
      await ec2.send(new DeleteTagsCommand({ Resources: [instanceId], Tags: [{ Key: holdTagKey }] }));
    },
  };
}

export const handler = createHandler(awsDeps());
