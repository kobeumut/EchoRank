// Nextcloud Deck REST API v1.1 (fallback when Workhub is not installed). Card updates are full replacements, so every
// update reads the card first and sends all required fields back. Priority is a board label.
import { foldTurkish } from "../text/turkish";
import { ncJson, ocs, type NextcloudConfig } from "../nextcloud/client";
import { STACK_ROLES, type NewTask, type ProjectLayout, type RemoteTask, type StackRole, type TaskPatch, type TaskPriority, type TaskProvider, type TaskRef } from "./types";

const API = "/index.php/apps/deck/api/v1.1";

type DeckLabel = { id: number; title: string };
type DeckCard = {
  id: number; title: string; description?: string; stackId: number; type?: string; order?: number; duedate?: string | null;
  archived?: boolean; done?: string | null; owner?: string | { uid?: string; primaryKey?: string }; lastModified?: number; labels?: DeckLabel[];
};
type DeckStack = { id: number; title: string; order?: number; cards?: DeckCard[] };
type DeckBoard = { id: number; title: string; labels?: DeckLabel[]; deletedAt?: number };

export const DECK_PRIORITY_LABELS: Record<TaskPriority, { title: string; color: string }> = {
  urgent: { title: "Acil", color: "ef4444" },
  high: { title: "Yüksek", color: "f97316" },
  normal: { title: "Normal", color: "3b82f6" },
  low: { title: "Düşük", color: "64748b" },
};

const ownerUid = (owner: DeckCard["owner"]) => (typeof owner === "string" ? owner : owner?.uid ?? owner?.primaryKey ?? "");

export class DeckProvider implements TaskProvider {
  readonly id = "nextcloud_deck" as const;
  constructor(private cfg: NextcloudConfig) {}

  private async api<T>(method: string, path: string, json?: unknown): Promise<T> {
    return (await ncJson<T>(this.cfg, method, `${API}${path}`, { json })).data;
  }

  private cardPath(layout: ProjectLayout, ref: TaskRef) {
    return `/boards/${layout.projectId}/stacks/${ref.stackId}/cards/${ref.id}`;
  }

  async ensureProject({ projectId, title, stackTitles }: { projectId: number | null; title: string; stackTitles: Record<StackRole, string> }): Promise<ProjectLayout> {
    let id = projectId;
    if (!id) {
      const boards = await this.api<DeckBoard[]>("GET", "/boards");
      id = boards.find((b) => !b.deletedAt && foldTurkish(b.title) === foldTurkish(title))?.id ?? null;
    }
    if (!id) id = (await this.api<DeckBoard>("POST", "/boards", { title, color: "0f766e" })).id;
    const stacks = await this.api<DeckStack[]>("GET", `/boards/${id}/stacks`);
    const layout: Partial<Record<StackRole, number>> = {};
    for (const [i, role] of STACK_ROLES.entries()) {
      const want = foldTurkish(stackTitles[role]);
      let stack = stacks.find((s) => foldTurkish(s.title) === want);
      if (!stack) {
        stack = await this.api<DeckStack>("POST", `/boards/${id}/stacks`, { title: stackTitles[role], order: i });
        stacks.push(stack);
      }
      layout[role] = stack.id;
    }
    return { projectId: id, stacks: layout as Record<StackRole, number>, url: `${this.cfg.baseUrl}/index.php/apps/deck/board/${id}` };
  }

  private async priorityLabelId(boardId: number, priority: TaskPriority): Promise<number> {
    const board = await this.api<DeckBoard>("GET", `/boards/${boardId}`);
    const want = DECK_PRIORITY_LABELS[priority];
    const found = board.labels?.find((l) => foldTurkish(l.title) === foldTurkish(want.title));
    if (found) return found.id;
    return (await this.api<DeckLabel>("POST", `/boards/${boardId}/labels`, want)).id;
  }

