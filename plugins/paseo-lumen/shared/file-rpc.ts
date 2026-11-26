import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** Reveals a file or folder in the OS file manager via the Paseo daemon. */
export const revealPathRpc = defineRpc({
  name: "file.reveal",
  input: z.object({
    cwd: z.string(),
    path: z.string(),
  }),
  output: z.object({
    revealed: z.string().nullable(),
    error: z.string().nullable(),
  }),
});
