import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { invalidateCatalog } from "./reload";
import { isUpdateCancelledError, prepareUpdateProgress, runUpdateQueue, type UpdateProgress, type UpdateRequest } from "./updateQueue";
import type { UpdateInspection, UpdateOutcome, UpdateState } from "./types";

export type MutationKind = "install" | "remove" | "update";
export interface UpdateBatch {
  operationId: string;
  skillIds: string[];
  running: boolean;
  cancelling: boolean;
  stopped: boolean;
  progress: Map<string, UpdateProgress>;
  error: string | null;
}
interface Maintenance {
  states: ReadonlyMap<string, UpdateState>;
  outcomes: ReadonlyMap<string, UpdateOutcome>;
  checking: ReadonlySet<string>;
  busy: MutationKind | null;
  batch: UpdateBatch | null;
  inspectionError: string | null;
  check: (ids: string[]) => Promise<void>;
  apply: (skillId: string, planId: string) => Promise<void>;
  applySelected: (requests: UpdateRequest[], onProgress: (skillId: string, progress: UpdateProgress) => void) => Promise<void>;
  startBatch: (requests: UpdateRequest[]) => Promise<void>;
  stopBatch: () => void;
  clearBatch: () => void;
  clearBatchItem: (skillId: string) => void;
  run: <T>(kind: MutationKind, action: () => Promise<T>) => Promise<T>;
}

export function mergeInspections(previous: UpdateInspection[], incoming: UpdateInspection[]): UpdateInspection[] {
  const entries = new Map(previous.map((item) => [item.skillId, item]));
  for (const item of incoming) entries.set(item.skillId, item);
  return [...entries.values()];
}

export function mergeLocalInspections(previous: UpdateInspection[], incoming: UpdateInspection[]): UpdateInspection[] {
  const existing = new Map(previous.map((item) => [item.skillId, item]));
  return incoming.map((item) => item.state.status === "unchecked" ? existing.get(item.skillId) ?? item : item);
}

const Context = createContext<Maintenance | null>(null);

