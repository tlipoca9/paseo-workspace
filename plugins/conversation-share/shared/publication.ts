import type { Publication } from "./contracts.ts";

export function isPublishing(job: Publication | null | undefined) {
  return (
    job?.phase === "preparing" ||
    job?.phase === "uploading" ||
    job?.phase === "saving"
  );
}
