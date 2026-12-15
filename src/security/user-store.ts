import { randomBytes } from 'node:crypto';
import { Role, User, UserProfile } from '../types';
import { CryptoSecurity } from './crypto';
import { SqlStore } from './sql-store';
import { ClientValidationError } from './validation-error';

export class UserStore {
  private sqlStore: SqlStore;

  constructor(sqlStore: SqlStore) {
    this.sqlStore = sqlStore;
  }

  /**
   * Returns whether any administrative or user accounts exist
   */
  public hasUsers(): boolean {
    return this.sqlStore.getUserCount() > 0;
  }

  public createUser(username: string, password: string, role: Role): UserProfile {
    const cleanUsername = username.trim().toLowerCase();
    if (!cleanUsername || cleanUsername.length < 3) {
      throw new ClientValidationError('USERNAME_TOO_SHORT');
    }
    if (!password || password.length < 6) {
      throw new ClientValidationError('PASSWORD_TOO_SHORT');
    }

    const existing = this.sqlStore.getUserByUsername(cleanUsername);
    if (existing) {
      throw new ClientValidationError('USER_ALREADY_EXISTS');
    }

    const { hash, salt } = CryptoSecurity.hashPassword(password);
    const id = `usr_${Date.now()}_${randomBytes(4).toString('hex')}`;

    const user: User = {
      id,
      username: cleanUsername,
      passwordHash: hash,
      salt,
      role: role.toLowerCase(),
      createdAt: Date.now()
    };

    return this.sqlStore.createUser(user);
  }

  public verifyCredentials(username: string, password: string): User | null {
    const cleanUsername = username.trim().toLowerCase();
    const user = this.sqlStore.getUserByUsername(cleanUsername);
    if (!user || user.isActive === false) return null;

    const isValid = CryptoSecurity.verifyPassword(password, user.salt, user.passwordHash);
    if (isValid) {
      user.lastLoginAt = Date.now();
      this.sqlStore.updateLastLogin(user.id, user.lastLoginAt);
      return user;
    }
    return null;
  }

  public getUserById(id: string): User | null {
    return this.sqlStore.getUserById(id);
  }

  public listUsers(): UserProfile[] {
    return this.sqlStore.listUsers();
  }

  public deleteUser(id: string): boolean {
    const user = this.sqlStore.getUserById(id);
    if (!user) return false;

    // Prevent deleting the last remaining admin
    if (user.role === 'admin') {
      const allUsers = this.sqlStore.listUsers();
      const adminCount = allUsers.filter(u => u.role === 'admin' && u.isActive !== false).length;
      if (adminCount <= 1 && user.isActive !== false) {
        throw new ClientValidationError('LAST_ADMIN_PROTECTED');
      }
    }

    return this.sqlStore.deleteUser(id);
  }

  public setUserActive(id: string, isActive: boolean, actorUserId?: string): boolean {
    const user = this.sqlStore.getUserById(id);
    if (!user) return false;

    if (!isActive) {
      if (actorUserId && actorUserId === id) {
        throw new ClientValidationError('SELF_DEACTIVATION_FORBIDDEN');
      }
      if (user.role === 'admin' && user.isActive !== false) {
        const activeAdmins = this.sqlStore.listUsers().filter(u => u.role === 'admin' && u.isActive !== false).length;
        if (activeAdmins <= 1) {
          throw new ClientValidationError('LAST_ADMIN_PROTECTED');
        }
      }
    }

    return this.sqlStore.setUserActive(id, isActive);
  }

  public updatePassword(userId: string, newPass: string): boolean {
    if (!newPass || newPass.length < 6) {
      throw new ClientValidationError('PASSWORD_TOO_SHORT');
    }
    const { hash, salt } = CryptoSecurity.hashPassword(newPass);
    return this.sqlStore.updateUserPassword(userId, hash, salt, false);
  }

  public changePassword(userId: string, newPass: string): boolean {
    if (!newPass || newPass.length < 6) {
      throw new ClientValidationError('NEW_PASSWORD_TOO_SHORT');
    }
    const { hash, salt } = CryptoSecurity.hashPassword(newPass);
    return this.sqlStore.updateUserPassword(userId, hash, salt, false);
  }

  public resetAdminTemporaryPassword(temporaryPassword: string): User {
    return this.resetOrCreateAdmin({
      username: 'admin',
      password: temporaryPassword,
      mustChangePassword: true,
      clearExisting: false
    });
  }

  /**
   * Resets an existing administrator account or creates one if missing (even after table clear).
   * Optionally clears all existing users and active sessions first for a clean reset.
   */
  public resetOrCreateAdmin(options: {
    username?: string;
    password: string;
    mustChangePassword?: boolean;
    clearExisting?: boolean;
  }): User {
    const cleanUsername = (options.username || 'admin').trim().toLowerCase();
    if (!cleanUsername || cleanUsername.length < 3) {
      throw new ClientValidationError('USERNAME_TOO_SHORT');
    }
    if (!options.password || options.password.length < 6) {
      throw new ClientValidationError('TEMP_PASSWORD_TOO_SHORT');
    }

    if (options.clearExisting) {
      this.sqlStore.clearAllUsers();
    }

    const { hash, salt } = CryptoSecurity.hashPassword(options.password);
    const mustChange = Boolean(options.mustChangePassword);

    let admin = this.sqlStore.getUserByUsername(cleanUsername);
    if (!admin) {
      const id = `usr_admin_${randomBytes(4).toString('hex')}`;
      const newUser: User = {
        id,
        username: cleanUsername,
        passwordHash: hash,
        salt,
        role: 'admin',
        createdAt: Date.now(),
        mustChangePassword: mustChange,
        tokenVersion: 1,
        isActive: true
      };
      this.sqlStore.createUser(newUser);
      admin = this.sqlStore.getUserById(id)!;
    } else {
      if (admin.role !== 'admin') {
        this.sqlStore.updateUserRole(admin.id, 'admin');
      }
      if (admin.isActive === false) {
        this.sqlStore.setUserActive(admin.id, true);
      }
      this.sqlStore.updateUserPassword(admin.id, hash, salt, mustChange);
      admin = this.sqlStore.getUserById(admin.id)!;
    }
    return admin;
  }

  public updateRole(userId: string, newRole: Role): boolean {
    return this.sqlStore.updateUserRole(userId, newRole);
  }

  public revokeUserSessions(userId: string): boolean {
    return this.sqlStore.revokeUserSessions(userId);
  }

  public clearAllUsers(): void {
    this.sqlStore.clearAllUsers();
  }
}
