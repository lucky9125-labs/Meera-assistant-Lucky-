# Security Specification — Luna Voice Assistant

## 1. Data Invariants
- `/users/{userId}` can only be read, created, or updated by the verified Google-authenticated user whose `request.auth.uid == userId` and `request.auth.token.email_verified == true`.
- Listing `/users` is strictly forbidden to prevent PII enumeration.
- `/users/{userId}/messages/{messageId}` requires the parent `/users/{userId}` document to exist on create and enforces `ownerId == request.auth.uid == userId` on both single-document writes and `list` queries.
- All timestamps (`createdAt`, `updatedAt`) must equal `request.time`; `createdAt`, `uid`, and `ownerId` are immutable on update.
- No extra/shadow fields are allowed on any write (`hasAll` + `hasOnly` on create, `affectedKeys().hasOnly(...)` on update).

## 2. Dirty Dozen Attack Payloads (Must All Be Denied)
1. **Unauthenticated profile read**: `GET /users/uidA` with `auth: null`.
2. **Cross-user PII read**: `GET /users/uidA` as `uidB` (`email_verified: true`).
3. **Unverified email write**: `CREATE /users/uidA` with `email_verified: false`.
4. **Profile enumeration**: `LIST /users` as authenticated `uidA`.
5. **Shadow field injection**: `CREATE /users/uidA` with extra key `isAdmin: true`.
6. **Owner UID spoofing**: `CREATE /users/uidA` with `uid: "uidB"`.
7. **Forged timestamp**: `CREATE /users/uidA` with `createdAt: "2020-01-01T00:00:00Z"`.
8. **Immutable field tampering**: `UPDATE /users/uidA` modifying `createdAt` or `uid`.
9. **ID poisoning**: `CREATE /users/{150-char-junk}` with invalid characters.
10. **Orphaned message write**: `CREATE /users/uidA/messages/m1` when `/users/uidA` does not exist.
11. **Oversized message payload**: `CREATE /users/uidA/messages/m1` with `text` > 2000 characters.
12. **Unscoped message list**: `LIST /users/uidA/messages` as `uidB` or without `ownerId == uidB` matching `resource.data.ownerId`.
