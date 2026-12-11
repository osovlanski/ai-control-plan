import { isAbsolute } from "node:path";

export function taskRepository(repo: string | undefined) {
  if (repo === undefined) return {};
  return isAbsolute(repo) ? { repoPath: repo } : { repo };
}