export function MaintenanceProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const inspection = useQuery({
    queryKey: ["updates"],
    queryFn: async () => {
      const local = await api.inspectUpdates();
      return mergeLocalInspections(client.getQueryData<UpdateInspection[]>(["updates"]) ?? [], local);
    },
  });
  const [checking, setChecking] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<MutationKind | null>(null);
  const [outcomes, setOutcomes] = useState<Map<string, UpdateOutcome>>(new Map());
  const [batch, setBatch] = useState<UpdateBatch | null>(null);
  const owner = useRef<MutationKind | null>(null);
  const batchAbort = useRef<AbortController | null>(null);

  const run = async <T,>(kind: MutationKind, action: () => Promise<T>): Promise<T> => {
    if (owner.current) throw new Error("Another operation is in progress.");
    owner.current = kind;
    setBusy(kind);
    try {
      return await action();
    } finally {
      owner.current = null;
      setBusy(null);
    }
  };

  const check = async (ids: string[]) => {
    if (ids.length === 0) return;
    setChecking((current) => new Set([...current, ...ids]));
    try {
      const results = await api.checkUpdates(ids);
      client.setQueryData<UpdateInspection[]>(["updates"], (previous = []) => mergeInspections(previous, results));
    } catch (error) {
      const failed: UpdateInspection[] = ids.map((skillId) => ({ skillId, state: { status: "failed", message: String(error) } }));
      client.setQueryData<UpdateInspection[]>(["updates"], (previous = []) => mergeInspections(previous, failed));
    } finally {
      setChecking((current) => new Set([...current].filter((id) => !ids.includes(id))));
    }
  };

  const applyOne = async (
    { skillId, planId }: UpdateRequest,
    options?: { operationId?: string; emitChange?: boolean; invalidate?: boolean; isCancelled?: () => boolean },
  ): Promise<UpdateOutcome> => {
    try {
      const outcome = await api.applyUpdate(planId, {
        operationId: options?.operationId,
        emitChange: options?.emitChange,
      });
      setOutcomes((current) => new Map(current).set(skillId, outcome));
      client.setQueryData<UpdateInspection[]>(["updates"], (previous = []) =>
        mergeInspections(previous, [{ skillId, state: { status: "unchecked" } }]),
      );
      return outcome;
    } catch (error) {
      if (!(options?.isCancelled?.() || isUpdateCancelledError(error))) {
        client.setQueryData<UpdateInspection[]>(["updates"], (previous = []) =>
          mergeInspections(previous, [{ skillId, state: { status: "failed", message: String(error) } }]),
        );
      }
      throw error;
    } finally {
      if (options?.invalidate ?? true) invalidateCatalog(client);
    }
  };

  const apply = async (skillId: string, planId: string) => {
    await run("update", () => applyOne({ skillId, planId }));
  };

  const applySelected = async (requests: UpdateRequest[], onProgress: (skillId: string, progress: UpdateProgress) => void) => {
    if (requests.length === 0) return;
    await run("update", async () => {
      try {
        await runUpdateQueue({
          requests,
          apply: (request) => applyOne(request, { emitChange: false, invalidate: false }),
          onProgress,
        });
      } finally {
        invalidateCatalog(client);
      }
    });
  };

  const startBatch = async (requests: UpdateRequest[]) => {
    if (requests.length === 0) return;
    const operationId = crypto.randomUUID();
    const controller = new AbortController();
    batchAbort.current = controller;
    setBatch((current) => ({
      operationId,
      skillIds: [...new Set([...(current?.skillIds ?? []), ...requests.map((r) => r.skillId)])],
      running: true,
      cancelling: false,
      stopped: false,
      progress: prepareUpdateProgress(current?.progress ?? new Map(), requests),
      error: null,
    }));
    try {
      await run("update", () =>
        runUpdateQueue({
          requests,
          signal: controller.signal,
          apply: (request) =>
            applyOne(request, {
              operationId,
              emitChange: false,
              invalidate: false,
              isCancelled: () => controller.signal.aborted,
            }),
          onProgress: (skillId, item) => {
            setBatch((current) => {
              if (!current || current.operationId !== operationId) return current;
              const next = new Map(current.progress);
              next.set(skillId, item);
              return { ...current, progress: next };
            });
          },
        }),
      );
    } catch (failure) {
      setBatch((current) => (current && current.operationId === operationId ? { ...current, error: String(failure) } : current));
    } finally {
      batchAbort.current = null;
      setBatch((current) =>
        current && current.operationId === operationId
          ? { ...current, running: false, cancelling: false, stopped: controller.signal.aborted }
          : current,
      );
      invalidateCatalog(client);
    }
  };

  const stopBatch = () => {
    if (!batch?.running || batch.cancelling) return;
    batchAbort.current?.abort();
    setBatch((current) => (current ? { ...current, cancelling: true } : current));
    void api.cancelUpdates(batch.operationId);
  };

  const clearBatch = () => {
    setBatch((current) => (current?.running ? current : null));
  };

  const clearBatchItem = (skillId: string) => {
    setBatch((current) => {
      if (!current || !current.progress.has(skillId)) return current;
      const next = new Map(current.progress);
      next.delete(skillId);
      return { ...current, progress: next };
    });
  };

  return (
    <Context.Provider value={{
      states: new Map((inspection.data ?? []).map(({ skillId, state }) => [skillId, state])),
      outcomes, checking, busy, batch, check, apply, applySelected, startBatch, stopBatch, clearBatch, clearBatchItem, run,
      inspectionError: inspection.error ? String(inspection.error) : null,
    }}>
      {children}
    </Context.Provider>
  );
}

export function useMaintenance(): Maintenance {
  const value = useContext(Context);
  if (!value) throw new Error("MaintenanceProvider is required.");
  return value;
}
