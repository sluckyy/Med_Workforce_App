import type { Prisma, PrismaClient, SourcingRun, Vacancy } from "@prisma/client";
import { z } from "zod";
import { prisma as rootPrisma } from "../../prisma.js";
import { notifyPanelOfOpenStage } from "./panel-notify.js";

/**
 * The staged audience cascade the spec's vacancy state machine names
 * (PANEL_AGENCY_OPEN / DIRECT_POOL_OPEN / ALL_OPEN). Vacancy.status stays
 * SOURCING throughout; the SourcingRun's current stage is what decides
 * who may put a candidate forward *right now*:
 *
 *   DIRECT_POOL  — registered practitioners may apply; agencies may not
 *   PANEL_AGENCY — panel agencies may propose; direct applicants may not
 *   ALL          — both
 *
 * A SourcingPolicy is an ordered list of stages, each with an optional
 * duration; the last stage is open-ended. A vacancy with no policy is a
 * single ALL stage — exactly the behaviour before cascades existed, so
 * nothing changes for organisations that never author one.
 *
 * Stages advance lazily on read (the same pattern as share expiry): the
 * run's history records when each stage was entered, and any stage whose
 * duration has elapsed is rolled forward and persisted the next time the
 * vacancy is looked at. Staff can also advance a stage early; later
 * stages then count from that moment, which is what "we gave the direct
 * pool its day and are opening to agencies now" means.
 */
export const AUDIENCES = ["DIRECT_POOL", "PANEL_AGENCY", "ALL"] as const;
export type Audience = (typeof AUDIENCES)[number];

export const sourcingStagesSchema = z
  .array(
    z
      .object({
        audience: z.enum(AUDIENCES),
        // How long this stage lasts before the next opens. Omitted on the
        // last stage (open-ended); on an earlier stage it is required,
        // otherwise the cascade could never move on by itself.
        durationHours: z.number().positive().max(24 * 90).optional(),
      })
      .strict(),
  )
  .min(1)
  .max(6)
  .refine((stages) => stages.slice(0, -1).every((s) => s.durationHours !== undefined), {
    message: "Every stage except the last needs a durationHours",
  });

export type SourcingStages = z.infer<typeof sourcingStagesSchema>;

export function stageName(audience: Audience): string {
  return `${audience}_OPEN`;
}

interface HistoryEntry {
  index: number;
  stage: string;
  enteredAt: string;
  by?: "schedule" | "staff";
  // Set once the panel has been told this stage opened to agencies.
  notifiedAt?: string;
}

// Marks the current stage's entry as notified and tells the panel, once.
// Two replicas observing the same roll-forward at the same instant could
// both send; the mark is written before the send to keep that window to
// a single tick, and a duplicate email is the worst case.
async function notifyIfAgenciesAdmitted(db: Db, runId: string, history: HistoryEntry[], stages: SourcingStages, vacancyId: string) {
  const last = history[history.length - 1];
  if (!last || last.notifiedAt) return;
  if (!audienceAdmits(stages[last.index].audience, "AGENCY")) return;
  last.notifiedAt = new Date().toISOString();
  await db.sourcingRun.update({ where: { id: runId }, data: { stageHistoryJson: history as unknown as Prisma.InputJsonValue } });
  void notifyPanelOfOpenStage(rootPrisma, vacancyId, last.stage).catch(() => undefined);
}

export interface SourcingState {
  policyName: string | null;
  stageIndex: number;
  stage: string;
  audience: Audience;
  stageEnteredAt: Date | null;
  nextStageAt: Date | null;
  isLastStage: boolean;
  stages: SourcingStages | null;
  runId: string | null;
}

const OPEN_TO_ALL: SourcingState = {
  policyName: null,
  stageIndex: 0,
  stage: stageName("ALL"),
  audience: "ALL",
  stageEnteredAt: null,
  nextStageAt: null,
  isLastStage: true,
  stages: null,
  runId: null,
};

export function audienceAdmits(audience: Audience, who: "DIRECT" | "AGENCY"): boolean {
  if (audience === "ALL") return true;
  return who === "DIRECT" ? audience === "DIRECT_POOL" : audience === "PANEL_AGENCY";
}

type Db = PrismaClient | Prisma.TransactionClient;

