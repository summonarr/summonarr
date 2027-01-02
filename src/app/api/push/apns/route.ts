import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { checkRateLimit } from "@/lib/rate-limit";
import { encryptToken } from "@/lib/token-crypto";
import { readJsonCapped } from "@/lib/body-size";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import type { Translator } from "@/lib/i18n/translate";
import { maintenanceGuard } from "@/lib/maintenance";
import { isFeatureEnabled } from "@/lib/features";
import { apnsEndpointFor, legacyApnsEndpointFor } from "@/lib/apns-endpoint";
import {
  canTakeOverDeviceInTx,
  clearPushEndpointRemovalInTx,
  evictOldestForCapInTx,
  liveRegisteringSessionInTx,
  lockUserPushRegistrationsInTx,
  pushEndpointRemovedAtInTx,
  releaseDeviceInTx,
} from "@/lib/push-registration";
import { readPushSubscriptionCap } from "@/lib/push-cap";
import { isPrismaErrorCode } from "@/lib/prisma-errors";
import { parseApnsDeviceToken, parseApnsPublicKey, parsePushLabel } from "@/lib/push-body";

// POST /api/push/apns — registers (or updates) an iOS device's APNs token as a
// push subscription for the caller, capped per-user with oldest-eviction.
export const POST = withAuth(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  // Same two gates as /api/push/subscribe: registration is a personal mutation
  // (blocked during maintenance like profile delete/password — DELETE stays open
  // so a device can always opt out), and a registration stored while push is off
  // would never deliver. Without them one user's web and iOS devices answered
  // "can I register for push" in opposite ways.
  const maint = await maintenanceGuard(session);
  if (maint) return maint;
  if (!(await isFeatureEnabled("feature.integration.push"))) {
    return NextResponse.json({ error: t("apiUser.push.disabled") }, { status: 403 });
  }
  if (!checkRateLimit(`push-apns:${session.user.id}`, 10, 60 * 1000)) {
    return NextResponse.json({ error: t("apiUser.common.tooManyRequestsLater") }, { status: 429 });
  }

  const parsed = await readJsonCapped<{ deviceToken?: unknown; label?: unknown; publicKey?: unknown }>(req, 16384);
  if (parsed instanceof NextResponse) return parsed;
  const body = parsed;

  const deviceToken = parseApnsDeviceToken(body.deviceToken);
  if (deviceToken === null) {
    return NextResponse.json({ error: t("apiUser.push.deviceTokenInvalid") }, { status: 400 });
  }

  // Synthetic unique handle so upsert/prune can key off `endpoint` for both web
  // and iOS rows without a second unique column — a HASH of the token, never
  // the token itself, which is stored only encrypted (apns-endpoint.ts). A row
  // still under the old plaintext handle (before the boot migration reached
  // it) counts as this device too, and is moved onto the hashed one below.
  const endpoint = apnsEndpointFor(deviceToken);
  const legacyEndpoint = legacyApnsEndpointFor(deviceToken);

  // Another account's legacy row carries no session link, so it is never handed
  // over; the boot migration moves it to the hashed handle. A hashed row another
  // account owns is decided in the transaction below.
  const legacyRow = await prisma.pushSubscription.findUnique({ where: { endpoint: legacyEndpoint } });
  if (legacyRow && legacyRow.userId !== session.user.id) return deviceTaken(t);

  const label = parsePushLabel(body.label);
  const publicKey = parseApnsPublicKey(body.publicKey);
  const cap = await readPushSubscriptionCap();

  // Ownership, cap-check, oldest-eviction and upsert in one transaction under
  // the per-user lock (push-registration.ts, shared with /api/push/subscribe),
  // so concurrent registrations can't push the user one over the cap.
  const userId = session.user.id;
  // True once the transaction has reached its final insert, so the unique
  // violation mapped below is that insert's and no other statement's.
  let inserting = false;
  const outcome = await prisma.$transaction(async (tx) => {
    await lockUserPushRegistrationsInTx(tx, userId);
    // The session again, under the lock: a sign-out everywhere or password
    // change that committed since withAuth checked it has wiped this user's
    // registrations, and this one must not land after the wipe (guardrail 6g).
    const live = await liveRegisteringSessionInTx(tx, userId, session.sessionId);
    if (!live) return "revoked" as const;
    const stored = await tx.pushSubscription.findUnique({
      where: { endpoint },
      select: { id: true, userId: true, publicKey: true, sessionRowId: true },
    });
    // Another account's registration of this device. Silently reassigning it
    // would let any user who learned the token hijack it, so it moves only when
    // that account's session is gone or the caller proves it is the same phone
    // (canTakeOverDeviceInTx).
    const other = stored && stored.userId !== userId ? stored : null;
    if (other && !(await canTakeOverDeviceInTx(tx, other, publicKey.kind === "set" ? publicKey.value : null))) {
      return "taken" as const;
    }
    const owner = other ? null : stored;
    // A device the user removed (Profile → Devices) or the cap evicted stays
    // removed: the app re-POSTs its token on every launch, so without this the
    // removal undid itself, and an evicted iPhone coming back evicted another
    // device for good. A session signed in AFTER the removal is a deliberate
    // re-registration (signing in again on the device), and clears it.
    if (!owner && !legacyRow) {
      const removedAt = await pushEndpointRemovedAtInTx(tx, userId, endpoint);
      if (removedAt) {
        if (live.createdAt.getTime() <= removedAt.getTime()) return "gone" as const;
        await clearPushEndpointRemovalInTx(tx, userId, endpoint);
      }
    }
    // After every refusal above, so a refused registration removes nothing.
    if (other && !(await releaseDeviceInTx(tx, other))) return "taken" as const;
    // The caller's own legacy-handle row: rename it onto the hashed handle (so
    // the update below reaches it, keeping its createdAt for the cap's
    // oldest-first eviction), or drop it if the hashed row already exists. A
    // concurrent rename's P2002 propagates (guardrail 23) — the device simply
    // re-registers on its next launch.
    if (legacyRow) {
      if (owner) await tx.pushSubscription.deleteMany({ where: { id: legacyRow.id, userId } });
      else await tx.pushSubscription.updateMany({ where: { id: legacyRow.id, userId }, data: { endpoint } });
    }
    // Re-read under the lock: a device already registered here never evicts.
    const current = legacyRow ? await tx.pushSubscription.findUnique({ where: { endpoint }, select: { userId: true } }) : owner;
    if (current?.userId !== userId) await evictOldestForCapInTx(tx, userId, cap);

    // Never an upsert by endpoint: another account can still insert this device
    // after the read above, and an upsert's update branch would then rewrite
    // THAT account's token and key. The update is owner-scoped, and the insert
    // is the transaction's last statement, so its unique violation propagates
    // (guardrail 23) and is answered as "taken" below.
    const updated = await tx.pushSubscription.updateMany({
      where: { endpoint, userId },
      data: {
        platform: "ios",
        deviceToken: encryptToken(deviceToken),
        sessionRowId: live.id,
        ...(publicKey.kind !== "keep" && { publicKey: publicKey.value }),
        ...(label !== undefined && { label }),
      },
    });
    if (updated.count === 0) {
      inserting = true;
      await tx.pushSubscription.create({
        data: {
          endpoint,
          platform: "ios",
          deviceToken: encryptToken(deviceToken),
          publicKey: publicKey.kind === "set" ? publicKey.value : null,
          userId,
          label,
          sessionRowId: live.id,
        },
      });
    }
    return "ok" as const;
  }).catch((err: unknown) => {
    if (inserting && isPrismaErrorCode(err, "P2002")) return "taken" as const;
    throw err;
  });

  if (outcome === "taken") return deviceTaken(t);
  if (outcome === "revoked") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (outcome === "gone") {
    // The app swallows a failed registration and tries again on its next
    // launch; it gets this same answer until it signs in again.
    return NextResponse.json({ error: t("apiUser.push.subscriptionRemoved") }, { status: 410 });
  }
  return NextResponse.json({ ok: true });
});

function deviceTaken(t: Translator): NextResponse {
  return NextResponse.json({ error: t("apiUser.push.deviceTaken") }, { status: 409 });
}

export const DELETE = withAuth(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  const parsed = await readJsonCapped<{ deviceToken?: unknown }>(req, 16384);
  if (parsed instanceof NextResponse) return parsed;
  const body = parsed;

  // Same lowercase normalization as POST — the handle is derived from the
  // lowercased token, so a case-shifted token here would match nothing and leave
  // the row pushing to a signed-out device.
  const deviceToken = typeof body.deviceToken === "string" ? body.deviceToken.trim().toLowerCase() : "";
  if (!deviceToken) {
    return NextResponse.json({ error: t("apiUser.push.deviceTokenRequired") }, { status: 400 });
  }

  // Both handles: a row the boot migration hasn't reached yet must still go.
  await prisma.pushSubscription.deleteMany({
    where: { endpoint: { in: [apnsEndpointFor(deviceToken), legacyApnsEndpointFor(deviceToken)] }, userId: session.user.id },
  });

  return NextResponse.json({ ok: true });
});
