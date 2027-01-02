/** Authenticated model catalogue for the web surface; no provider requests. */
import type { ServerResponse } from 'node:http';
import { sendJson } from './routes.js';
import { buildFlatModelList, buildModelGroups } from './model-catalog-groups.js';

export interface ModelInfo {
  id: string;
  label: string;
}

/**
 * `default` is the owner's launch model, not a browser-side guess. `servable`
 * hides models a new chat would refuse; `default` is reported even then, so the
 * page shows what the server was started with.
 */
export function handleListModels(res: ServerResponse, defaultModel?: string, servable?: (id: string) => boolean): void {
  const models = buildFlatModelList(defaultModel, servable);
  const groups = buildModelGroups(defaultModel, servable);
  sendJson(res, 200, {
    models,
    groups,
    default: defaultModel,
  });
}
