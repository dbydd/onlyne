import { OnlyneError, type Action, type Json, type MsgInput, type OnlyneNode, type OperationRecord,
  type OperationResult, type Page, type Resource, type ResourceEvent } from '@onlyne/lib';
import { isMountOperation, type ResourceMount } from './config.ts';

export const MOUNT_ROOT = 'onlyne://board/resources';
export const mountUri = (name: string) => MOUNT_ROOT + '/' + name;

/** A mount is an operator-selected capability. An agent cannot supply an endpoint or gateway id. */
export function mountAction(mounts: ResourceMount[], input: MsgInput): Action {
  const meta = input.meta;
  const mount = mounts.find(row => mountUri(row.name) === meta?.resource);
  if (input.delivery_kind !== 'operate' || !mount || typeof meta?.operation !== 'string'
    || !isMountOperation(meta.operation) || !mount.operations.includes(meta.operation)) {
    throw new OnlyneError('forbidden', 'Use an operation listed on the mounted resource.');
  }
  return { kind: 'resource', resource: { owner: mount.owner, id: mount.id }, operation: meta.operation,
    ...(meta.data === undefined ? {} : { data: meta.data }),
    ...(typeof meta.revision === 'string' ? { expected_revision: meta.revision } : {}) };
}

export function publicResult(result: OperationResult) {
  return { id: result.operation_id, state: result.state, data: result.data, error: result.error?.code };
}

function publicEvent(event: ResourceEvent) {
  return { id: event.event_id, at: event.at, data: event.data, expired: event.expired };
}

export async function readMount(node: OnlyneNode, mount: ResourceMount, route: string[], params: URLSearchParams): Promise<unknown> {
  const resource = { owner: mount.owner, id: mount.id };
  const options = { signal: AbortSignal.timeout(10_000) };
  if (!route.length) {
    const info = await node.client.readResources({ op: 'describe', resource }, options) as Resource;
    return { name: mount.name, kind: info.kind, revision: info.revision,
      operations: info.operations.filter(op => mount.operations.includes(op)),
      ...(mount.log ? { log: mountUri(mount.name) + '/log' } : {}) };
  }
  if (route[0] === 'log' && mount.log) {
    if (route.length === 2) {
      return publicEvent(await node.client.readResources({ op: 'event', resource, event_id: route[1]! }, options) as ResourceEvent);
    }
    const page = await node.client.readResources({ op: 'log', resource, page_size: Number(params.get('limit') ?? 20),
      ...(params.has('after') ? { since: params.get('after')! } : {}) }, options) as Page<ResourceEvent>;
    return { items: page.items.map(publicEvent), more: page.next_cursor !== null, after: page.items.at(-1)?.event_id };
  }
  if (route[0] === 'operations' && route.length === 2) {
    const record = await node.client.readResources({ op: 'status', resource, operation_id: route[1]! }, options) as OperationRecord;
    if (record.actor === node.auth.actor && mount.operations.includes(record.request.operation)) return publicResult(record.result);
  }
  throw new OnlyneError('not_found', 'Unknown resource path.');
}

export async function operate(node: OnlyneNode, mounts: ResourceMount[], meta: Record<string, Json>) {
  const input = { delivery_kind: 'operate', msg: '', meta };
  const action = mountAction(mounts, input);
  if (action.kind !== 'resource') throw new OnlyneError('invalid_request', 'Expected a resource operation.');
  const result = await node.client.msg(input, { signal: AbortSignal.timeout(60_000) }) as OperationResult;
  return { ...publicResult(result), uri: String(meta.resource) + '/operations/' + encodeURIComponent(result.operation_id) };
}
