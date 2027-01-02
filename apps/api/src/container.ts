import type { PrismaClient } from "@prisma/client";
import type { AuthConfig } from "./config.js";
import { CommunityService } from "./modules/communities/community.service.js";
import { PrismaCommunityRepository } from "./infrastructure/database/community.repository.js";
import { WalletService } from "./modules/wallets/wallet.service.js";
import { PrismaWalletRepository } from "./infrastructure/database/wallet.repository.js";
import { PrismaAuthChallengeRepository } from "./infrastructure/database/auth-challenge.repository.js";
import { AuthenticationService } from "./modules/auth/authentication.service.js";
import { SessionService } from "./modules/auth/session.service.js";
import { AuthorisationService } from "./modules/authorisation/authorisation.service.js";
import { PrismaAuthorisationRepository } from "./infrastructure/database/authorisation.repository.js";
import { CommunityCreationService } from "./modules/communities/community-creation.service.js";
import { CommunityAccessService } from "./modules/communities/community-access.service.js";
import { PrismaCommunityBootstrapRepository } from "./infrastructure/database/community-bootstrap.repository.js";
import { PrismaAccessibleCommunityRepository } from "./infrastructure/database/community-access.repository.js";
import { PrismaCommunityUnitOfWork } from "./infrastructure/database/community-unit-of-work.js";
import { MemberService } from "./modules/administration/member.service.js";
import { RoleService } from "./modules/administration/role.service.js";
import { PrismaMemberRepository } from "./infrastructure/database/member.repository.js";
import { PrismaRoleRepository } from "./infrastructure/database/role.repository.js";
import { PrismaAdministrationUnitOfWork } from "./infrastructure/database/administration-unit-of-work.js";
import { PassDefinitionService } from "./modules/passes/pass-definition.service.js";
import { PassService } from "./modules/passes/pass.service.js";
import { PrismaPassDefinitionRepository } from "./infrastructure/database/pass-definition.repository.js";
import { PrismaPassRepository } from "./infrastructure/database/pass.repository.js";
import { PrismaPassUnitOfWork } from "./infrastructure/database/pass-unit-of-work.js";

/**
 * Application service composition root.
 *
 * This is the single place where infrastructure adapters are bound to
 * domain services. `buildApp` receives the resulting services; routes
 * consume them without knowing about Prisma.
 *
 * Authentication services exist only when a complete `AuthConfig` is
 * supplied — an API without auth configuration exposes no auth surface.
 *
 * Unit tests bypass this entirely by constructing services with fake
 * repositories; integration tests construct the Prisma adapters
 * directly against a disposable database.
 */
export interface AppServices {
  community: CommunityService;
  wallets: WalletService;
  authentication?: AuthenticationService;
  sessions?: SessionService;
  authorisation?: AuthorisationService;
  communityCreation?: CommunityCreationService;
  communityAccess?: CommunityAccessService;
  members?: MemberService;
  roles?: RoleService;
  passDefinitions?: PassDefinitionService;
  passes?: PassService;
}

export function createServices(
  prisma: PrismaClient,
  authConfig?: AuthConfig | null
): AppServices {
  const communityRepository = new PrismaCommunityRepository(prisma);
  const walletRepository = new PrismaWalletRepository(prisma);
  const wallets = new WalletService(walletRepository);

  const community = new CommunityService(communityRepository);
  const authorisation = new AuthorisationService(
    new PrismaAuthorisationRepository(prisma)
  );

  const services: AppServices = {
    community,
    wallets,
    authorisation,
    // Public Community workflows: atomic ownership bootstrap for
    // creation, and the authorised access service for list/get/update.
    communityCreation: new CommunityCreationService(
      new PrismaCommunityBootstrapRepository(prisma)
    ),
    communityAccess: new CommunityAccessService(
      authorisation,
      community,
      new PrismaAccessibleCommunityRepository(prisma),
      new PrismaCommunityUnitOfWork(prisma)
    ),
    // Community administration: member onboarding/membership lifecycle
    // and role/assignment management. Shares the authorisation service
    // and runs mutations in Serializable administration transactions.
    members: new MemberService(
      new PrismaMemberRepository(prisma),
      new PrismaAdministrationUnitOfWork(prisma),
      authorisation
    ),
    roles: new RoleService(
      new PrismaRoleRepository(prisma),
      new PrismaMemberRepository(prisma),
      new PrismaAdministrationUnitOfWork(prisma),
      authorisation
    ),
    // Pass lifecycle: definitions and issued off-chain credentials.
    // Shares the authorisation service; mutations run in Serializable
    // pass transactions with the community row lock.
    passDefinitions: new PassDefinitionService(
      new PrismaPassDefinitionRepository(prisma),
      new PrismaPassUnitOfWork(prisma),
      authorisation
    ),
    passes: new PassService(
      new PrismaPassRepository(prisma),
      new PrismaPassUnitOfWork(prisma),
      authorisation
    )
  };

  if (authConfig) {
    const challenges = new PrismaAuthChallengeRepository(prisma);
    const sessions = new SessionService(authConfig, wallets);
    services.authentication = new AuthenticationService(
      authConfig,
      challenges,
      wallets,
      sessions
    );
    services.sessions = sessions;
    services.authorisation = authorisation;
  }

  return services;
}
