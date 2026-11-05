import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { teamSchema, type Team } from "../shared/contracts.ts";

const documentSchema = z.object({
  format: z.literal(1),
  teams: z.array(teamSchema),
});

export class TeamStore {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly path = join(
    process.env.PASEO_HOME || join(homedir(), ".paseo"),
    "agent-teams",
    "teams.json"
  );

  private async read(): Promise<Team[]> {
    try {
      return documentSchema.parse(JSON.parse(await readFile(this.path, "utf8")))
        .teams;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  transaction<T>(
    change: (teams: Team[]) => Promise<T> | T,
    write = true
  ): Promise<T> {
    const result = this.tail
      .catch(() => {})
      .then(async () => {
        const teams = await this.read();
        const previous = JSON.stringify(teams);
        const value = await change(teams);
        if (write && JSON.stringify(teams) !== previous) {
          const data = documentSchema.parse({ format: 1, teams });
          await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
          const temporary = `${this.path}.${randomUUID()}.tmp`;
          try {
            const file = await open(temporary, "wx", 0o600);
            try {
              await file.writeFile(JSON.stringify(data));
              await file.sync();
            } finally {
              await file.close();
            }
            await rename(temporary, this.path);
          } finally {
            await rm(temporary, { force: true });
          }
        }
        return value;
      });
    this.tail = result;
    return result;
  }
}
