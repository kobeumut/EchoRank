// Workhub (Nextcloud app, OCS root /ocs/v2.php/apps/workhub/api/v1). Workhub keeps Deck cards as the only task
// record (or its own store without Deck), supports Idempotency-Key on creates and partial PATCH updates.
import { foldTurkish } from "../text/turkish";
import { ocs, type NextcloudConfig } from "../nextcloud/client";
import { STACK_ROLES, uuidV5, type NewTask, type ProjectLayout, type RemoteTask, type StackRole, type TaskPatch, type TaskProvider, type TaskRef } from "./types";

const ROOT = "/ocs/v2.php/apps/workhub/api/v1";

type WhProject = { id: number; title: string };
type WhProjectMeta = { board?: { id: number; title: string }; stacks?: { id: number; title: string; order?: number }[] };
type WhTask = { id: number; stackId: number; title: string; done: string | null; archived: boolean; lastModified?: string; url?: string; description?: string; dueDate?: string | null };

const toRemote = (t: WhTask): RemoteTask => ({
  id: t.id, stackId: t.stackId, title: t.title, done: !!t.done, archived: !!t.archived, lastModified: t.lastModified ?? null, url: t.url ?? null, dueDate: t.dueDate ?? null,
});

export class WorkhubProvider implements TaskProvider {
  readonly id = "workhub" as const;
  constructor(private cfg: NextcloudConfig) {}

  private call<T>(method: string, path: string, json?: unknown, idempotencyKey?: string) {
    return ocs<T>(this.cfg, method, `${ROOT}${path}`, { json, headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined });
  }

  async ensureProject({ projectId, title, stackTitles }: { projectId: number | null; title: string; stackTitles: Record<StackRole, string> }): Promise<ProjectLayout> {
    let id = projectId;
    if (!id) {
      const { projects } = await this.call<{ projects: WhProject[] }>("GET", "/projects");
      id = projects?.find((p) => foldTurkish(p.title) === foldTurkish(title))?.id ?? null;
    }
    if (!id) {
      const created = await this.call<WhProject>("POST", "/projects", { title, color: "0f766e" }, uuidV5(`echorank-project:${this.cfg.baseUrl}:${title}`));
      id = created.id;
    }
    const meta = await this.call<WhProjectMeta>("GET", `/projects/${id}`);
    const stacks = [...(meta?.stacks ?? [])];
    const layout: Partial<Record<StackRole, number>> = {};
    for (const [i, role] of STACK_ROLES.entries()) {
      const want = foldTurkish(stackTitles[role]);
      let stack = stacks.find((s) => foldTurkish(s.title) === want);
      if (!stack) {
        stack = await this.call<{ id: number; title: string }>("POST", `/projects/${id}/stacks`, { title: stackTitles[role], order: i });
        stacks.push(stack);
      }
      layout[role] = stack.id;
    }
    return { projectId: id, stacks: layout as Record<StackRole, number>, url: `${this.cfg.baseUrl}/index.php/apps/workhub/projects/${id}/board` };
  }

  async createTask(layout: ProjectLayout, task: NewTask): Promise<RemoteTask> {
    const created = await this.call<WhTask>("POST", `/projects/${layout.projectId}/tasks`, {
      stackId: layout.stacks.todo,
      title: task.title.slice(0, 255),
      description: task.description,
      priority: task.priority,
      ...(task.dueDate ? { dueDate: task.dueDate } : {}),
    }, task.idempotencyKey);
    return toRemote(created);
  }

  async getDescription(_layout: ProjectLayout, ref: TaskRef): Promise<string> {
    const t = await this.call<WhTask>("GET", `/tasks/${ref.id}`);
    return t?.description ?? "";
  }

  async updateTask(_layout: ProjectLayout, ref: TaskRef, patch: TaskPatch): Promise<void> {
    const body = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (Object.keys(body).length) await this.call("PATCH", `/tasks/${ref.id}`, body);
  }

  async moveTask(_layout: ProjectLayout, ref: TaskRef, stackId: number): Promise<void> {
    if (ref.stackId !== stackId) await this.call("POST", `/tasks/${ref.id}/move`, { stackId, order: 0 });
  }

  async comment(ref: TaskRef, message: string): Promise<void> {
    await this.call("POST", `/tasks/${ref.id}/comments`, { message: message.slice(0, 1000) });
  }

  async listTasks(layout: ProjectLayout): Promise<RemoteTask[]> {
    const view = await ocs<{ tasks?: WhTask[] }>(this.cfg, "GET", `${ROOT}/projects/${layout.projectId}/views/list?includeArchived=1`);
    return (view?.tasks ?? []).map(toRemote);
  }
}
