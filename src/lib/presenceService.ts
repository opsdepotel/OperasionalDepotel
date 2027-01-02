/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, User } from 'firebase/auth';
import { auth, getFirestoreDb, ensureFirebaseAnonymousSession } from './firebase';
import { Role, UserProfile } from '../types';

type FirestoreModule = typeof import('firebase/firestore');
let cachedFirestoreModPromise: Promise<FirestoreModule> | null = null;

function loadFirestoreMod(): Promise<FirestoreModule> {
  if (!cachedFirestoreModPromise) {
    cachedFirestoreModPromise = import('firebase/firestore').catch((err) => {
      cachedFirestoreModPromise = null;
      throw err;
    });
  }
  return cachedFirestoreModPromise;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const currentUser = auth?.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: currentUser?.uid,
      email: currentUser?.email,
      emailVerified: currentUser?.emailVerified,
      isAnonymous: currentUser?.isAnonymous,
      tenantId: currentUser?.tenantId,
      providerInfo:
        currentUser?.providerData?.map((provider: any) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export type PresenceStatus = 'online' | 'idle' | 'offline';
export type PresenceDeviceType = 'mobile' | 'desktop';

export interface UserPresenceRecord {
  uid: string;
  email: string;
  userId: string;
  nama: string;
  role: 'USER' | 'MANAGER' | 'FINANCE' | 'DIREKTUR' | 'ADMINISTRATOR';
  divisi: string;
  subDivisi: string;
  status: PresenceStatus;
  deviceType: PresenceDeviceType;
  activeView: string;
  createdAtMs: number;
  lastSeenAtMs: number;
}

const VALID_ROLES = new Set(['USER', 'MANAGER', 'FINANCE', 'DIREKTUR', 'ADMINISTRATOR']);
const VALID_STATUSES = new Set<PresenceStatus>(['online', 'idle', 'offline']);
const VALID_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

const HEARTBEAT_INTERVAL_MS = 60_000; // 1 write per minute while visible (quota-friendly)
export const ONLINE_THRESHOLD_MS = 150_000; // 2.5 minutes -> Online
export const IDLE_THRESHOLD_MS = 300_000; // 5 minutes -> Idle; older -> Offline

function clampString(value: unknown, maxLen: number, fallback = ''): string {
  const s = String(value ?? '').trim();
  const base = s.length > 0 ? s : fallback;
  return base.slice(0, maxLen);
}

function normalizeRole(role?: Role | string | null): UserPresenceRecord['role'] {
  const upper = String(role || 'USER').trim().toUpperCase();
  if (VALID_ROLES.has(upper)) {
    return upper as UserPresenceRecord['role'];
  }
  return 'USER';
}

function detectDeviceType(): PresenceDeviceType {
  if (typeof navigator === 'undefined') return 'desktop';
  const ua = navigator.userAgent || '';
  return /Android|iPhone|iPad|iPod|Mobile|IEMobile|Opera Mini/i.test(ua) ? 'mobile' : 'desktop';
}

function toEpochMs(ts: unknown): number {
  if (!ts) return 0;
  if (typeof (ts as { toMillis?: () => number }).toMillis === 'function') {
    return (ts as { toMillis: () => number }).toMillis();
  }
  if (typeof ts === 'number') return ts;
  return 0;
}

export function computeEffectivePresenceStatus(
  record: Pick<UserPresenceRecord, 'status' | 'lastSeenAtMs'>,
  nowMs: number = Date.now()
): PresenceStatus {
  if (record.status === 'offline') return 'offline';
  if (!record.lastSeenAtMs) return 'offline';
  const ageMs = Math.max(0, nowMs - record.lastSeenAtMs);
  if (ageMs <= ONLINE_THRESHOLD_MS) {
    return record.status === 'idle' ? 'idle' : 'online';
  }
  if (ageMs <= IDLE_THRESHOLD_MS) {
    return 'idle';
  }
  return 'offline';
}

function buildSanitizedPresenceFields(
  fbUser: User,
  profile: UserProfile,
  activeRole: Role,
  activeView: string,
  status: PresenceStatus
) {
  const uid = clampString(fbUser.uid, 128);
  const rawEmail = clampString(profile.email || fbUser.email || '', 200);
  const email = rawEmail.length >= 3 ? rawEmail : 'user@depotel.co.id';
  const userId = clampString(profile.userId || '', 100);
  const nama = clampString(profile.nama || fbUser.displayName || profile.userId || email, 120, 'Pengguna');
  const role = normalizeRole(activeRole || profile.role);
  const divisi = clampString(profile.divisi || '', 80);
  const subDivisi = clampString(profile.subDivisi || '', 80);
  const safeStatus: PresenceStatus = VALID_STATUSES.has(status) ? status : 'online';
  const deviceType = detectDeviceType();
  const safeView = clampString(activeView || 'dashboard', 80, 'dashboard');

  return {
    uid,
    email,
    userId,
    nama,
    role,
    divisi,
    subDivisi,
    status: safeStatus,
    deviceType,
    activeView: safeView,
  };
}

// In-memory cache of UIDs whose presence document is already known to exist in Firestore
// Prevents calling updateDoc on a non-existent doc (which triggers permission-denied when rules check existing())
const knownExistingPresenceUids = new Set<string>();

export async function upsertUserPresence(
  profile: UserProfile,
  activeRole: Role,
  activeView: string,
  status: PresenceStatus = 'online'
): Promise<boolean> {
  const fbUser: User | null = auth?.currentUser || null;
  if (!fbUser || !fbUser.uid) {
    return false;
  }
  if (!VALID_ID_REGEX.test(fbUser.uid) || fbUser.uid.length > 128) {
    return false;
  }

  const [db, fsMod] = await Promise.all([getFirestoreDb(), loadFirestoreMod()]);
  if (!db) {
    return false;
  }
  const { doc, getDoc, serverTimestamp, setDoc, updateDoc } = fsMod;

  const fields = buildSanitizedPresenceFields(fbUser, profile, activeRole, activeView, status);
  const docPath = `user_presence/${fields.uid}`;
  const docRef = doc(db, 'user_presence', fields.uid);

  const updatePayload = {
    email: fields.email,
    userId: fields.userId,
    nama: fields.nama,
    role: fields.role,
    divisi: fields.divisi,
    subDivisi: fields.subDivisi,
    status: fields.status,
    deviceType: fields.deviceType,
    activeView: fields.activeView,
    lastSeenAt: serverTimestamp(),
  };

  // Fast path: if we already know the doc exists in this session, update directly (0 extra reads)
  if (knownExistingPresenceUids.has(fields.uid)) {
    try {
      await updateDoc(docRef, updatePayload);
      return true;
    } catch (fastUpdateErr: any) {
      knownExistingPresenceUids.delete(fields.uid);
      const fastCode = String(fastUpdateErr?.code || '');
      if (fastCode !== 'not-found' && fastCode !== 'permission-denied') {
        return false;
      }
      // Fall through to getDoc verification in case the document was deleted
    }
  }

  // Verify existence via getDoc first so create vs update hits the exact matching Firestore rule
  let docExists = false;
  try {
    const snap = await getDoc(docRef);
    docExists = snap.exists();
  } catch (getErr: any) {
    const getCode = String(getErr?.code || '');
    if (getCode === 'permission-denied') {
      try {
        handleFirestoreError(getErr, OperationType.GET, docPath);
      } catch {
        return false;
      }
    }
    return false;
  }

  if (docExists) {
    try {
      await updateDoc(docRef, updatePayload);
      knownExistingPresenceUids.add(fields.uid);
      return true;
    } catch (updateErr: any) {
      const code = String(updateErr?.code || '');
      if (code === 'permission-denied') {
        try {
          handleFirestoreError(updateErr, OperationType.UPDATE, docPath);
        } catch {
          return false;
        }
      }
      return false;
    }
  }

  try {
    await setDoc(docRef, {
      ...fields,
      createdAt: serverTimestamp(),
      lastSeenAt: serverTimestamp(),
    });
    knownExistingPresenceUids.add(fields.uid);
    return true;
  } catch (createErr: any) {
    const createCode = String(createErr?.code || '');
    if (createCode === 'permission-denied') {
      try {
        handleFirestoreError(createErr, OperationType.CREATE, docPath);
      } catch {
        return false;
      }
    }
    return false;
  }
}

export async function markCurrentUserOffline(
  profile: UserProfile | null,
  activeRole: Role,
  activeView: string
): Promise<void> {
  if (!profile) return;
  try {
    await upsertUserPresence(profile, activeRole, activeView, 'offline');
  } catch {
    // Non-blocking on unload/logout
  }
}

export function subscribeToOnlineUsers(
  onData: (records: UserPresenceRecord[]) => void,
  onError: (err: Error) => void
): () => void {
  const fbUser: User | null = auth?.currentUser || null;
  if (!fbUser || !fbUser.uid || fbUser.isAnonymous || fbUser.emailVerified !== true) {
    onData([]);
    return () => {};
  }

  let cancelled = false;
  let unsubscribeSnapshot: (() => void) | null = null;
  const collectionPath = 'user_presence';

  void Promise.all([getFirestoreDb(), loadFirestoreMod()])
    .then(([db, fsMod]) => {
      if (cancelled) return;
      if (!db) {
        onData([]);
        return;
      }
      const { collection, limit, onSnapshot, orderBy, query } = fsMod;
      const q = query(
        collection(db, collectionPath),
        orderBy('lastSeenAt', 'desc'),
        limit(200)
      );

      unsubscribeSnapshot = onSnapshot(
        q,
        (snapshot) => {
          if (cancelled) return;
          const list: UserPresenceRecord[] = [];
          snapshot.forEach((docSnap) => {
            const data = docSnap.data({ serverTimestamps: 'estimate' });
            list.push({
              uid: String(data.uid || docSnap.id),
              email: String(data.email || ''),
              userId: String(data.userId || ''),
              nama: String(data.nama || 'Pengguna'),
              role: normalizeRole(data.role),
              divisi: String(data.divisi || ''),
              subDivisi: String(data.subDivisi || ''),
              status: VALID_STATUSES.has(data.status) ? data.status : 'offline',
              deviceType: data.deviceType === 'mobile' ? 'mobile' : 'desktop',
              activeView: String(data.activeView || 'dashboard'),
              createdAtMs: toEpochMs(data.createdAt),
              lastSeenAtMs: toEpochMs(data.lastSeenAt),
            });
          });
          onData(list);
        },
        (error) => {
          if (cancelled) return;
          try {
            handleFirestoreError(error, OperationType.LIST, collectionPath);
          } catch (wrapped) {
            onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
          }
        }
      );
    })
    .catch((err) => {
      if (cancelled) return;
      onError(err instanceof Error ? err : new Error(String(err)));
    });

  return () => {
    cancelled = true;
    if (unsubscribeSnapshot) {
      unsubscribeSnapshot();
      unsubscribeSnapshot = null;
    }
  };
}

/**
 * Tracks the currently authenticated Firebase Auth user state cleanly.
 */
export function useFirebaseAuthUser(): { fbUser: User | null; authReady: boolean } {
  const [fbUser, setFbUser] = useState<User | null>(() => auth?.currentUser || null);
  const [authReady, setAuthReady] = useState<boolean>(() => !auth);

  useEffect(() => {
    if (!auth) {
      setAuthReady(true);
      return;
    }
    const unsub = onAuthStateChanged(auth, (user) => {
      setFbUser(user);
      setAuthReady(true);
    });
    return unsub;
  }, []);

  return { fbUser, authReady };
}

/**
 * Lightweight background presence heartbeat hook for logged-in users
 * who have an active verified Firebase Auth session.
 * Direct client <-> Firestore only (0 Vercel Function invocations, 0 Google Sheets writes).
 */
export function useUserPresenceHeartbeat(
  userProfile: UserProfile | null,
  activeRole: Role,
  activeView: string
): void {
  const { fbUser, authReady } = useFirebaseAuthUser();
  const profileRef = useRef<UserProfile | null>(userProfile);
  const roleRef = useRef<Role>(activeRole);
  const viewRef = useRef<string>(activeView);

  profileRef.current = userProfile;
  roleRef.current = activeRole;
  viewRef.current = activeView;

  const fbUid = fbUser?.uid || null;
  const profileKey = userProfile ? `${userProfile.email}|${userProfile.userId}|${userProfile.nama}|${userProfile.divisi}|${userProfile.subDivisi}` : '';

  // Auto-establish a silent Firebase Anonymous session for logged-in UserID/Password users
  // so mobile/desktop employees report online status automatically without extra Google login clicks.
  useEffect(() => {
    if (!authReady || !profileKey || fbUid) return;

    const trySignIn = () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      void ensureFirebaseAnonymousSession();
    };

    trySignIn();

    const handleRetry = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        trySignIn();
      }
    };

    window.addEventListener('online', handleRetry);
    document.addEventListener('visibilitychange', handleRetry);
    return () => {
      window.removeEventListener('online', handleRetry);
      document.removeEventListener('visibilitychange', handleRetry);
    };
  }, [authReady, profileKey, fbUid]);

  useEffect(() => {
    if (!authReady || !fbUid || !profileRef.current) return;

    const sendHeartbeat = (status: PresenceStatus) => {
      const prof = profileRef.current;
      if (!prof) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      void upsertUserPresence(prof, roleRef.current, viewRef.current, status);
    };

    // Initial write quickly after auth/login so status appears immediately
    const initialTimer = window.setTimeout(() => {
      const initialStatus: PresenceStatus =
        typeof document !== 'undefined' && document.visibilityState === 'hidden' ? 'idle' : 'online';
      sendHeartbeat(initialStatus);
    }, 300);

    // Periodic heartbeat only while visible
    const intervalId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        sendHeartbeat('online');
      }
    }, HEARTBEAT_INTERVAL_MS);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        sendHeartbeat('online');
      } else {
        sendHeartbeat('idle');
      }
    };

    const handlePageHide = () => {
      sendHeartbeat('offline');
    };

    const handleOnline = () => {
      if (document.visibilityState === 'visible') {
        sendHeartbeat('online');
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handlePageHide);
    window.addEventListener('online', handleOnline);

    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handlePageHide);
      window.removeEventListener('online', handleOnline);
    };
  }, [authReady, fbUid, profileKey, activeRole, activeView]);
}
