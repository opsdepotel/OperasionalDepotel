/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { initializeApp } from 'firebase/app';
import { getAuth, signInWithPopup, signInWithCredential, signInAnonymously, GoogleAuthProvider, onAuthStateChanged, User } from 'firebase/auth';
import type { Firestore } from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { fetchServiceAccountToken } from './serviceAccountClient';
import { requestGoogleAccessTokenClientSide, requestBasicGoogleAccessTokenForFirebase } from './googleClientAuth';

let app: any = null;
let auth: any = null;
let cachedDb: Firestore | null = null;
let pendingDbPromise: Promise<Firestore | null> | null = null;

try {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
} catch (e) {
  console.error('Firebase initialization error:', e);
}

/**
 * Lazily loads the Firebase Firestore SDK and initializes the database instance
 * on first actual use (e.g. after login for user presence), keeping ~450 KB of
 * Firestore code out of the initial pre-login mobile bundle.
 */
export async function getFirestoreDb(): Promise<Firestore | null> {
  if (cachedDb) return cachedDb;
  if (!app) return null;
  if (!pendingDbPromise) {
    pendingDbPromise = import('firebase/firestore')
      .then(({ getFirestore }) => {
        const firestoreDatabaseId = (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId;
        cachedDb = firestoreDatabaseId ? getFirestore(app, firestoreDatabaseId) : getFirestore(app);
        return cachedDb;
      })
      .catch((err) => {
        pendingDbPromise = null;
        console.error('Lazy Firestore initialization error:', err);
        return null;
      });
  }
  return pendingDbPromise;
}

export { auth };

export const basicGoogleProvider = new GoogleAuthProvider();
basicGoogleProvider.setCustomParameters({ prompt: 'select_account' });

/**
 * Lightweight Firebase Google Sign-In (basic identity only, no Drive/Sheets scopes)
 * used for real-time Firestore presence & Admin monitoring without affecting Service Account tokens.
 */
export const signInFirebaseGoogleBasic = async (): Promise<User | null> => {
  if (!auth) {
    throw new Error('Firebase Auth gagal diinisialisasi.');
  }

  // Prefer GIS + signInWithCredential directly (invoked synchronously inside user click gesture)
  // because Firebase signInWithPopup fails with client-secret mismatch in this environment,
  // and calling a second popup after an async failure gets blocked by browser popup blockers.
  if (typeof window !== 'undefined' && (window as any).google?.accounts?.oauth2) {
    const accessToken = await requestBasicGoogleAccessTokenForFirebase();
    const credential = GoogleAuthProvider.credential(null, accessToken);
    const credResult = await signInWithCredential(auth, credential);
    return credResult.user;
  }

  // If GIS wasn't preloaded yet, try standard popup first (still inside user click gesture)
  try {
    const result = await signInWithPopup(auth, basicGoogleProvider);
    return result.user;
  } catch (error: any) {
    const code = String(error?.code || '');
    const msg = String(error?.message || error || '');
    const isClientSecretOrPopupFallback =
      code === 'auth/invalid-credential' ||
      code === 'auth/internal-error' ||
      msg.includes('invalid_client') ||
      msg.includes('client secret is invalid');

    if (isClientSecretOrPopupFallback) {
      const accessToken = await requestBasicGoogleAccessTokenForFirebase();
      const credential = GoogleAuthProvider.credential(null, accessToken);
      const credResult = await signInWithCredential(auth, credential);
      return credResult.user;
    }

    throw error;
  }
};

let anonymousSignInInFlight: Promise<User | null> | null = null;

/**
 * Ensures a lightweight Firebase Anonymous Auth session exists for app users who logged in
 * via UserID/Password (without Google Sign-In) so their online presence can be securely
 * written to their own /user_presence/{uid} Firestore document.
 * Never overrides an existing verified Google session.
 */
export const ensureFirebaseAnonymousSession = async (): Promise<User | null> => {
  if (!auth) return null;
  if (auth.currentUser) return auth.currentUser;
  if (anonymousSignInInFlight) return anonymousSignInInFlight;

  anonymousSignInInFlight = signInAnonymously(auth)
    .then((cred) => cred.user)
    .catch((err) => {
      console.warn('[FirebasePresence] Anonymous sign-in skipped:', err?.code || err?.message || err);
      return null;
    })
    .finally(() => {
      anonymousSignInInFlight = null;
    });

  return anonymousSignInInFlight;
};

export const provider = new GoogleAuthProvider();
// Add Google Sheets and Google Drive scopes
provider.addScope('https://www.googleapis.com/auth/spreadsheets');
provider.addScope('https://www.googleapis.com/auth/drive');
provider.addScope('https://www.googleapis.com/auth/drive.file');

let isSigningIn = false;
// In-Memory Token Storage: Tokens are held purely in memory to prevent XSS exposure via localStorage
let cachedAccessToken: string | null = null;
let cachedTokenTimestamp: number | null = null;

// Initialize auth state listener. Call this on app load.
export const initAuth = async (
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: () => void
) => {
  // First, check if backend has a configured Google Service Account
  try {
    const saData = await fetchServiceAccountToken();
    if (saData && saData.token) {
      cachedAccessToken = saData.token;
      cachedTokenTimestamp = Date.now();

      // Clean up legacy localStorage tokens (preserve g_user_oauth_token for verified tjatur.sadono@gmail.com session)
      try {
        localStorage.removeItem('g_access_token');
        localStorage.removeItem('g_token_timestamp');
        localStorage.removeItem('g_is_service_account');
      } catch {}

      const saUser = {
        uid: 'service_account',
        email: saData.email || 'service-account@google.iam.gserviceaccount.com',
        displayName: 'Google Service Account (Auto)',
        photoURL: ''
      } as unknown as User;

      if (onAuthSuccess) {
        onAuthSuccess(saUser, saData.token);
        return () => {};
      }
    }
  } catch (saErr) {
    console.warn('Service account auto-auth check skipped:', saErr);
  }

  // Check in-memory token status
  if (cachedAccessToken && isGoogleTokenExpired()) {
    cachedAccessToken = null;
    cachedTokenTimestamp = null;
  }

  if (!auth) {
    if (cachedAccessToken && !isGoogleTokenExpired()) {
      const storedUserJson = localStorage.getItem('g_google_user');
      let parsedUser: User | null = null;
      if (storedUserJson) {
        try {
          parsedUser = JSON.parse(storedUserJson) as User;
        } catch (e) {}
      }
      if (parsedUser && onAuthSuccess) {
        onAuthSuccess(parsedUser, cachedAccessToken);
        return () => {};
      }
    }
    if (onAuthFailure) onAuthFailure();
    return () => {};
  }

  return onAuthStateChanged(auth, async (user: User | null) => {
    if (user) {
      if (cachedAccessToken && !isGoogleTokenExpired()) {
        if (onAuthSuccess) onAuthSuccess(user, cachedAccessToken);
      } else {
        // Silently fetch fresh Service Account token into memory
        try {
          const freshSa = await fetchServiceAccountToken(true);
          if (freshSa && freshSa.token) {
            cachedAccessToken = freshSa.token;
            cachedTokenTimestamp = Date.now();
            if (onAuthSuccess) onAuthSuccess(user, freshSa.token);
            return;
          }
        } catch {}
        cachedAccessToken = null;
        cachedTokenTimestamp = null;
        if (onAuthFailure) onAuthFailure();
      }
    } else {
      if (cachedAccessToken && !isGoogleTokenExpired()) {
        const storedUserJson = localStorage.getItem('g_google_user');
        let parsedUser: User | null = null;
        if (storedUserJson) {
          try {
            parsedUser = JSON.parse(storedUserJson) as User;
          } catch (e) {}
        }
        if (parsedUser && onAuthSuccess) {
          onAuthSuccess(parsedUser, cachedAccessToken);
          return;
        }
      }

      cachedAccessToken = null;
      cachedTokenTimestamp = null;
      if (onAuthFailure) onAuthFailure();
    }
  });
};

// Must be called from a button click or user interaction
export const googleSignIn = async (): Promise<{ user: User; accessToken: string } | null> => {
  if (!auth) {
    throw new Error('Firebase Auth gagal diinisialisasi. Silakan periksa file konfigurasi Firebase Anda di Settings atau pilih "Mode Demo (Offline)".');
  }
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Gagal mendapatkan token akses dari Google.');
    }

    cachedAccessToken = credential.accessToken;
    cachedTokenTimestamp = Date.now();
    try {
      localStorage.removeItem('g_access_token');
      localStorage.removeItem('g_user_oauth_token');
      localStorage.removeItem('g_token_timestamp');
      localStorage.removeItem('g_is_service_account');
      window.dispatchEvent(new CustomEvent('google_user_token_updated', {
        detail: { token: cachedAccessToken, email: result.user.email }
      }));
      
      // Serialize minimal user profile for offline UI display
      const minimalUser = {
        uid: result.user.uid,
        email: result.user.email,
        displayName: result.user.displayName,
        photoURL: result.user.photoURL
      };
      localStorage.setItem('g_google_user', JSON.stringify(minimalUser));
    } catch (storageErr) {
      console.warn('Failed to clean token storage:', storageErr);
    }

    return { user: result.user, accessToken: cachedAccessToken };
  } catch (error: any) {
    const isUserCancelled = 
      error?.code === 'auth/popup-closed-by-user' || 
      error?.code === 'auth/cancelled-popup-request' || 
      error?.code === 'auth/popup-blocked' ||
      error?.message?.includes('popup-closed-by-user');

    if (isUserCancelled) {
      console.log('Google sign-in popup was closed/cancelled by user.');
      throw error;
    }

    const errStr = String(error?.message || error || '');
    const isClientSecretError =
      error?.code === 'auth/invalid-credential' ||
      errStr.includes('invalid_client') ||
      errStr.includes('client secret is invalid');

    if (isClientSecretError) {
      console.warn('Firebase Client Secret mismatch in AI Studio. Auto-falling back to client-side Google Identity Services (GIS)...');
      try {
        const gisResult = await requestGoogleAccessTokenClientSide();
        cachedAccessToken = gisResult.accessToken;
        cachedTokenTimestamp = Date.now();
        const fallbackUser = {
          uid: gisResult.user.sub || 'gis_user',
          email: gisResult.user.email,
          displayName: gisResult.user.name || gisResult.user.email,
          photoURL: gisResult.user.picture || ''
        } as unknown as User;
        return { user: fallbackUser, accessToken: cachedAccessToken };
      } catch (gisErr: any) {
        console.error('Client-side GIS error:', gisErr);
        throw gisErr;
      }
    }

    console.error('Sign in error:', error);
    throw error;
  } finally {
    isSigningIn = false;
  }
};

