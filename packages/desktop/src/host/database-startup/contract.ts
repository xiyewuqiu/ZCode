import { z } from "zod";

export const tasksStorageInputSchema = z.object({ path: z.string().min(1) }).strict();
