import 'dotenv/config';
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    // Fallback allows `prisma generate` to run during Docker image builds without a live DB.
    url: process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/ai_pr_reviewer',
  },
});
