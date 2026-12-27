
import {
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
} from "node:crypto";

const KEY_LENGTH = 64;
const SALT_LENGTH = 16;

const scrypt = (
  password: string,
  salt: Buffer,
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scryptCallback(password, salt, KEY_LENGTH, (error, key) => {
      if (error) {
        reject(error);
        return;
      }

      resolve(key as Buffer);
    });
  });

export const hashPassword = async (
  password: string,
): Promise<string> => {
  const salt = randomBytes(SALT_LENGTH);
  const key = await scrypt(password, salt);

  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
};

export const verifyPassword = async (
  password: string,
  storedHash: string,
): Promise<boolean> => {
  const parts = storedHash.split("$");

  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }

  const saltHex = parts[1];
  const keyHex = parts[2];

  if (
    !saltHex ||
    !keyHex ||
    !/^[0-9a-f]+$/i.test(saltHex) ||
    !/^[0-9a-f]+$/i.test(keyHex) ||
    saltHex.length !== SALT_LENGTH * 2 ||
    keyHex.length !== KEY_LENGTH * 2
  ) {
    return false;
  }

  const salt = Buffer.from(saltHex, "hex");
  const storedKey = Buffer.from(keyHex, "hex");
  const derivedKey = await scrypt(password, salt);

  return timingSafeEqual(storedKey, derivedKey);
};
