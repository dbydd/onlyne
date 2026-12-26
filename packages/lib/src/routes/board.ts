import { fail } from '../core.ts';
import { boardNumber } from '../board-store.ts';
import { expect, json, respond, shape, string, type RouteRequest } from './shared.ts';

/** Only the gateway binding provides the actor. The chat surface cannot read this journal. */
export async function boardRoutes(deps: RouteRequest): Promise<Response | undefined> {
  const { board, path, auth, request, params, rawBody, limit } = deps;
  if (!board || path[0] !== 'board' || path.length !== 2) return;
  board.peers.authorize(auth.actor);
  if (path[1] === 'changes') {
    expect(request, 'GET');
    const after = params.get('after');
    if (!after || !/^(0|[1-9][0-9]*)$/.test(after)) fail('invalid_request', 'Missing or invalid journal cursor.');
    const page = await board.read.changes(boardNumber(Number(after)), params.get('images') === '1');
    return respond(board.peers.onDirectory ? { ...page, directory: board.localDirectory() } : page);
  }
  if (path[1] === 'changed') {
    expect(request, 'POST');
    shape(await json(request, limit, rawBody), 'body', []);
    void board.peers.pull(auth.actor).catch(() => { /* next maintenance pass resumes at the last durable cursor */ });
    return respond({}, 202);
  }
  if (path[1] === 'msg') {
    expect(request, 'POST');
    const body = shape(await json(request, limit, rawBody), 'body', ['agent', 'input']);
    return respond(await board.fromPeer(auth.actor, string(body.agent, 'agent'), body.input));
  }
}
