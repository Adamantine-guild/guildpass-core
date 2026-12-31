import type { PrismaClient } from "@prisma/client";
import { CommunityService } from "./modules/communities/community.service.js";
import { PrismaCommunityRepository } from "./infrastructure/database/community.repository.js";

/**
 * Application service composition root.
 *
 * This is the single place where infrastructure adapters are bound to
 * domain services. `buildApp` receives the resulting services; routes
 * (added in later phases) consume them without knowing about Prisma.
 *
 * Unit tests bypass this entirely by constructing services with fake
 * repositories; integration tests construct `PrismaCommunityRepository`
 * directly against a disposable database.
 */
export interface AppServices {
  community: CommunityService;
}

export function createServices(prisma: PrismaClient): AppServices {
  const communityRepository = new PrismaCommunityRepository(prisma);
  return {
    community: new CommunityService(communityRepository)
  };
}