export const getAccessToken = async (): Promise<string | null> => {
  if (cachedAccessToken && !isGoogleTokenExpired()) {
    return cachedAccessToken;
  }
  // If not present in memory or expired, silently refresh from Service Account
  try {
    const sa = await fetchServiceAccountToken(true);
    if (sa && sa.token) {
      cachedAccessToken = sa.token;
      cachedTokenTimestamp = Date.now();
      return cachedAccessToken;
    }
  } catch {}
  return cachedAccessToken;
};

export const getFirebaseIdToken = async (forceRefresh = false): Promise<string | null> => {
  try {
    if (auth && auth.currentUser && !auth.currentUser.isAnonymous) {
      return await auth.currentUser.getIdToken(forceRefresh);
    }
  } catch (e: any) {
    const code = String(e?.code || '');
    const msg = String(e?.message || '');
    const isPermanentTokenFailure =
      code === 'auth/invalid-user-token' ||
      code === 'auth/user-token-expired' ||
      code === 'auth/user-disabled' ||
      code === 'auth/user-not-found' ||
      msg.includes('TOKEN_EXPIRED') ||
      msg.includes('INVALID_REFRESH_TOKEN');

    if (isPermanentTokenFailure && auth) {
      try {
        await auth.signOut();
      } catch {}
    }
    console.warn('Failed to get Firebase ID token:', e);
  }
  return cachedAccessToken;
};

