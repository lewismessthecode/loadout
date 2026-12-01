import type { UpdateOutcome } from "./types";

export interface UpdateRequest {
  skillId: string;
  planId: string;
}

export type UpdateProgress =
  | { status: "updating" }
  | { status: "updated"; outcome: UpdateOutcome }
  | { status: "cancelled" }
  | { status: "failed"; message: string };

export function prepareUpdateProgress(previous: ReadonlyMap<string, UpdateProgress>, requests: UpdateRequest[]): Map<string, UpdateProgress> {
  const next = new Map(previous);
  for (const request of requests) next.delete(request.skillId);
  return next;
}

export function isUpdateCancelledError(error: unknown): boolean {
  return String(error).includes("Update cancelled");
}

export async function runUpdateQueue({
  requests,
  apply,
  onProgress,
  signal,
}: {
  requests: UpdateRequest[];
  apply: (request: UpdateRequest) => Promise<UpdateOutcome>;
  onProgress: (skillId: string, progress: UpdateProgress) => void;
  signal?: AbortSignal;
}): Promise<void> {
  for (const request of requests) {
    if (signal?.aborted) break;
    onProgress(request.skillId, { status: "updating" });
    try {
      const outcome = await apply(request);
      onProgress(request.skillId, { status: "updated", outcome });
    } catch (error) {
      if (signal?.aborted || isUpdateCancelledError(error)) {
        onProgress(request.skillId, { status: "cancelled" });
        break;
      }
      onProgress(request.skillId, { status: "failed", message: String(error) });
    }
  }
}
