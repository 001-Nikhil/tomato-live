
export const USER_ROLES = [
  "customer",
  "restaurant",
  "rider",
  "admin",
] as const;

export type UserRole = (typeof USER_ROLES)[number];

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: {
      role: UserRole;
    };
    user: {
      sub: string;
      role: UserRole;
      iat: number;
      exp: number;
    };
  }
}
