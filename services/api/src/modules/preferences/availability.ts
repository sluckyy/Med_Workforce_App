import type { AvailabilityStatus, PrismaClient } from "@prisma/client";
import { expandBlock, type Occurrence } from "./recurrence.js";

/**
 * A practitioner's availability as concrete intervals over a range —
 * explicit blocks plus every occurrence of their recurring ones. This is
 * the one place recurrence is expanded; the eligibility evaluator and the
 * vacancy matcher both go through it, so neither can see a recurring
 * block differently from the other.
 */
export async function availabilityOccurrences(
  prisma: PrismaClient,
  practitionerId: string,
  status: AvailabilityStatus,
  rangeStart: Date,
  rangeEnd: Date,
): Promise<Occurrence[]> {
  const blocks = await prisma.availability.findMany({
    where: {
      practitionerId,
      status,
      // Anything starting before the range ends might reach into it,
      // directly or by recurrence; the expander does the exact check.
      startAt: { lt: rangeEnd },
    },
  });
  return blocks
    .flatMap((b) => expandBlock(b, rangeStart, rangeEnd))
    .sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
}

export function firstOverlap(occurrences: Occurrence[], startAt: Date, endAt: Date): Occurrence | undefined {
  return occurrences.find((o) => o.startAt < endAt && o.endAt > startAt);
}
