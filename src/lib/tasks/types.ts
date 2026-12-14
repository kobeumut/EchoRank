import { createHash } from "node:crypto";
import type { TaskProviderId } from "../constants";

export type TaskPriority = "urgent" | "high" | "normal" | "low";
export const STACK_ROLES = ["todo", "doing", "verifying", "done"] as const;
export type StackRole = (typeof STACK_ROLES)[number];

export type ProjectLayout = { projectId: number; stacks: Record<StackRole, number>; url?: string | null };

export type RemoteTask = {
  id: number;
  stackId: number;
  title: string;
  done: boolean;
  archived: boolean;
  lastModified: string | null;
  url: string | null;
  dueDate: string | null;
};

export type NewTask = {
  title: string;
  description: string;
  priority: TaskPriority;
  dueDate: string | null;
  /** Stable per action item: a retried create never makes a second task. */
  idempotencyKey: string;
};

export type TaskPatch = { title?: string; description?: string; priority?: TaskPriority; dueDate?: string | null; done?: boolean; archived?: boolean };

export type TaskRef = { id: number; stackId: number };

/** Task tracker behind the Catalog Guard verification loop (Workhub or Deck). No assignment: tasks stay unassigned. */
export interface TaskProvider {
  id: TaskProviderId;
  /** Finds the project (by id, else by title) or creates it, and makes sure the four lists exist. */
  ensureProject(opts: { projectId: number | null; title: string; stackTitles: Record<StackRole, string> }): Promise<ProjectLayout>;
  createTask(layout: ProjectLayout, task: NewTask): Promise<RemoteTask>;
  /** Current description of a task (EchoRank only rewrites its own marked block inside it). */
  getDescription(layout: ProjectLayout, ref: TaskRef): Promise<string>;
  updateTask(layout: ProjectLayout, ref: TaskRef, patch: TaskPatch): Promise<void>;
  moveTask(layout: ProjectLayout, ref: TaskRef, stackId: number): Promise<void>;
  comment(ref: TaskRef, message: string): Promise<void>;
  listTasks(layout: ProjectLayout): Promise<RemoteTask[]>;
}

/** RFC 4122 version-5 UUID (SHA-1, URL namespace) of a name: deterministic idempotency keys. */
export function uuidV5(name: string): string {
  const ns = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");
  const hash = createHash("sha1").update(Buffer.concat([ns, Buffer.from(name, "utf8")])).digest();
  const b = hash.subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const MARK_START = "<!-- echorank:start -->";
export const MARK_END = "<!-- echorank:end -->";

/** Replaces (or appends) EchoRank's marked block; text the user wrote outside the markers is kept. */
export function mergeDescription(current: string, block: string): string {
  const marked = `${MARK_START}\n${block.trim()}\n${MARK_END}`;
  const start = current.indexOf(MARK_START);
  const end = current.indexOf(MARK_END);
  if (start >= 0 && end > start) return `${current.slice(0, start)}${marked}${current.slice(end + MARK_END.length)}`;
  return current.trim() ? `${marked}\n\n${current.trim()}` : marked;
}