/**
 * Checks whether the in-memory Google OAuth token is expired (older than 50 minutes, Google tokens expire in 60 minutes)
 */
export const isGoogleTokenExpired = (): boolean => {
  if (!cachedAccessToken) return true;
  if (!cachedTokenTimestamp) return false;
  return Date.now() - cachedTokenTimestamp > 3000000;
};

export const logout = async () => {
  try {
    if (auth) {
      await auth.signOut();
    }
  } catch (e) {
    // Ignore signOut errors if we were not fully logged in to Firebase
  }
  cachedAccessToken = null;
  cachedTokenTimestamp = null;
  try {
    localStorage.removeItem('g_access_token');
    localStorage.removeItem('g_token_timestamp');
    localStorage.removeItem('g_user_oauth_token');
    localStorage.removeItem('g_is_service_account');
    localStorage.removeItem('g_google_user');
  } catch {}
};

/**
 * Checks whether the active Google connection is from an authenticated personal Google account (Firebase OAuth),
 * rather than the server-managed Service Account gateway.
 */
export const isPersonalGoogleSession = (): boolean => {
  try {
    return !!(
      auth &&
      auth.currentUser &&
      auth.currentUser.uid &&
      auth.currentUser.uid !== 'service_account' &&
      !auth.currentUser.isAnonymous
    );
  } catch {
    return false;
  }
};
