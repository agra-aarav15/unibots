import type { Actor } from "@unibot/contracts";
import type { PrismaClient } from "@unibot/db";
import { IsolationError } from "@unibot/db";
import { describe, expect, it, vi } from "vitest";
import { approveArtifact } from "./artifacts.js";

const actor: Actor = {
  userId: "user-1",
  spaceId: "space-1",
  email: "owner@example.com",
  isDeploymentOwner: false,
};

type Row = {
  id: string;
  spaceId: string;
  userId: string;
  deliveryApprovedAt: Date | null;
  deliveryApprovedBy: string | null;
};

// Matches only the where-fields this service uses: id, spaceId, userId and deliveryApprovedAt.
function fakePrisma(rows: Row[]) {
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => {
      if (key === "deliveryApprovedAt") return row.deliveryApprovedAt === value;
      return (row as unknown as Record<string, unknown>)[key] === value;
    });
  const artifact = {
    updateMany: vi.fn(
      async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const hits = rows.filter((row) => matches(row, where));
        for (const row of hits) Object.assign(row, data);
        return { count: hits.length };
      },
    ),
    findFirst: vi.fn(
      async ({ where }: { where: Record<string, unknown> }) =>
        rows.find((row) => matches(row, where)) ?? null,
    ),
  };
  return { prisma: { artifact } as unknown as Pick<PrismaClient, "artifact">, artifact };
}

function row(overrides: Partial<Row> = {}): Row {
  return {
    id: "artifact-1",
    spaceId: "space-1",
    userId: "user-1",
    deliveryApprovedAt: null,
    deliveryApprovedBy: null,
    ...overrides,
  };
}

describe("approveArtifact", () => {
  it("starts an artifact with no delivery approval", async () => {
    const { artifact } = fakePrisma([row()]);
    const stored = await artifact.findFirst({ where: { id: "artifact-1" } });
    expect(stored?.deliveryApprovedAt).toBeNull();
    expect(stored?.deliveryApprovedBy).toBeNull();
  });

  it("persists the approver and a timestamp, and returns them", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-18T09:00:00.000Z"));
    try {
      const rows = [row()];
      const { prisma } = fakePrisma(rows);
      const result = await approveArtifact({ prisma }, actor, { id: "artifact-1" });

      expect(rows[0]?.deliveryApprovedBy).toBe("user-1");
      expect(rows[0]?.deliveryApprovedAt).toEqual(new Date("2026-11-18T09:00:00.000Z"));
      expect(result).toEqual({
        id: "artifact-1",
        deliveryApprovedAt: "2026-11-18T09:00:00.000Z",
        deliveryApprovedBy: "user-1",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the first approval when approved again", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-18T09:00:00.000Z"));
      const rows = [row()];
      const { prisma } = fakePrisma(rows);
      await approveArtifact({ prisma }, actor, { id: "artifact-1" });
      vi.setSystemTime(new Date("2026-11-19T09:00:00.000Z"));
      const again = await approveArtifact({ prisma }, actor, { id: "artifact-1" });

      expect(rows[0]?.deliveryApprovedAt).toEqual(new Date("2026-11-18T09:00:00.000Z"));
      expect(again.deliveryApprovedAt).toBe("2026-11-18T09:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an artifact outside the actor's space or user and leaves it unapproved", async () => {
    const rows = [row({ spaceId: "space-2" }), row({ id: "artifact-2", userId: "user-2" })];
    const { prisma } = fakePrisma(rows);

    await expect(approveArtifact({ prisma }, actor, { id: "artifact-1" })).rejects.toBeInstanceOf(
      IsolationError,
    );
    await expect(approveArtifact({ prisma }, actor, { id: "artifact-2" })).rejects.toBeInstanceOf(
      IsolationError,
    );
    expect(rows.every((item) => item.deliveryApprovedAt === null)).toBe(true);
  });
});
