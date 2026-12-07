import type { MiddlewareHandler } from "hono";
import { getConnInfo } from "hono/bun";
import type { UserEnv } from "./requestUser";

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * Loopback-only guard for sensitive local endpoints (raw credentials, local
 * path imports, etc.). Fails closed in production and development whenever the
 * peer IP cannot be verified as loopback.
 *
 * In `NODE_ENV=test`, Hono unit tests frequently invoke `routes.request(...)`
 * without a real Bun server socket (`c.env` is absent), so we only permit
 * socketless in-memory test invocations when running under `NODE_ENV=test`.
 * Set `OPENHORN_ALLOW_REMOTE_CREDENTIALS=true` to explicitly opt out.
 */
export const requireLoopback: MiddlewareHandler<UserEnv> = async (c, next) => {
  if (process.env.OPENHORN_ALLOW_REMOTE_CREDENTIALS === "true") {
    return next();
  }

  let address: string | undefined;
  try {
    address = getConnInfo(c).remote.address;
  } catch {
    address = undefined;
  }

  if (address && LOOPBACK_ADDRESSES.has(address)) {
    return next();
  }

  if (process.env.NODE_ENV === "test" && !address && !c.env) {
    return next();
  }

  return c.json({ error: "This endpoint is only accessible from the local machine" }, 403);
};
