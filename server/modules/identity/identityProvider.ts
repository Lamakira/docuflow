/**
 * IdentityProvider port (#106, ADR-0007). Application code that talks to Clerk
 * talks only to this surface. Clerk types stay inside the adapter.
 */

export type IdentityProviderConfig = {
  secretKey?: string;
  publishableKey?: string;
};

export class IdentityProviderError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "IdentityProviderError";
  }
}

export class IdentityProviderClosedError extends IdentityProviderError {
  constructor(detail = "Clerk credentials are not configured") {
    super(detail);
    this.name = "IdentityProviderClosedError";
  }
}

export class IdentityProviderImportError extends IdentityProviderError {
  constructor(detail: string) {
    super(detail);
    this.name = "IdentityProviderImportError";
  }
}

export class IdentitySessionError extends IdentityProviderError {
  constructor(detail = "invalid session token") {
    super(detail);
    this.name = "IdentitySessionError";
  }
}

export type PasswordImportRequest = {
  email: string;
  passwordHash: string;
  firstName?: string | null;
  lastName?: string | null;
};

export type ProviderIdentity = {
  providerSubjectId: string;
  email: string;
  /** Present when the provider holds one — Clerk's sign-up may not ask (#230). */
  firstName?: string | null;
  lastName?: string | null;
  /**
   * Whether the provider says it has challenged this address and the person
   * answered (#230). Reported, not judged: what to do about an unconfirmed
   * address is DocuFlow's policy, and self-service registration refuses one.
   */
  emailVerified?: boolean;
  /** The profile photo the User uploaded at the provider; null when they have none, never Clerk's generated default. */
  imageUrl?: string | null;
};

/**
 * Only the subject: DocuFlow reads the address off its own `users` row, and
 * fetching it from the provider cost a network round trip on every single
 * authenticated request for a field no caller ever looked at.
 */
export type IdentitySession = {
  providerSubjectId: string;
  /** Clerk `fva[1] >= 0` or `twoFactorEnabled`. DocuFlow decides; Clerk enrolled the factor. */
  secondFactorVerified: boolean;
  /** Token issued for the Platform Staff pool (`pla: "staff"`), not a customer User. */
  platformStaff: boolean;
  /**
   * The token's `azp` claim: the origin the session was minted for. `null` when
   * the token names none.
   */
  authorizedParty: string | null;
};

export type PasswordSetInviteRequest = {
  email: string;
};

export type PasswordSetInvite = {
  email: string;
  inviteId: string;
  /** True when the provider already held an outstanding invite, so nothing new was sent. */
  alreadyPending: boolean;
};

export interface IdentityProvider {
  importPasswordUser(request: PasswordImportRequest): Promise<ProviderIdentity>;
  authenticate(email: string, password: string): Promise<ProviderIdentity>;
  verifySessionToken(token: string): Promise<IdentitySession>;
  /**
   * The session token this provider keeps in a first-party cookie, from the
   * request's parsed cookies, or `undefined` when there is none. The provider
   * owns the cookie's name; the caller decides when a cookie may be read.
   */
  sessionTokenFromCookies(cookies: Readonly<Record<string, string>>): string | undefined;
  /**
   * Invite an address to set a password at the provider (#109). This is what an
   * OIDC-only User gets in place of an import — it is not a Workspace
   * Invitation, and it grants no Membership.
   */
  sendPasswordSetInvite(request: PasswordSetInviteRequest): Promise<PasswordSetInvite>;
  /** Addresses with an outstanding invite, for the drain's verifier. */
  pendingPasswordSetInvites(): Promise<string[]>;
  /**
   * Whether the provider holds an invitation for this address that the invitee
   * accepted (case-insensitive). DocuFlow sent it to that address, so its
   * acceptance is proof the person controls the mailbox.
   */
  hasAcceptedPasswordSetInvite(email: string): Promise<boolean>;
  /**
   * The identity this provider already holds for an address, if any. An invitee
   * who has set their password has one, which is how the drain tells an accepted
   * invite from an unanswered one.
   */
  findIdentityByEmail(email: string): Promise<ProviderIdentity | undefined>;
  /**
   * The identity behind a subject id (#230). A session token carries only the
   * subject, and self-service registration needs the address to create the User
   * with — so it is asked for once, at registration, and never again.
   */
  findIdentityBySubjectId(providerSubjectId: string): Promise<ProviderIdentity | undefined>;
  /**
   * Delete the identity behind a subject id at the provider (account erasure,
   * ADR-0015). An identity that is already gone resolves; any other failure throws.
   */
  deleteIdentity(providerSubjectId: string): Promise<void>;
}

/** bcrypt digest the IdentityProvider import accepts. The OIDC placeholder is not usable. */
const BCRYPT = /^\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53}$/;

export function isUsablePasswordHash(hash: string | null | undefined): boolean {
  return typeof hash === "string" && BCRYPT.test(hash);
}

export class UnconfiguredIdentityProvider implements IdentityProvider {
  async importPasswordUser(): Promise<ProviderIdentity> {
    this.closed();
  }

  async authenticate(): Promise<ProviderIdentity> {
    this.closed();
  }

  async verifySessionToken(): Promise<IdentitySession> {
    this.closed();
  }

  /** A closed provider reads no cookie, and says so rather than throwing. */
  sessionTokenFromCookies(): string | undefined {
    return undefined;
  }

  async sendPasswordSetInvite(): Promise<PasswordSetInvite> {
    this.closed();
  }

  async pendingPasswordSetInvites(): Promise<string[]> {
    this.closed();
  }

  async hasAcceptedPasswordSetInvite(): Promise<boolean> {
    this.closed();
  }

  async findIdentityByEmail(): Promise<ProviderIdentity | undefined> {
    this.closed();
  }

  async findIdentityBySubjectId(): Promise<ProviderIdentity | undefined> {
    this.closed();
  }

  async deleteIdentity(): Promise<void> {
    this.closed();
  }

  private closed(): never {
    throw new IdentityProviderClosedError();
  }
}
