import { HttpException, Injectable } from '@nestjs/common';

import { AgentsService } from './agents.service';
import type { AgentDispatchResult, GroomDispatchRequest, Unchecked } from '../../../shared/types';

const refuse = (error: string): never => {
  throw new HttpException({ error }, 400);
};

/**
 * The body, rebuilt field by field, or a 400. Only the shape is judged here: which project and which items these are is asked of the registry and the items
 * themselves by `AgentsService.launchGroom`. An action, a prompt or a finish in the body is never read, so none can reach the session.
 *
 * `machine` goes on as it came, a non-string included: `launchGroom` answers `unknown machine "<x>"` for whatever names none, and dropping it here would start
 * the group at home instead. `permissionMode` goes on too, since `clampMode` is what turns a junk one into `plan`.
 */
function parseGroomBody(body: unknown): GroomDispatchRequest {
  const raw = (typeof body === 'object' && body !== null ? body : {}) as Unchecked<GroomDispatchRequest>;
  const { project, ids } = raw;
  if (typeof project !== 'string' || project === '') return refuse('project is required');
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id): id is string => typeof id === 'string')) return refuse('ids must be a list of item ids');
  const repeated = ids.find((id, i) => ids.indexOf(id) !== i);
  if (repeated !== undefined) return refuse(`${repeated} is in ids twice`);
  return {
    project,
    ids,
    permissionMode: raw.permissionMode as GroomDispatchRequest['permissionMode'],
    model: raw.model as string | undefined,
    effort: raw.effort as string | undefined,
    machine: raw.machine as string | undefined,
    remoteControl: raw.remoteControl === true
  };
}

/** Groom groups: one session, many items. Started here through `AgentsService.launchGroom`, which holds every rule about whether it may. */
@Injectable()
export class GroomGroupsService {
  constructor(private readonly agents: AgentsService) {}

  async dispatch(body: unknown): Promise<AgentDispatchResult> {
    return this.agents.launchGroom(parseGroomBody(body), 'group');
  }
}