// Opens the cascade for a vacancy that has a policy. Called when the
// vacancy goes SOURCING; a vacancy without a policy gets no run.
export async function startSourcingRun(db: Db, vacancy: Vacancy): Promise<SourcingRun | null> {
  if (!vacancy.sourcingPolicyId) return null;
  const policy = await db.sourcingPolicy.findUnique({ where: { id: vacancy.sourcingPolicyId } });
  if (!policy) return null;
  const stages = sourcingStagesSchema.parse(policy.stagesJson);
  const now = new Date();
  const history: HistoryEntry[] = [{ index: 0, stage: stageName(stages[0].audience), enteredAt: now.toISOString(), by: "schedule" }];
  const run = await db.sourcingRun.create({
    data: {
      vacancyId: vacancy.id,
      policyId: policy.id,
      policyVersion: policy.version,
      currentStage: history[0].stage,
      openedAt: now,
      stageHistoryJson: history as unknown as Prisma.InputJsonValue,
    },
  });
  await notifyIfAgenciesAdmitted(db, run.id, history, stages, vacancy.id);
  return run;
}

// The vacancy's current stage, rolling any elapsed stages forward first.
export async function resolveSourcingState(db: Db, vacancyId: string, now = new Date()): Promise<SourcingState> {
  const run = await db.sourcingRun.findFirst({
    where: { vacancyId },
    orderBy: { openedAt: "desc" },
    include: { policy: true },
  });
  if (!run) return OPEN_TO_ALL;
  const parsed = sourcingStagesSchema.safeParse(run.policy.stagesJson);
  // An unreadable policy must not silently close a vacancy to everyone or
  // open it to everyone: it is reported as ALL with the policy named, and
  // the schema at authoring time is what keeps this a never-happens.
  if (!parsed.success) return { ...OPEN_TO_ALL, policyName: run.policy.name, runId: run.id };
  const stages = parsed.data;
  const history = ((run.stageHistoryJson as unknown as HistoryEntry[] | null) ?? []).slice();
  let last = history[history.length - 1] ?? { index: 0, stage: stageName(stages[0].audience), enteredAt: run.openedAt.toISOString() };
  let changed = history.length === 0;
  if (changed) history.push(last);
  // Roll forward every stage whose duration has elapsed.
  while (last.index < stages.length - 1) {
    const duration = stages[last.index].durationHours;
    if (duration === undefined) break;
    const ends = new Date(new Date(last.enteredAt).getTime() + duration * 3_600_000);
    if (now < ends) break;
    last = { index: last.index + 1, stage: stageName(stages[last.index + 1].audience), enteredAt: ends.toISOString(), by: "schedule" };
    history.push(last);
    changed = true;
  }
  if (changed) {
    await db.sourcingRun.update({
      where: { id: run.id },
      data: { currentStage: last.stage, stageHistoryJson: history as unknown as Prisma.InputJsonValue },
    });
  }
  await notifyIfAgenciesAdmitted(db, run.id, history, stages, vacancyId);
  const isLast = last.index >= stages.length - 1;
  const duration = stages[last.index].durationHours;
  return {
    policyName: run.policy.name,
    stageIndex: last.index,
    stage: last.stage,
    audience: stages[last.index].audience,
    stageEnteredAt: new Date(last.enteredAt),
    nextStageAt: !isLast && duration !== undefined ? new Date(new Date(last.enteredAt).getTime() + duration * 3_600_000) : null,
    isLastStage: isLast,
    stages,
    runId: run.id,
  };
}

// Staff moving the cascade on early. Returns the new state, or null when
// there is no run or no later stage to move to.
export async function advanceSourcingStage(db: Db, vacancyId: string, now = new Date()): Promise<SourcingState | null> {
  const state = await resolveSourcingState(db, vacancyId, now);
  if (!state.runId || !state.stages || state.isLastStage) return null;
  const run = await db.sourcingRun.findUniqueOrThrow({ where: { id: state.runId } });
  const history = ((run.stageHistoryJson as unknown as HistoryEntry[] | null) ?? []).slice();
  const next: HistoryEntry = {
    index: state.stageIndex + 1,
    stage: stageName(state.stages[state.stageIndex + 1].audience),
    enteredAt: now.toISOString(),
    by: "staff",
  };
  history.push(next);
  await db.sourcingRun.update({
    where: { id: run.id },
    data: { currentStage: next.stage, stageHistoryJson: history as unknown as Prisma.InputJsonValue },
  });
  await notifyIfAgenciesAdmitted(db, run.id, history, state.stages, vacancyId);
  return resolveSourcingState(db, vacancyId, now);
}

export function serializeSourcingState(s: SourcingState) {
  return {
    policyName: s.policyName,
    stage: s.stage,
    audience: s.audience,
    stageEnteredAt: s.stageEnteredAt,
    nextStageAt: s.nextStageAt,
    isLastStage: s.isLastStage,
    directApplicantsAdmitted: audienceAdmits(s.audience, "DIRECT"),
    agenciesAdmitted: audienceAdmits(s.audience, "AGENCY"),
  };
}
