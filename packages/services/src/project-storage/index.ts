import type { DatabaseSync } from "node:sqlite";
import { ProjectRepository } from "#src/project-storage/project-repository.js";
import type { ProjectStorageContract } from "#src/project-storage/contract.js";
import type { ProjectDataRepositoryContract } from "#src/project-storage/purge/contract.js";
import { admitTaskIdentity } from "#src/project-storage/task-identity.js";

export type { ProjectStorageContract } from "#src/project-storage/contract.js";
export type { ProjectDataRepositoryContract } from "#src/project-storage/purge/contract.js";

export function createProjectDataRepository(
  db: DatabaseSync,
  hostId?: string,
): ProjectDataRepositoryContract {
  return new ProjectRepository(db, hostId);
}

export const projectStorage: ProjectStorageContract = {
  admitTaskIdentity,
  repository: (db, hostId) => new ProjectRepository(db, hostId),
};
