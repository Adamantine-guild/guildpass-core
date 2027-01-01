import { PrismaClient } from "@prisma/client";

/**
 * Minimal database surface required by application infrastructure
 * (readiness probes today, repositories later). `PrismaClient` satisfies
 * this interface structurally; tests can inject a lightweight fake without
 * a real database.
 */
export interface DatabaseClient {
  $queryRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
  $disconnect?(): Promise<void>;
}

export function createPrismaClient(): PrismaClient {
  return new PrismaClient();
}

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma: PrismaClient =
  globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

export default prisma;
