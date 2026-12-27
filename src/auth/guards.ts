
import type {
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";

import type { UserRole } from "./types.js";

const unauthorized = async (
  reply: FastifyReply,
  message = "Authentication required",
) => {
  return reply.code(401).send({
    error: {
      code: "UNAUTHORIZED",
      message,
      details: null,
    },
  });
};

export const authenticate: preHandlerHookHandler = async (
  request: FastifyRequest,
  reply: FastifyReply,
) => {
  try {
    await request.jwtVerify();
  } catch {
    return unauthorized(reply, "Invalid or expired access token");
  }
};

export const requireRoles = (
  ...allowedRoles: UserRole[]
): preHandlerHookHandler => {
  return async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    try {
      await request.jwtVerify();
    } catch {
      return unauthorized(reply, "Invalid or expired access token");
    }

    if (!allowedRoles.includes(request.user.role)) {
      return reply.code(403).send({
        error: {
          code: "FORBIDDEN",
          message: "You do not have permission to access this resource",
          details: null,
        },
      });
    }
  };
};
