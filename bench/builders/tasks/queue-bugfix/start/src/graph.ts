import { isTerminal, type TaskRecord, TaskqError } from "./types.js";

export type Lookup = (id: string) => TaskRecord<unknown> | undefined;

interface NewNode {
  id: string;
  deps: readonly string[];
}

/**
 * Checks a batch of new tasks against the tasks the queue already has:
 * ids must be unique, every dependency must exist (already, or in the same
 * batch), and the batch must not contain a cycle.
 *
 * Existing tasks can never depend on new ones, so a cycle can only exist
 * inside the batch.
 */
export function validateNewTasks(existing: ReadonlyMap<string, unknown>, batch: readonly NewNode[]): void {
  const batchIds = new Set<string>();
  for (const node of batch) {
    if (existing.has(node.id) || batchIds.has(node.id)) {
      throw new TaskqError("DUPLICATE_ID", `task id "${node.id}" is already in use`);
    }
    batchIds.add(node.id);
  }

  for (const node of batch) {
    for (const dep of node.deps) {
      if (dep === node.id) {
        throw new TaskqError("CYCLE", `task "${node.id}" depends on itself`);
      }
      if (!existing.has(dep) && !batchIds.has(dep)) {
        throw new TaskqError("UNKNOWN_DEP", `task "${node.id}" depends on unknown task "${dep}"`);
      }
    }
  }

  const edges = new Map<string, readonly string[]>();
  for (const node of batch) {
    edges.set(node.id, node.deps.filter((dep) => batchIds.has(dep)));
  }
  const cycle = findCycle(edges);
  if (cycle) {
    throw new TaskqError("CYCLE", `dependency cycle: ${cycle.join(" -> ")}`);
  }
}

/**
 * Returns one cycle in the graph as a list of ids (first id repeated at the
 * end), or null if the graph is acyclic.
 */
export function findCycle(edges: ReadonlyMap<string, readonly string[]>): string[] | null {
  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const colour = new Map<string, number>();
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    colour.set(id, GREY);
    stack.push(id);
    for (const next of edges.get(id) ?? []) {
      const c = colour.get(next) ?? WHITE;
      if (c === GREY) {
        return [...stack.slice(stack.indexOf(next)), next];
      }
      if (c === WHITE) {
        const found = visit(next);
        if (found) return found;
      }
    }
    stack.pop();
    colour.set(id, BLACK);
    return null;
  };

  for (const id of edges.keys()) {
    if ((colour.get(id) ?? WHITE) === WHITE) {
      const found = visit(id);
      if (found) return found;
    }
  }
  return null;
}

/** True when every dependency of `task` has finished. */
export function depsSatisfied(task: TaskRecord<unknown>, lookup: Lookup): boolean {
  return task.deps.every((id) => {
    const dep = lookup(id);
    return dep !== undefined && isTerminal(dep.state);
  });
}

/**
 * The first dependency that ended without success (failed or cancelled), if
 * any. A task with such a dependency can never run.
 */
export function blockingDependency(
  task: TaskRecord<unknown>,
  lookup: Lookup,
): TaskRecord<unknown> | undefined {
  for (const id of task.deps) {
    const dep = lookup(id);
    if (dep && (dep.state === "failed" || dep.state === "cancelled")) return dep;
  }
  return undefined;
}

/** Ids of tasks that list `id` as a direct dependency, in creation order. */
export function dependantsOf(id: string, tasks: Iterable<TaskRecord<unknown>>): string[] {
  const out: string[] = [];
  for (const task of tasks) {
    if (task.deps.includes(id)) out.push(task.id);
  }
  return out;
}
