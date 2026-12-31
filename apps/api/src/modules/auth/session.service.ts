import { SignJWT, jwtVerify } from "jose";
import { randomUUID } from "node:crypto";
import { AppError } from "../../errors/app-error.js";
import type { AuthConfig } from "../../config.js";
import type { AuthenticatedPrincipal } from "./types.js";
import type { WalletService } from "../wallets/wallet.service.js";

/**
 * Session token service (SEP-10 JWT profile).
 *
 * Format: compact JWS, HS256 only. Verification pins the algorithm,
 * issuer, audience and required claims, which prevents algorithm-
 * confusion and cross-environment token reuse. Tokens are short-lived
 * (bounded by AUTH_TOKEN_TTL_SECONDS, max 1h) and carry no community
 * permissions — authorisation is always resolved from current database
 * state.
 *
 * Revocation strategy: there are no refresh tokens and no server-side
 * session store. A token remains valid until `exp`; it stops working
 * immediately if the underlying Wallet row is removed, and permission
 * changes take effect on the next request regardless of token age.
 * For stronger revocation guarantees a future phase can add a session
 * allow-list or shorter TTLs.
 */
export class SessionService {
  private readonly secret: Uint8Array;

  constructor(
    private readonly config: AuthConfig,
    private readonly wallets: WalletService
  ) {
    this.secret = new TextEncoder().encode(config.tokenSecret);
  }

  async issueToken(input: {
    address: string;
    network: string;
  }): Promise<{ token: string; expiresAt: Date; sessionId: string }> {
    const sessionId = randomUUID();
    const expiresAt = new Date(Date.now() + this.config.tokenTtlSeconds * 1000);

    const token = await new SignJWT({ network: input.network })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuer(this.config.tokenIssuer)
      .setAudience(this.config.tokenAudience)
      .setSubject(input.address)
      .setJti(sessionId)
      .setIssuedAt()
      .setExpirationTime(expiresAt)
      .sign(this.secret);

    return { token, expiresAt, sessionId };
  }

  /**
   * Verifies a bearer token and resolves the authenticated principal.
   * Every failure mode produces the same public error so clients cannot
   * probe which check failed.
   */
  async verifyAccessToken(token: string): Promise<AuthenticatedPrincipal> {
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new AppError("AUTHENTICATION_REQUIRED", "A valid access token is required.");
    }

    let payload;
    try {
      const result = await jwtVerify(token.trim(), this.secret, {
        issuer: this.config.tokenIssuer,
        audience: this.config.tokenAudience,
        algorithms: ["HS256"],
        requiredClaims: ["iss", "sub", "aud", "iat", "exp", "jti"]
      });
      payload = result.payload;
    } catch {
      throw new AppError("AUTHENTICATION_REQUIRED", "The access token is invalid or expired.");
    }

    const address = payload.sub;
    const network = payload.network;
    const sessionId = payload.jti;
    if (
      typeof address !== "string" ||
      typeof network !== "string" ||
      typeof sessionId !== "string"
    ) {
      throw new AppError("AUTHENTICATION_REQUIRED", "The access token is invalid or expired.");
    }

    const wallet = await this.wallets.findByAddress(address, network);
    if (!wallet) {
      throw new AppError("AUTHENTICATION_REQUIRED", "The access token is invalid or expired.");
    }

    return {
      walletId: wallet.id,
      accountAddress: wallet.address,
      network: wallet.network,
      sessionId
    };
  }
}
