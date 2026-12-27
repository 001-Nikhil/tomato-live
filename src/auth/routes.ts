
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";

import { pool } from "../common/database.js";
import { authenticate } from "./guards.js";
import { hashPassword, verifyPassword } from "./password.js";
import type { UserRole } from "./types.js";

const registerSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(12).max(128),
});

const loginSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(128),
});

const authErrorResponseSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        details: {
          type: "object",
          nullable: true,
          additionalProperties: true,
        },
      },
      required: ["code", "message", "details"],
    },
  },
  required: ["error"],
} as const;

const authUserSchema = {
  type: "object",
  properties: {
    id: { type: "string", format: "uuid" },
    email: { type: "string", format: "email" },
    role: {
      type: "string",
      enum: ["customer", "restaurant", "rider", "admin"],
    },
  },
  required: ["id", "email", "role"],
} as const;

const authTokenResponseSchema = {
  type: "object",
  properties: {
    user: authUserSchema,
    access_token: { type: "string" },
    token_type: { type: "string", enum: ["Bearer"] },
    expires_in: { type: "integer", example: 3600 },
  },
  required: ["user", "access_token", "token_type", "expires_in"],
} as const;

const authMeResponseSchema = {
  type: "object",
  properties: {
    user: {
      type: "object",
      properties: {
        id: { type: "string", format: "uuid" },
        role: {
          type: "string",
          enum: ["customer", "restaurant", "rider", "admin"],
        },
      },
      required: ["id", "role"],
    },
  },
  required: ["user"],
} as const;

const registerBodySchema = {
  type: "object",
  properties: {
    email: { type: "string", format: "email", maxLength: 255 },
    password: { type: "string", minLength: 12, maxLength: 128 },
  },
  required: ["email", "password"],
  additionalProperties: false,
} as const;

const loginBodySchema = {
  type: "object",
  properties: {
    email: { type: "string", format: "email", maxLength: 255 },
    password: { type: "string", minLength: 1, maxLength: 128 },
  },
  required: ["email", "password"],
  additionalProperties: false,
} as const;

interface UserRecord {
  id: string;
  email: string;
  password_hash: string;
  role: UserRole;
  is_active: boolean;
}

const authRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/me",
    {
      preHandler: authenticate,
      schema: {
        tags: ["Authentication"],
        summary: "Get authenticated user",
        description:
          "Returns the identity and role of the currently authenticated user.",
        security: [{ bearerAuth: [] }],
        response: {
          200: authMeResponseSchema,
          401: authErrorResponseSchema,
        },
      },
    },
    async (request) => {
      return {
        user: {
          id: request.user.sub,
          role: request.user.role,
        },
      };
    },
  );

  app.post("/register",
    {
      schema: {
        tags: ["Authentication"],
        summary: "Register a customer account",
        description:
          "Creates a customer account and returns a one-hour JWT access token. Email addresses are normalized to lowercase.",
        body: registerBodySchema,
        response: {
          201: authTokenResponseSchema,
          400: authErrorResponseSchema,
          409: authErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);

    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid registration data",
          details: z.flattenError(parsed.error),
        },
      },
    );
    }

    const email = parsed.data.email.toLowerCase();
    const passwordHash = await hashPassword(parsed.data.password);

    try {
      const result = await pool.query<{
        id: string;
        email: string;
        role: UserRole;
      }>(
        `INSERT INTO users (email, password_hash, role)
         VALUES ($1, $2, 'customer')
         RETURNING id, email, role`,
        [email, passwordHash],
      );

      const user = result.rows[0];

      if (!user) {
        throw new Error("User creation returned no record");
      }

      const token = app.jwt.sign(
        { role: user.role },
        { sub: user.id, expiresIn: "1h" },
      );

      return reply.code(201).send({
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
        },
        access_token: token,
        token_type: "Bearer",
        expires_in: 3600,
      });
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "23505"
      ) {
        return reply.code(409).send({
          error: {
            code: "EMAIL_ALREADY_EXISTS",
            message: "An account with this email already exists",
            details: null,
          },
        });
      }

      throw error;
    }
  });

  app.post("/login",
    {
      schema: {
        tags: ["Authentication"],
        summary: "Authenticate a user",
        description:
          "Validates user credentials and returns a one-hour JWT access token.",
        body: loginBodySchema,
        response: {
          200: authTokenResponseSchema,
          400: authErrorResponseSchema,
          401: authErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);

    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid login data",
          details: z.flattenError(parsed.error),
        },
      },
    );
    }

    const email = parsed.data.email.toLowerCase();

    const result = await pool.query<UserRecord>(
      `SELECT id, email, password_hash, role, is_active
       FROM users
       WHERE LOWER(email) = $1
       LIMIT 1`,
      [email],
    );

    const user = result.rows[0];

    if (
      !user ||
      !user.is_active ||
      !(await verifyPassword(parsed.data.password, user.password_hash))
    ) {
      return reply.code(401).send({
        error: {
          code: "INVALID_CREDENTIALS",
          message: "Invalid email or password",
          details: null,
        },
      });
    }

    const token = app.jwt.sign(
      { role: user.role },
      { sub: user.id, expiresIn: "1h" },
    );

    return reply.code(200).send({
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
      },
      access_token: token,
      token_type: "Bearer",
      expires_in: 3600,
    });
  });
};

export default authRoutes;
