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
}

export function createServices(
  prisma: PrismaClient,
  authConfig?: AuthConfig | null
): AppServices {
  const communityRepository = new PrismaCommunityRepository(prisma);
  const walletRepository = new PrismaWalletRepository(prisma);
  const wallets = new WalletService(walletRepository);

  const services: AppServices = {
    community: new CommunityService(communityRepository),
    wallets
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
    services.authorisation = new AuthorisationService(
      new PrismaAuthorisationRepository(prisma)
    );
  }

  return services;
}
