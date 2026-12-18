
import "dotenv/config";

function required(name: string): string {
  const value = process.env[name];

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

export const env = {
  AI_GATEWAY_API_KEY: required("AI_GATEWAY_API_KEY"),
  EXA_API_KEY: process.env.EXA_API_KEY?.trim() || undefined,
  NODE_ENV: process.env.NODE_ENV ?? "development",
} as const;
