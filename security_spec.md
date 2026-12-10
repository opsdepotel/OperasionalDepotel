# Firestore Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **Identity & Email Verification**: All Firestore operations require `request.auth != null` and `request.auth.token.email_verified == true`.
2. **PII Isolation**: `/user_presence/{uid}` contains `email`. Single-document `get` is restricted strictly to `isOwner(uid) || isAdmin()`. Collection `list` is restricted strictly to `isAdmin()`.
3. **Owner Binding & Immutability**: On `/user_presence/{uid}`, `uid` MUST match both the path variable `{uid}` and `request.auth.uid`, and `uid` and `createdAt` are strictly immutable after creation.
4. **Strict Timestamps**: `createdAt` MUST equal `request.time` on create; `lastSeenAt` MUST equal `request.time` on both create and update.
5. **No Self-Assigned Admin**: Users cannot create, update, or delete `/admins/{adminId}` unless they are already verified as `isAdmin()`.
6. **Strict Schema & Bounded Sizes**: Every string field enforces `.size()` limits matching `firebase-blueprint.json`, `uid` matches `^[a-zA-Z0-9_\-]+$`, enum fields (`role`, `status`, `deviceType`) are strictly allowlisted, and shadow/ghost keys are rejected via `keys().hasOnly(...)` and `affectedKeys().hasOnly(...)`.

## 2. The "Dirty Dozen" Attack Payloads (All MUST Return PERMISSION_DENIED)
1. **Unauthenticated List**: Anonymous/unauthenticated client calls `list` on `/user_presence`.
2. **Unverified Email Write**: Authenticated user with `email_verified: false` tries to create `/user_presence/{uid}`.
3. **Non-Admin List Scrape**: Regular verified user tries to `list` `/user_presence` to scrape employee emails.
4. **Cross-User PII Read**: Regular verified user `uid-A` tries to `get` `/user_presence/uid-B`.
5. **Identity Spoofing on Create**: User `uid-A` tries to create `/user_presence/uid-B` with `uid: "uid-A"` or `uid: "uid-B"`.
6. **Shadow / Ghost Field Injection**: User `uid-A` sends `{ ..., isAdmin: true }` when creating or updating `/user_presence/uid-A`.
7. **Immutable Field Tampering**: User `uid-A` tries to modify `uid` or `createdAt` during an update to `/user_presence/uid-A`.
8. **Client Timestamp Forgery**: User `uid-A` sends a backdated or future timestamp for `lastSeenAt` instead of `serverTimestamp()` (`request.time`).
9. **Resource Poisoning (Oversized String)**: User `uid-A` sends a 10,000-character `nama` or `activeView` string.
10. **Path Variable Poisoning**: User tries to write to `/user_presence/../../admins/evil` or an ID longer than 128 chars or containing illegal characters.
11. **Invalid Enum / Value Poisoning**: User `uid-A` updates `status` to `"superonline"` or `12345` (boolean/number instead of allowlisted string).
12. **Privilege Escalation on Admins Collection**: Non-admin user tries to create `/admins/{theirUid}` to grant themselves admin read access.