  private async setPriority(layout: ProjectLayout, ref: TaskRef, priority: TaskPriority, current: DeckLabel[] = []) {
    const labelId = await this.priorityLabelId(layout.projectId, priority);
    const priorityTitles = new Set(Object.values(DECK_PRIORITY_LABELS).map((l) => foldTurkish(l.title)));
    for (const l of current) {
      if (l.id !== labelId && priorityTitles.has(foldTurkish(l.title))) await this.api("PUT", `${this.cardPath(layout, ref)}/removeLabel`, { labelId: l.id });
    }
    if (!current.some((l) => l.id === labelId)) await this.api("PUT", `${this.cardPath(layout, ref)}/assignLabel`, { labelId });
  }

  async createTask(layout: ProjectLayout, task: NewTask): Promise<RemoteTask> {
    // Deck has no idempotency key: the caller stores the card id right after this returns.
    const card = await this.api<DeckCard>("POST", `/boards/${layout.projectId}/stacks/${layout.stacks.todo}/cards`, {
      title: task.title.slice(0, 255), type: "plain", order: 999, description: task.description, ...(task.dueDate ? { duedate: task.dueDate } : {}),
    });
    const ref = { id: card.id, stackId: layout.stacks.todo };
    await this.setPriority(layout, ref, task.priority).catch(() => undefined);
    return { id: card.id, stackId: layout.stacks.todo, title: card.title, done: false, archived: false, lastModified: null, url: `${this.cfg.baseUrl}/index.php/apps/deck/card/${card.id}`, dueDate: task.dueDate };
  }

  async getDescription(layout: ProjectLayout, ref: TaskRef): Promise<string> {
    return (await this.api<DeckCard>("GET", this.cardPath(layout, ref))).description ?? "";
  }

  async updateTask(layout: ProjectLayout, ref: TaskRef, patch: TaskPatch): Promise<void> {
    const card = await this.api<DeckCard>("GET", this.cardPath(layout, ref));
    const doneValue = patch.done === undefined ? card.done ?? null : patch.done ? card.done ?? new Date().toISOString() : null;
    await this.api("PUT", this.cardPath(layout, ref), {
      title: patch.title ?? card.title,
      type: card.type ?? "plain",
      owner: ownerUid(card.owner) || this.cfg.user,
      description: patch.description ?? card.description ?? "",
      order: card.order ?? 999,
      duedate: patch.dueDate === undefined ? card.duedate ?? null : patch.dueDate,
      archived: patch.archived ?? card.archived ?? false,
      done: doneValue,
    });
    if (patch.priority) await this.setPriority(layout, ref, patch.priority, card.labels ?? []);
  }

  async moveTask(layout: ProjectLayout, ref: TaskRef, stackId: number): Promise<void> {
    if (ref.stackId !== stackId) await this.api("PUT", `${this.cardPath(layout, ref)}/reorder`, { order: 0, stackId });
  }

  async comment(ref: TaskRef, message: string): Promise<void> {
    await ocs(this.cfg, "POST", `/ocs/v2.php/apps/deck/api/v1.0/cards/${ref.id}/comments`, { json: { message: message.slice(0, 1000) } });
  }

  async listTasks(layout: ProjectLayout): Promise<RemoteTask[]> {
    const stacks = await this.api<DeckStack[]>("GET", `/boards/${layout.projectId}/stacks`);
    const archived = await this.api<DeckStack[]>("GET", `/boards/${layout.projectId}/stacks/archived`).catch(() => [] as DeckStack[]);
    const out: RemoteTask[] = [];
    for (const s of [...stacks, ...archived]) {
      for (const c of s.cards ?? []) {
        out.push({
          id: c.id, stackId: c.stackId ?? s.id, title: c.title, done: !!c.done, archived: !!c.archived,
          lastModified: c.lastModified ? new Date(c.lastModified * 1000).toISOString() : null,
          url: `${this.cfg.baseUrl}/index.php/apps/deck/card/${c.id}`, dueDate: c.duedate ?? null,
        });
      }
    }
    return out;
  }
}
