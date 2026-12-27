
import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { z } from "zod";

import { pool } from "../common/database.js";
import { env } from "../common/env.js";
import type { UserRole } from "../auth/types.js";

const actorsSchema = z
  .object({
    riders: z.number().int().min(0).max(100),
    restaurants: z.number().int().min(0).max(100),
    customers: z.number().int().min(0).max(100),
    near: z.object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    }),
    rider_capacity: z.number().int().min(1).max(20),
  })
  .strict()
  .refine(
    (data) =>
      data.riders + data.restaurants + data.customers > 0,
    { message: "At least one actor must be requested" },
  );

const evalErrorResponseSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        details: {},
      },
      required: ["code", "message", "details"],
    },
  },
  required: ["error"],
} as const;

const evalActorSchema = {
  type: "object",
  properties: {
    id: { type: "string", format: "uuid" },
    user_id: { type: "string", format: "uuid" },
    token: { type: "string" },
    capacity: { type: "integer" },
  },
  required: ["id", "user_id", "token"],
} as const;

const evalActorsBodySchema = {
  type: "object",
  properties: {
    riders: { type: "integer", minimum: 0, maximum: 100 },
    restaurants: { type: "integer", minimum: 0, maximum: 100 },
    customers: { type: "integer", minimum: 0, maximum: 100 },
    near: {
      type: "object",
      properties: {
        lat: { type: "number", minimum: -90, maximum: 90 },
        lng: { type: "number", minimum: -180, maximum: 180 },
      },
      required: ["lat", "lng"],
      additionalProperties: false,
    },
    rider_capacity: { type: "integer", minimum: 1, maximum: 20 },
  },
  required: [
    "riders",
    "restaurants",
    "customers",
    "near",
    "rider_capacity",
  ],
  additionalProperties: false,
} as const;

const evalActorsResponseSchema = {
  type: "object",
  properties: {
    customers: {
      type: "array",
      items: evalActorSchema,
    },
    restaurants: {
      type: "array",
      items: evalActorSchema,
    },
    riders: {
      type: "array",
      items: evalActorSchema,
    },
  },
  required: ["customers", "restaurants", "riders"],
} as const;

interface CreatedUser {
  id: string;
  role: UserRole;
}

interface Actor {
  id: string;
  user_id: string;
  token: string;
  capacity?: number;
}

const createUser = async (
  client: PoolClient,
  role: UserRole,
): Promise<CreatedUser> => {
  const email = `eval-${randomUUID()}@tomato-live.test`;
  const passwordHash = `eval-disabled$${randomUUID()}`;

  const result = await client.query<CreatedUser>(
    `INSERT INTO users (email, password_hash, role)
     VALUES ($1, $2, $3)
     RETURNING id, role`,
    [email, passwordHash, role],
  );

  const user = result.rows[0];

  if (!user) {
    throw new Error("Failed to create evaluation user");
  }

  return user;
};

const createToken = (
  app: FastifyInstance,
  user: CreatedUser,
): string => {
  return app.jwt.sign(
    { role: user.role },
    {
      sub: user.id,
      expiresIn: "24h",
    },
  );
};

const evalRoutes: FastifyPluginAsync = async (app) => {
  app.post("/actors",
    {
      schema: {
        tags: ["Evaluation"],
        summary: "Create evaluation actors",
        description:
          "Creates test customers, restaurants and riders for automated evaluation. Available only when EVAL_ENABLED is true. Generated access tokens expire after 24 hours.",
        body: evalActorsBodySchema,
        response: {
          201: evalActorsResponseSchema,
          400: evalErrorResponseSchema,
          404: evalErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
    if (!env.EVAL_ENABLED) {
      return reply.code(404).send({
        error: {
          code: "NOT_FOUND",
          message: "Evaluation endpoints are disabled",
          details: null,
        },
      },
    );
    }

    const parsed = actorsSchema.safeParse(request.body);

    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid evaluation actor configuration",
          details: z.flattenError(parsed.error),
        },
      });
    }

    const {
      riders: riderCount,
      restaurants: restaurantCount,
      customers: customerCount,
      near,
      rider_capacity: riderCapacity,
    } = parsed.data;

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const customers: Actor[] = [];
      const restaurants: Actor[] = [];
      const riders: Actor[] = [];

      for (let i = 0; i < customerCount; i += 1) {
        const user = await createUser(client, "customer");

        customers.push({
          id: user.id,
          user_id: user.id,
          token: createToken(app, user),
        });
      }

      for (let i = 0; i < restaurantCount; i += 1) {
        const user = await createUser(client, "restaurant");

        const profile = await client.query<{ id: string }>(
          `INSERT INTO restaurants (
             user_id,
             name,
             address,
             latitude,
             longitude
           )
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [
            user.id,
            `Evaluation Restaurant ${i + 1}`,
            "Evaluation location",
            near.lat,
            near.lng,
          ],
        );

        const restaurant = profile.rows[0];

        if (!restaurant) {
          throw new Error("Failed to create evaluation restaurant");
        }

        restaurants.push({
          id: restaurant.id,
          user_id: user.id,
          token: createToken(app, user),
        });
      }

      for (let i = 0; i < riderCount; i += 1) {
        const user = await createUser(client, "rider");

        const profile = await client.query<{
          id: string;
          capacity: number;
        }>(
          `INSERT INTO riders (user_id, capacity)
           VALUES ($1, $2)
           RETURNING id, capacity`,
          [user.id, riderCapacity],
        );

        const rider = profile.rows[0];

        if (!rider) {
          throw new Error("Failed to create evaluation rider");
        }

        riders.push({
          id: rider.id,
          user_id: user.id,
          token: createToken(app, user),
          capacity: rider.capacity,
        });
      }

      await client.query("COMMIT");

      return reply.code(201).send({
        customers,
        restaurants,
        riders,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
};

export default evalRoutes;