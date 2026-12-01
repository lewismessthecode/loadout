import { useMemo, useState } from "react";
import { Check, FolderOpen, Loader2, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";
import { agentLabel } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { useMaintenance } from "@/lib/maintenance";
import type { AgentInfo, Skill } from "@/lib/types";
import type { UpdateRequest } from "@/lib/updateQueue";
import { unsupportedMessages } from "./UpdatePanel";
import { Button, Dialog } from "./ui";

export function UpdatesDialog({ skills, agents, onClose }: { skills: Skill[]; agents: AgentInfo[]; onClose: () => void }) {
  const { t } = useI18n();
  const maintenance = useMaintenance();
  const batch = maintenance.batch;
  const [initialIds] = useState(() => {
    const ids = new Set<string>(batch?.skillIds ?? []);
    for (const skill of skills) {
      if (maintenance.states.get(skill.id)?.status === "available") ids.add(skill.id);
    }
    return ids;
  });
  const rows = useMemo(
    () => skills.filter((skill) => initialIds.has(skill.id) || batch?.skillIds.includes(skill.id)),
    [skills, initialIds, batch?.skillIds],
  );
  const [chosen, setChosen] = useState(() => new Set(rows.filter((skill) => maintenance.states.get(skill.id)?.status === "available").map((skill) => skill.id)));
  const progress = batch?.progress ?? new Map();
  const running = batch?.running ?? false;
  const cancelling = batch?.cancelling ?? false;
  const stopped = batch?.stopped ?? false;
  const activeIds = batch?.skillIds ?? [];
  const error = batch?.error ?? null;

  const available = rows.filter((skill) => maintenance.states.get(skill.id)?.status === "available" && progress.get(skill.id)?.status !== "updated");
  const selected = available.filter((skill) => chosen.has(skill.id));
  const disabled = maintenance.busy !== null || maintenance.checking.size > 0;
  const finished = activeIds.filter((id) => {
    const item = progress.get(id);
    return item && item.status !== "updating" && item.status !== "cancelled";
  }).length;
  const pct = activeIds.length > 0 ? Math.round((finished / activeIds.length) * 100) : 0;

  const handleClose = () => {
    if (!running) maintenance.clearBatch();
    onClose();
  };

  const run = async () => {
    const requests: UpdateRequest[] = selected.flatMap((skill) => {
      const state = maintenance.states.get(skill.id);
      return state?.status === "available" ? [{ skillId: skill.id, planId: state.planId }] : [];
    });
    if (requests.length === 0) return;
    await maintenance.startBatch(requests);
  };

  const retry = async (skillId: string) => {
    await maintenance.check([skillId]);
    maintenance.clearBatchItem(skillId);
    setChosen((current) => new Set(current).add(skillId));
  };

  return <Dialog title={t("update.queueTitle")} onClose={handleClose} width={620} scrollable={false}>
    <div className="shrink-0">
      <p className="text-[12px] leading-relaxed text-muted">{t("update.reviewBody")}</p>
      <p className="mt-1.5 text-[11.5px] text-muted">{t("update.queueNote")}</p>
      {rows.length > 0 && (
        <div className="mt-3 flex items-center justify-between gap-2 pb-2">
          <label className="flex items-center gap-2 text-[12px]">
            <input
              type="checkbox"
              disabled={disabled || available.length === 0}
              checked={available.length > 0 && selected.length === available.length}
              onChange={() => setChosen(selected.length === available.length ? new Set() : new Set(available.map((skill) => skill.id)))}
            />
            {t("update.selectAll")}
          </label>
          <span className="text-[11.5px] text-muted tabular-nums">{selected.length} / {available.length}</span>
        </div>
      )}
    </div>

    {rows.length === 0 ? (
      <p className="mt-4 text-[13px] text-muted">{t("update.queueEmpty")}</p>
    ) : (
      <ul className="min-h-0 flex-1 divide-y divide-line overflow-y-auto rounded-md border border-line px-3" aria-label={t("update.queueTitle")}>
        {rows.map((skill) => {
          const state = maintenance.states.get(skill.id);
          const item = progress.get(skill.id);
          const outcome = item?.status === "updated" ? item.outcome : null;
          const failed = item?.status === "failed" ? item.message : state?.status === "failed" ? state.message : null;
          const canSelect = state?.status === "available" && item?.status !== "updated";
          return <li key={skill.id} className="py-2.5">
            <div className="flex items-start gap-2.5">
              <input
                type="checkbox"
                className="mt-0.5"
                aria-label={t("update.selectSkill", { name: skill.name })}
                disabled={disabled || !canSelect}
                checked={canSelect && chosen.has(skill.id)}
                onChange={() => setChosen((current) => {
                  const next = new Set(current);
                  next.has(skill.id) ? next.delete(skill.id) : next.add(skill.id);
                  return next;
                })}
              />
              <div className="min-w-0 flex-1 text-[12px]">
                <div className="flex items-center gap-1.5">
                  <p className="truncate font-medium">{skill.name}</p>
                  {item?.status === "updating" && <Loader2 size={12} className="shrink-0 animate-spin text-muted" />}
                  {outcome && <Check size={12} className="shrink-0 text-fg" />}
                </div>
                {state?.status === "available" && !outcome && <>
                  <p className="mt-0.5 text-[11.5px] text-muted">{state.affectedAgents.map((agent) => agentLabel(agent, agents, t)).join(", ")}</p>
                  <p title={`${state.oldRevision} → ${state.newRevision}`} className="selectable mt-0.5 break-all font-mono text-[10.5px] text-faint">{state.oldRevision.slice(0, 12)} → {state.newRevision.slice(0, 12)}</p>
                </>}
                {item?.status === "updating" && <p className="mt-1 text-muted" role="status">{t("update.updating")}</p>}
                {item?.status === "cancelled" && !outcome && <p className="mt-1 text-muted">{t("update.cancelled")}</p>}
                {outcome && <div className="mt-1">
                  <p>{t("update.updated")}</p>
                  <button onClick={() => api.reveal(outcome.backupPath)} className="mt-1 inline-flex items-center gap-1 text-muted hover:text-fg" title={outcome.backupPath}><FolderOpen size={12} />{t("update.backup")}</button>
                  <p className="selectable mt-0.5 break-all font-mono text-[10.5px] text-faint">{outcome.backupPath}</p>
                </div>}
                {failed && <p className="selectable mt-1 break-words text-danger">{failed}</p>}
                {state?.status === "current" && !outcome && <p className="mt-1 text-muted">{t("update.current")}</p>}
                {state?.status === "unsupported" && <p className="mt-1 text-muted">{unsupportedMessages[state.reason] ? t(unsupportedMessages[state.reason]) : state.reason}</p>}
              </div>
              {failed && <Button disabled={disabled} onClick={() => void retry(skill.id)}><RefreshCw size={12} />{t("update.retry")}</Button>}
            </div>
          </li>;
        })}
      </ul>
    )}

    <div className="mt-3 shrink-0 border-t border-line pt-3">
      {activeIds.length > 0 && (
        <div className="mb-2.5 space-y-1.5">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
            <div className="h-full rounded-full bg-accent transition-[width] duration-150" style={{ width: `${pct}%` }} />
          </div>
          <div className="text-[12px] text-muted tabular-nums" aria-live="polite">
            {cancelling
              ? t("update.stopping")
              : stopped && !running
                ? t("update.queueStopped", { n: finished, total: activeIds.length })
                : t("update.queueProgress", { n: finished, total: activeIds.length })}
          </div>
        </div>
      )}
      {error && <p className="selectable mb-2 text-[12px] text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button onClick={handleClose}>{t("common.close")}</Button>
        {running ? (
          <Button variant="danger" disabled={cancelling} onClick={() => maintenance.stopBatch()}>
            {cancelling ? t("update.stopping") : t("update.stop")}
          </Button>
        ) : (
          <Button variant="primary" disabled={disabled || selected.length === 0} onClick={() => void run()}>
            {t("update.updateSelected", { n: selected.length })}
          </Button>
        )}
      </div>
    </div>
  </Dialog>;
}
